import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { Client, utils as sshUtils } from 'ssh2';
import type {
  AnyAuthMethod,
  ConnectConfig,
  FileEntryWithStats,
  NextAuthHandler,
  ParsedKey,
  Prompt,
  SFTPWrapper,
  Stats,
} from 'ssh2';
import {
  type ConnectionConfig,
  type ConnectionState,
  type DirEntry,
  type FileKind,
  type FileStat,
  type Logger,
  SftpError,
  errorMessage,
  isSftpError,
  nullLogger,
} from './types';
import {
  Limiter,
  PausableTimeout,
  describeEndpoint,
  expandHome,
  isSafeEntryName,
  joinRemote,
  mapLimit,
} from './util';

export interface PasswordRequest {
  /** 1 for the first request of a login; higher values mean the previous answer was rejected. */
  attempt: number;
  /** Why a password is needed when it is not the connection's configured method. */
  reason?: 'keyRejected' | 'secondFactor';
}

export interface PassphraseRequest {
  keyPath: string;
  attempt: number;
}

export interface KeyboardInteractiveRequest {
  name: string;
  instructions: string;
  prompts: Array<{ prompt: string; echo: boolean }>;
}

export interface HostKeyInfo {
  host: string;
  port: number;
  keyType: string;
  /** OpenSSH-style fingerprint, e.g. `SHA256:abc…`. */
  fingerprint: string;
}

/**
 * Everything a connection needs from the outside world while logging in.
 * Each prompt returns `undefined` when the user dismisses it, which aborts
 * the connection attempt.
 */
export interface AuthUi {
  password(request: PasswordRequest): Promise<string | undefined>;
  passphrase(request: PassphraseRequest): Promise<string | undefined>;
  keyboardInteractive(request: KeyboardInteractiveRequest): Promise<string[] | undefined>;
  verifyHostKey(info: HostKeyInfo): Promise<boolean>;
  /** Called once the server has accepted a password, so it can be remembered. */
  passwordAccepted?(password: string): void | Promise<void>;
  /** Called once a passphrase has unlocked the key file, so it can be remembered. */
  passphraseAccepted?(keyPath: string, passphrase: string): void | Promise<void>;
}

export interface ConnectionOptions {
  /** How long the server may stay silent during login. Defaults to 20 seconds. */
  connectTimeoutMs?: number;
  /** Interval between keepalive messages; 0 disables them. Defaults to 30 seconds. */
  keepaliveIntervalMs?: number;
  logger?: Logger;
}

const MAX_SECRET_ATTEMPTS = 3;
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const SFTP_NO_CONNECTION = 6;
const SFTP_CONNECTION_LOST = 7;
const SFTP_OP_UNSUPPORTED = 8;

type Callback<T> = (err?: Error | null, value?: T) => void;

/**
 * One SSH connection with an SFTP session on it. All paths are absolute
 * remote paths using `/`. Methods reject with {@link SftpError}.
 */
export class SftpConnection {
  private client: Client | undefined;
  private sftp: SFTPWrapper | undefined;
  private connecting: Promise<void> | undefined;
  private abortHandshake: ((err: SftpError) => void) | undefined;
  /** Set when `disconnect` is called during a login, so the attempt stops at its next step. */
  private cancelRequested = false;
  private homeDir = '/';
  private stateValue: ConnectionState = 'disconnected';
  private readonly events = new EventEmitter();
  private readonly logger: Logger;
  private readonly connectTimeoutMs: number;
  private readonly keepaliveIntervalMs: number;

  constructor(
    readonly config: ConnectionConfig,
    private readonly ui: AuthUi,
    options: ConnectionOptions = {},
  ) {
    this.logger = options.logger ?? nullLogger;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 30_000;
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  /** The directory the server placed us in after login. Only meaningful while connected. */
  get home(): string {
    return this.homeDir;
  }

  /** Subscribes to state changes; returns a function that unsubscribes. */
  onDidChangeState(listener: (state: ConnectionState) => void): () => void {
    this.events.on('state', listener);
    return () => this.events.off('state', listener);
  }

  /** Connects if necessary. Concurrent callers share a single attempt. */
  connect(): Promise<void> {
    if (this.stateValue === 'connected') {
      return Promise.resolve();
    }
    this.connecting ??= this.doConnect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** Closes the connection, aborting a login that is still in progress. */
  disconnect(): void {
    if (this.connecting) {
      this.cancelRequested = true;
    }
    this.abortHandshake?.(new SftpError('cancelled', 'Connection cancelled'));
    const client = this.client;
    this.client = undefined;
    this.sftp = undefined;
    if (client) {
      client.end();
      this.setState('disconnected');
    }
  }

  // ---------------------------------------------------------------- files

  async realpath(path: string): Promise<string> {
    return this.request<string>(path, (sftp, cb) => sftp.realpath(path, cb));
  }

  /** Describes `path`, following symbolic links. */
  async stat(path: string): Promise<FileStat> {
    const own = await this.lstat(path);
    if (!own.isSymbolicLink()) {
      return toFileStat(own, false);
    }
    try {
      const target = await this.request<Stats>(path, (sftp, cb) => sftp.stat(path, cb));
      return toFileStat(target, true);
    } catch (err) {
      if (isSftpError(err, 'connection')) {
        throw err;
      }
      // A link whose target is missing or unreadable still exists as an entry.
      return { ...toFileStat(own, true), kind: 'other' };
    }
  }

  async exists(path: string): Promise<boolean> {
    return (await this.lookup(path)) !== undefined;
  }

  /**
   * Describes the entry at `path` itself rather than what a link there points
   * to. Resolves to `undefined` when nothing is there.
   */
  async lookup(path: string): Promise<FileStat | undefined> {
    try {
      const own = await this.lstat(path);
      return toFileStat(own, own.isSymbolicLink());
    } catch (err) {
      if (isSftpError(err, 'notFound')) {
        return undefined;
      }
      throw err;
    }
  }

  /** Lists a directory. Symbolic links are resolved so `kind` describes their target. */
  async readdir(path: string): Promise<DirEntry[]> {
    const list = await this.readdirRaw(path);
    const entries: DirEntry[] = [];
    const links: DirEntry[] = [];
    for (const item of list) {
      if (!isSafeEntryName(item.filename)) {
        continue;
      }
      const isLink = isSymbolicLink(item.attrs, item.longname);
      const entry: DirEntry = { name: item.filename, ...toFileStat(item.attrs, isLink, item.longname) };
      if (isLink) {
        entry.kind = 'other';
        links.push(entry);
      }
      entries.push(entry);
    }
    await mapLimit(links, 8, async (entry) => {
      const full = joinRemote(path, entry.name);
      try {
        const target = await this.request<Stats>(full, (sftp, cb) => sftp.stat(full, cb));
        Object.assign(entry, toFileStat(target, true));
      } catch (err) {
        if (isSftpError(err, 'connection')) {
          throw err;
        }
      }
    });
    return entries;
  }

  async readFile(path: string): Promise<Buffer> {
    return this.request<Buffer>(path, (sftp, cb) => sftp.readFile(path, cb));
  }

  /** Creates or replaces a file with `data`. */
  async writeFile(path: string, data: Uint8Array): Promise<void> {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    await this.request<void>(path, (sftp, cb) => sftp.writeFile(path, buffer, cb));
  }

  /** Creates a directory. Rejects with kind `exists` when the path is already taken. */
  async mkdir(path: string): Promise<void> {
    try {
      await this.request<void>(path, (sftp, cb) => sftp.mkdir(path, cb));
    } catch (err) {
      // Servers report an existing path as a generic failure.
      if (isSftpError(err, 'failure') && (await this.exists(path))) {
        throw new SftpError('exists', `Already exists: ${path}`, { cause: err });
      }
      throw err;
    }
  }

  /** Makes sure `path` is a directory, creating it if needed. Its parent must exist. */
  async ensureDirectory(path: string): Promise<void> {
    try {
      await this.mkdir(path);
    } catch (err) {
      if (!isSftpError(err, 'exists')) {
        throw err;
      }
      const stat = await this.stat(path);
      if (stat.kind !== 'directory') {
        throw new SftpError('exists', `Cannot create folder, a file is in the way: ${path}`, { cause: err });
      }
    }
  }

  /** Deletes a file, a link, or a directory. Non-empty directories need `recursive`. */
  async delete(path: string, options: { recursive: boolean }): Promise<void> {
    const own = await this.lstat(path);
    if (!own.isDirectory()) {
      await this.unlink(path);
    } else if (options.recursive) {
      await this.removeTree(path, new Limiter(12));
    } else {
      await this.rmdir(path);
    }
  }

  /** Moves or renames an entry. Rejects with kind `exists` unless `overwrite` is set. */
  async rename(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
    if (from === to) {
      return;
    }
    if (!(await this.exists(to))) {
      await this.plainRename(from, to);
    } else if (options.overwrite) {
      await this.replace(from, to);
    } else {
      throw new SftpError('exists', `Already exists: ${to}`);
    }
  }

  /**
   * Moves `from` to `to`, replacing whatever is there. If the move cannot be
   * completed, what was at `to` is still there afterwards.
   */
  async replace(from: string, to: string): Promise<void> {
    // POSIX rename swaps the target in one step where the server offers it.
    if (await this.posixRename(from, to)) {
      return;
    }
    // Make sure there is something to put in place before touching the target.
    await this.lstat(from);
    if (!(await this.exists(to))) {
      await this.plainRename(from, to);
      return;
    }
    // Set the target aside rather than deleting it, so it can be put back.
    const aside = temporarySibling(to, 'replaced');
    await this.plainRename(to, aside);
    try {
      await this.plainRename(from, to);
    } catch (err) {
      try {
        await this.plainRename(aside, to);
      } catch {
        const failure = this.toError(err);
        throw new SftpError(failure.kind, `${failure.message}. What was at ${to} is now at ${aside}`, { cause: err });
      }
      throw err;
    }
    try {
      await this.delete(aside, { recursive: true });
    } catch (err) {
      const failure = this.toError(err);
      throw new SftpError(
        failure.kind,
        `${to} was replaced, but its previous version could not be removed and is now at ${aside}: ${failure.message}`,
        { cause: err },
      );
    }
  }

  /**
   * Opens an additional SFTP channel on this connection. Bulk transfers use
   * their own channel so that cancelling one (by ending the channel) does not
   * disturb anything else.
   */
  openChannel(): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      const client = this.client;
      if (!client || this.stateValue !== 'connected') {
        reject(this.notConnected());
        return;
      }
      client.sftp((err, sftp) => {
        if (err) {
          reject(this.toError(err));
        } else {
          // Failures reach the caller through the pending requests' callbacks.
          sftp.on('error', (sftpError: Error) => this.logger.warn(`[${this.config.name}] SFTP: ${sftpError.message}`));
          resolve(sftp);
        }
      });
    });
  }

  /** Converts any failure from an SFTP call into an {@link SftpError}. */
  toError(err: unknown, path?: string): SftpError {
    if (err instanceof SftpError) {
      return err;
    }
    const where = path === undefined ? '' : `: ${path}`;
    const code = (err as { code?: unknown } | null | undefined)?.code;
    switch (code) {
      case SFTP_NO_SUCH_FILE:
      case 'ENOENT':
        return new SftpError('notFound', `No such file or directory${where}`, { cause: err });
      case SFTP_PERMISSION_DENIED:
      case 'EACCES':
      case 'EPERM':
        return new SftpError('permissionDenied', `Permission denied${where}`, { cause: err });
      case SFTP_OP_UNSUPPORTED:
        return new SftpError('unsupported', `The server does not support this operation${where}`, { cause: err });
      case SFTP_NO_CONNECTION:
      case SFTP_CONNECTION_LOST:
        return this.connectionLost(err);
    }
    const message = errorMessage(err);
    if (!this.sftp || /not connected|no response from server|channel.*closed/i.test(message)) {
      return this.connectionLost(err);
    }
    return new SftpError('failure', `${message}${where}`, { cause: err });
  }

  // ------------------------------------------------------------- internals

  private lstat(path: string): Promise<Stats> {
    return this.request<Stats>(path, (sftp, cb) => sftp.lstat(path, cb));
  }

  private readdirRaw(path: string): Promise<FileEntryWithStats[]> {
    return this.request<FileEntryWithStats[]>(path, (sftp, cb) => sftp.readdir(path, cb));
  }

  private plainRename(from: string, to: string): Promise<void> {
    return this.request<void>(from, (sftp, cb) => sftp.rename(from, to, cb));
  }

  private unlink(path: string): Promise<void> {
    return this.request<void>(path, (sftp, cb) => sftp.unlink(path, cb));
  }

  private async rmdir(path: string): Promise<void> {
    try {
      await this.request<void>(path, (sftp, cb) => sftp.rmdir(path, cb));
    } catch (err) {
      if (isSftpError(err, 'failure')) {
        throw new SftpError('failure', `Could not remove folder (is it empty?): ${path}`, { cause: err });
      }
      throw err;
    }
  }

  private async removeTree(dir: string, limiter: Limiter): Promise<void> {
    const list = await limiter.run(() => this.readdirRaw(dir));
    const children = list.filter((item) => isSafeEntryName(item.filename));
    await Promise.all(
      children.map((item) => {
        const child = joinRemote(dir, item.filename);
        // Listing attributes describe the entry itself, so a link to a
        // directory is unlinked rather than followed.
        const isDir = kindOf(item.attrs, item.longname) === 'directory' && !isSymbolicLink(item.attrs, item.longname);
        return isDir ? this.removeTree(child, limiter) : limiter.run(() => this.unlink(child));
      }),
    );
    await limiter.run(() => this.rmdir(dir));
  }

  private async posixRename(from: string, to: string): Promise<boolean> {
    try {
      await this.request<void>(from, (sftp, cb) => sftp.ext_openssh_rename(from, to, cb));
      return true;
    } catch (err) {
      if (isSftpError(err, 'connection')) {
        throw err;
      }
      // Not offered by this server, or refused (e.g. the target is a folder
      // with something in it). The caller falls back to the slower way.
      return false;
    }
  }

  private request<T>(path: string | undefined, start: (sftp: SFTPWrapper, cb: Callback<T>) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const sftp = this.sftp;
      if (!sftp) {
        reject(this.notConnected());
        return;
      }
      try {
        start(sftp, (err, value) => {
          if (err) {
            reject(this.toError(err, path));
          } else {
            resolve(value as T);
          }
        });
      } catch (err) {
        // ssh2 throws synchronously when the channel is already gone or the
        // server lacks an extension.
        reject(this.toError(err, path));
      }
    });
  }

  private notConnected(): SftpError {
    return new SftpError('connection', `Not connected to ${this.config.name}`);
  }

  private connectionLost(cause: unknown): SftpError {
    return new SftpError('connection', `The connection to ${this.config.name} was lost`, { cause });
  }

  private setState(state: ConnectionState): void {
    if (this.stateValue !== state) {
      this.stateValue = state;
      this.events.emit('state', state);
    }
  }

  private async doConnect(): Promise<void> {
    this.cancelRequested = false;
    this.setState('connecting');
    try {
      const key = this.config.authMethod === 'privateKey' ? await this.loadPrivateKey() : undefined;
      this.throwIfCancelled();
      const { client, sftp } = await this.handshake(key);
      this.client = client;
      this.sftp = sftp;
      this.throwIfCancelled();
      try {
        this.homeDir = await this.realpath('.');
      } catch (err) {
        if (isSftpError(err, 'connection')) {
          throw err;
        }
        this.homeDir = '/';
      }
      if (this.client !== client) {
        throw this.connectionLost(undefined);
      }
      this.logger.info(`[${this.config.name}] connected to ${describeEndpoint(this.config)}, home is ${this.homeDir}`);
      this.setState('connected');
    } catch (err) {
      const client = this.client;
      this.client = undefined;
      this.sftp = undefined;
      client?.end();
      this.setState('disconnected');
      throw err;
    }
  }

  private handleClose(client: Client): void {
    if (this.client !== client) {
      return;
    }
    this.client = undefined;
    this.sftp = undefined;
    this.logger.info(`[${this.config.name}] connection closed`);
    this.setState('disconnected');
  }

  /**
   * The SFTP session can end while the SSH connection stays up, for example
   * after a protocol error. The connection is useless without it, so close it
   * and let the next request start afresh.
   */
  private handleSessionEnded(client: Client, sftp: SFTPWrapper): void {
    if (this.sftp !== sftp) {
      return;
    }
    this.logger.warn(`[${this.config.name}] the SFTP session ended`);
    client.end();
    this.handleClose(client);
  }

  private throwIfCancelled(): void {
    if (this.cancelRequested) {
      throw new SftpError('cancelled', 'Connection cancelled');
    }
  }

  private async loadPrivateKey(): Promise<ParsedKey> {
    const configured = this.config.privateKeyPath?.trim();
    if (!configured) {
      throw new SftpError('auth', `No private key file is set for ${this.config.name}`);
    }
    const keyPath = expandHome(configured);
    let data: Buffer;
    try {
      data = await fs.readFile(keyPath);
    } catch (err) {
      throw new SftpError('auth', `Cannot read the private key ${keyPath}: ${errorMessage(err)}`, { cause: err });
    }

    let parsed = sshUtils.parseKey(data);
    let attempt = 0;
    while (parsed instanceof Error) {
      const locked = attempt > 0 || /no passphrase given/i.test(parsed.message);
      if (!locked || attempt >= MAX_SECRET_ATTEMPTS) {
        const reason = attempt > 0 ? 'the passphrase is not correct' : parsed.message;
        throw new SftpError('auth', `Cannot use the private key ${keyPath}: ${reason}`, { cause: parsed });
      }
      attempt++;
      const passphrase = await this.ui.passphrase({ keyPath, attempt });
      if (passphrase === undefined) {
        throw new SftpError('cancelled', 'Login cancelled');
      }
      parsed = sshUtils.parseKey(data, passphrase);
      if (!(parsed instanceof Error)) {
        await this.notify(() => this.ui.passphraseAccepted?.(keyPath, passphrase));
      }
    }
    // A file may hold several keys; the first is the identity.
    const key: ParsedKey = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!key.isPrivateKey()) {
      throw new SftpError('auth', `${keyPath} is a public key. Choose the matching private key file instead.`);
    }
    return key;
  }

  private agentSocket(): string | undefined {
    return (
      this.config.agent?.trim() ||
      process.env.SSH_AUTH_SOCK ||
      (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)
    );
  }

  /** Opens the transport, verifies the host, logs in, and starts SFTP. */
  private handshake(key: ParsedKey | undefined): Promise<{ client: Client; sftp: SFTPWrapper }> {
    const { config, ui } = this;
    const endpoint = describeEndpoint(config);

    return new Promise((resolve, reject) => {
      const client = new Client();
      let settled = false;
      // Set when we end the attempt ourselves, so our reason wins over the
      // generic error ssh2 raises as a consequence.
      let abortError: SftpError | undefined;

      const fail = (err: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        timer.stop();
        this.abortHandshake = undefined;
        client.destroy();
        reject(abortError ?? this.toConnectError(err));
      };
      const abort = (err: unknown): void => {
        abortError ??= err instanceof SftpError ? err : this.toConnectError(err);
        fail(abortError);
      };
      const timer = new PausableTimeout(this.connectTimeoutMs, () =>
        abort(new SftpError('connection', `Timed out connecting to ${config.host}:${config.port}`)),
      );
      // The server's silence is what the timeout measures, not the user's.
      const prompting = async <T>(ask: () => Promise<T>): Promise<T> => {
        timer.pause();
        try {
          return await ask();
        } finally {
          timer.resume();
        }
      };
      this.abortHandshake = abort;

      const auth = this.createAuthFlow(key, prompting);

      client.on('ready', () => {
        client.sftp((err, sftp) => {
          if (err) {
            abort(new SftpError('unsupported', `${config.host} did not start an SFTP session: ${err.message}`, { cause: err }));
            return;
          }
          if (settled) {
            return;
          }
          settled = true;
          timer.stop();
          this.abortHandshake = undefined;
          // An 'error' event without a listener would be thrown as an exception.
          sftp.on('error', (sftpError: Error) => {
            this.logger.warn(`[${config.name}] SFTP: ${sftpError.message}`);
            this.handleSessionEnded(client, sftp);
          });
          sftp.on('close', () => this.handleSessionEnded(client, sftp));
          void this.notify(() => auth.succeeded());
          resolve({ client, sftp });
        });
      });
      client.on('error', (err: Error & { level?: string }) => {
        if (settled) {
          this.logger.warn(`[${config.name}] ${err.message}`);
        } else if (err.level === 'agent') {
          // ssh2 reports agent trouble and then moves on to the next method.
          auth.agentFailed(err.message);
          this.logger.warn(`[${config.name}] SSH agent: ${err.message}`);
        } else {
          fail(err);
        }
      });
      client.on('close', () => {
        if (settled) {
          this.handleClose(client);
        } else {
          fail(new SftpError('connection', `${config.host} closed the connection before login completed`));
        }
      });
      client.on('change password', () => {
        // Nothing answers this request otherwise, and the login would just time out.
        abort(
          new SftpError(
            'auth',
            `The password for ${endpoint} has expired. Change it by logging in with an SSH terminal, then connect again.`,
          ),
        );
      });
      client.on('banner', (message: string) => {
        this.logger.info(`[${config.name}] server banner: ${message.trim()}`);
      });

      const connectConfig: ConnectConfig = {
        host: config.host,
        port: config.port,
        username: config.username,
        // Replaced by `timer`, which can be paused while a prompt is open.
        readyTimeout: 0,
        keepaliveInterval: this.keepaliveIntervalMs,
        keepaliveCountMax: 3,
        hostVerifier: (hostKey: Buffer, verify: (valid: boolean) => void) => {
          const info: HostKeyInfo = { host: config.host, port: config.port, ...describeHostKey(hostKey) };
          prompting(() => ui.verifyHostKey(info)).then(
            (trusted) => {
              if (!trusted) {
                abortError ??= new SftpError('hostKey', `The host key of ${config.host} was not trusted`);
              }
              verify(trusted);
            },
            (err) => abort(err),
          );
        },
        authHandler: (methodsLeft, partialSuccess, next: NextAuthHandler) => {
          auth.next(methodsLeft, partialSuccess).then(
            (attempt) => {
              if (settled) {
                return;
              }
              if (attempt === false) {
                abortError ??= new SftpError('auth', auth.failureMessage());
              }
              // `false` tells ssh2 there is nothing left to try.
              next(attempt as AnyAuthMethod);
            },
            (err) => abort(err),
          );
        },
      };

      this.logger.info(`[${config.name}] connecting to ${endpoint}`);
      try {
        client.connect(connectConfig);
        timer.start();
      } catch (err) {
        fail(err);
      }
    });
  }

  /**
   * Decides which authentication method to offer next. The configured key or
   * agent is offered as soon as the server will take it; a password or
   * keyboard-interactive round covers everything else the server asks for,
   * whether that is a second step or a replacement for a key it refused.
   */
  private createAuthFlow(key: ParsedKey | undefined, prompting: <T>(ask: () => Promise<T>) => Promise<T>) {
    const { config, ui } = this;
    const username = config.username;
    const endpoint = describeEndpoint(config);
    const usesKey = config.authMethod !== 'password';

    type Step = { method: 'none' | 'publickey' | 'agent' | 'probe' | 'password' | 'keyboard-interactive'; password?: string };

    let started = false;
    /** Whether the configured key or agent still has to be offered. */
    let keyPending = usesKey;
    let keyAccepted = false;
    let keyFailed = false;
    /** Set once the server has accepted one step and asked for another. */
    let stepAccepted = false;
    let passwordRounds = 0;
    let keyboardRounds = 0;
    let secretAsks = 0;
    let agentError: string | undefined;
    let serverMethods: string[] | undefined;
    let last: Step | undefined;
    let acceptedPassword: string | undefined;

    const passwordRefused = (): string => `Authentication failed for ${endpoint}: the password was not accepted`;

    const keyFailureMessage = (): string => {
      if (config.authMethod === 'agent') {
        return agentError
          ? `Could not use the SSH agent for ${endpoint}: ${agentError}`
          : `The server did not accept any key from the SSH agent for ${endpoint}`;
      }
      return `The server did not accept the private key ${config.privateKeyPath} for ${endpoint}`;
    };

    const askPassword = async (reason: PasswordRequest['reason']): Promise<string> => {
      if (secretAsks >= MAX_SECRET_ATTEMPTS) {
        throw new SftpError('auth', passwordRefused());
      }
      secretAsks++;
      const password = await prompting(() => ui.password({ attempt: secretAsks, reason }));
      if (password === undefined) {
        throw reason === 'keyRejected'
          ? new SftpError('auth', keyFailureMessage())
          : new SftpError('cancelled', 'Login cancelled');
      }
      return password;
    };

    const answerPrompts = async (
      request: KeyboardInteractiveRequest,
      reason: PasswordRequest['reason'],
      round: Step,
    ): Promise<string[]> => {
      if (request.prompts.length === 0) {
        return [];
      }
      // A lone hidden "Password:" prompt is the account password asked the
      // interactive way; treat it like one so a saved password still works.
      // Once a password has been accepted, anything further is something else
      // (a one-time code, say) and must not be mistaken for it.
      const only = request.prompts.length === 1 ? request.prompts[0] : undefined;
      if (only && !only.echo && acceptedPassword === undefined && isAccountPasswordPrompt(only.prompt)) {
        const password = await askPassword(reason);
        round.password = password;
        return [password];
      }
      const answers = await prompting(() => ui.keyboardInteractive(request));
      if (answers === undefined) {
        throw new SftpError('cancelled', 'Login cancelled');
      }
      return answers;
    };

    return {
      next: async (
        methodsLeft: readonly string[] | null | undefined,
        partialSuccess: boolean | null | undefined,
      ): Promise<AnyAuthMethod | false> => {
        const previous = last;
        if (previous?.method === 'agent') {
          // ssh2 works through the agent's keys by itself and keeps the
          // server's answers, so `methodsLeft` still predates them. Asking
          // again gets the current list.
          last = { method: 'probe' };
          return { type: 'none', username };
        }

        let accepted = partialSuccess === true;
        if (previous?.method === 'probe') {
          // A key accepted as one step of several shows as a changed list.
          accepted = Array.isArray(methodsLeft) && serverMethods !== undefined && !sameMembers(methodsLeft, serverMethods);
        }
        if (previous?.method === 'publickey' || previous?.method === 'probe') {
          keyAccepted = accepted;
          keyFailed = !accepted;
        } else if (accepted && usesKey && !keyAccepted) {
          // Another step went through; the server may take the key now.
          keyPending = true;
          keyFailed = false;
        }
        if (accepted) {
          stepAccepted = true;
          if (previous?.password !== undefined) {
            acceptedPassword = previous.password;
          }
        }
        if (Array.isArray(methodsLeft)) {
          serverMethods = [...methodsLeft];
        }
        const allows = (method: string): boolean => serverMethods === undefined || serverMethods.includes(method);

        if (!started) {
          // Costs one round trip and makes the server list what it accepts.
          started = true;
          last = { method: 'none' };
          return { type: 'none', username };
        }

        if (keyPending && allows('publickey')) {
          keyPending = false;
          if (config.authMethod === 'privateKey' && key) {
            last = { method: 'publickey' };
            return { type: 'publickey', username, key };
          }
          const agent = this.agentSocket();
          if (agent) {
            last = { method: 'agent' };
            return { type: 'agent', username, agent };
          }
          agentError = 'no agent is running (SSH_AUTH_SOCK is not set)';
          keyFailed = true;
        }

        // Three refused passwords are enough; do not go on asking another way.
        if (secretAsks >= MAX_SECRET_ATTEMPTS && acceptedPassword === undefined) {
          return false;
        }

        const reason: PasswordRequest['reason'] = stepAccepted ? 'secondFactor' : keyFailed ? 'keyRejected' : undefined;

        if (allows('password') && acceptedPassword === undefined && passwordRounds < MAX_SECRET_ATTEMPTS) {
          passwordRounds++;
          const password = await askPassword(reason);
          last = { method: 'password', password };
          return { type: 'password', username, password };
        }

        if (allows('keyboard-interactive') && keyboardRounds < MAX_SECRET_ATTEMPTS) {
          keyboardRounds++;
          const round: Step = { method: 'keyboard-interactive' };
          last = round;
          let failed = false;
          return {
            type: 'keyboard-interactive',
            username,
            prompt: (name: string, instructions: string, _lang: string, prompts: Prompt[], finish: (answers: string[]) => void) => {
              if (failed) {
                finish([]);
                return;
              }
              const request: KeyboardInteractiveRequest = {
                name,
                instructions,
                prompts: prompts.map((p) => ({ prompt: p.prompt, echo: p.echo === true })),
              };
              answerPrompts(request, reason, round).then(finish, (err) => {
                failed = true;
                this.abortHandshake?.(err instanceof SftpError ? err : this.toConnectError(err));
              });
            },
          };
        }

        return false;
      },

      agentFailed: (message: string): void => {
        agentError = message;
      },

      failureMessage: (): string => {
        if (secretAsks > 0 && acceptedPassword === undefined) {
          return passwordRefused();
        }
        if (keyboardRounds > 0) {
          return `Authentication failed for ${endpoint}: the server did not accept the answers`;
        }
        if (keyFailed && usesKey) {
          return keyFailureMessage();
        }
        const offered = serverMethods?.length ? serverMethods.join(', ') : 'none that this extension supports';
        return `Authentication failed for ${endpoint}. Methods the server accepts: ${offered}`;
      },

      succeeded: async (): Promise<void> => {
        const password = acceptedPassword ?? last?.password;
        if (password !== undefined) {
          await ui.passwordAccepted?.(password);
        }
      },
    };
  }

  /** Runs an optional notification hook without letting it break the login. */
  private async notify(hook: () => void | Promise<void> | undefined): Promise<void> {
    try {
      await hook();
    } catch (err) {
      this.logger.warn(`[${this.config.name}] ${errorMessage(err)}`);
    }
  }

  private toConnectError(err: unknown): SftpError {
    if (err instanceof SftpError) {
      return err;
    }
    const { host, port } = this.config;
    const info = err as { code?: string; level?: string; message?: string } | null | undefined;
    const cause = { cause: err };
    switch (info?.code) {
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return new SftpError('connection', `Cannot find the server "${host}". Check the hostname and your network.`, cause);
      case 'ECONNREFUSED':
        return new SftpError('connection', `${host} refused the connection on port ${port}. Check the port and that SSH is running.`, cause);
      case 'ETIMEDOUT':
      case 'EHOSTUNREACH':
      case 'ENETUNREACH':
        return new SftpError('connection', `Cannot reach ${host}:${port}. Check your network or VPN.`, cause);
      case 'ECONNRESET':
        return new SftpError('connection', `${host} closed the connection unexpectedly`, cause);
    }
    if (info?.level === 'client-authentication') {
      return new SftpError('auth', `Authentication failed for ${describeEndpoint(this.config)}`, cause);
    }
    return new SftpError('connection', `Could not connect to ${host}:${port}: ${errorMessage(err)}`, cause);
  }
}

/**
 * Whether a keyboard-interactive prompt asks for the account password, as
 * opposed to a one-time code, a new password, or anything else. Deliberately
 * narrow: an answer to anything else must never be stored as the password.
 */
export function isAccountPasswordPrompt(prompt: string): boolean {
  return /^\s*(?:\S+['’]s\s+)?password(?:\s+for\s+\S+)?\s*:?\s*$/i.test(prompt);
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

/** A name next to `path` for a short-lived file, e.g. `/a/b.txt.replaced-1f3a9c2e`. */
export function temporarySibling(path: string, purpose: string): string {
  return `${path}.${purpose}-${randomBytes(4).toString('hex')}`;
}

function describeHostKey(key: Buffer): { keyType: string; fingerprint: string } {
  let keyType = 'unknown';
  if (key.length >= 4) {
    const length = key.readUInt32BE(0);
    if (length > 0 && length <= 64 && key.length >= 4 + length) {
      keyType = key.subarray(4, 4 + length).toString('ascii');
    }
  }
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  return { keyType, fingerprint: `SHA256:${digest}` };
}

function kindOf(attrs: Stats, longname?: string): FileKind {
  if (typeof attrs.mode === 'number') {
    if (attrs.isDirectory()) {
      return 'directory';
    }
    return attrs.isFile() ? 'file' : 'other';
  }
  // Some servers leave out the mode; the `ls -l` style line still has the type.
  switch (longname?.[0]) {
    case 'd':
      return 'directory';
    case '-':
      return 'file';
    default:
      return 'other';
  }
}

function isSymbolicLink(attrs: Stats, longname?: string): boolean {
  return typeof attrs.mode === 'number' ? attrs.isSymbolicLink() : longname?.[0] === 'l';
}

function toFileStat(attrs: Stats, isLink: boolean, longname?: string): FileStat {
  return {
    kind: kindOf(attrs, longname),
    isSymbolicLink: isLink,
    size: attrs.size ?? 0,
    mtime: (attrs.mtime ?? 0) * 1000,
    mode: attrs.mode ?? 0,
  };
}

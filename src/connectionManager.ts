import * as vscode from 'vscode';
import { ConnectionStore } from './connectionStore';
import {
  type AuthUi,
  type HostKeyInfo,
  type KeyboardInteractiveRequest,
  type PassphraseRequest,
  type PasswordRequest,
  SftpConnection,
} from './core/sftpConnection';
import { type ConnectionConfig, type ConnectionState, type Logger, SftpError, errorMessage, isSftpError } from './core/types';
import { describeEndpoint } from './core/util';

/** After a failed attempt, background requests wait this long before trying again. */
const RETRY_COOLDOWN_MS = 10_000;

interface Entry {
  connection: SftpConnection;
  /** Serialized config the connection was created with, to notice edits. */
  fingerprint: string;
  /**
   * Set when only the user should start the next attempt: after they
   * disconnected, dismissed a prompt, or a login was refused. Background
   * requests (the editor polling an open file, say) then fail with this
   * message instead of opening prompts or hammering the server.
   */
  suspended?: string;
  lastFailure?: { at: number; error: SftpError };
  unsubscribe(): void;
}

export interface UseOptions {
  /**
   * True when the user asked for this directly (a command, a click). An
   * explicit request always tries to connect; a background one respects
   * `suspended` and the retry cooldown.
   */
  explicit?: boolean;
}

/** Owns the live connections and the prompts they need while logging in. */
export class ConnectionManager implements vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  /** Passwords accepted during this session, so a reconnect never has to ask again. */
  private readonly sessionPasswords = new Map<string, string>();
  private readonly stateChanged = new vscode.EventEmitter<string>();
  /** Fires with a connection id whenever that connection's state changes. */
  readonly onDidChangeState = this.stateChanged.event;
  private readonly subscription: vscode.Disposable;

  constructor(
    private readonly store: ConnectionStore,
    private readonly logger: Logger,
  ) {
    this.subscription = store.onDidChange(() => this.reconcile());
  }

  dispose(): void {
    this.subscription.dispose();
    for (const [id, entry] of this.entries) {
      entry.unsubscribe();
      entry.connection.disconnect();
      this.entries.delete(id);
    }
    this.stateChanged.dispose();
  }

  state(id: string): ConnectionState {
    return this.entries.get(id)?.connection.state ?? 'disconnected';
  }

  /** Returns a connected connection, logging in first if necessary. */
  async connect(id: string, options: UseOptions = {}): Promise<SftpConnection> {
    const entry = this.entry(id);
    const { connection } = entry;
    if (connection.state === 'connected') {
      return connection;
    }
    if (options.explicit) {
      entry.suspended = undefined;
    } else if (connection.state !== 'connecting') {
      if (entry.suspended) {
        throw new SftpError('connection', entry.suspended);
      }
      if (entry.lastFailure && Date.now() - entry.lastFailure.at < RETRY_COOLDOWN_MS) {
        throw entry.lastFailure.error;
      }
    }

    try {
      await connection.connect();
      entry.lastFailure = undefined;
      entry.suspended = undefined;
      return connection;
    } catch (err) {
      const error = err instanceof SftpError ? err : new SftpError('connection', errorMessage(err), { cause: err });
      entry.lastFailure = { at: Date.now(), error };
      if (error.kind === 'cancelled') {
        entry.suspended ??= `Not connected to ${connection.config.name}. Run "SFTP: Connect" to connect.`;
      } else if (error.kind === 'auth' || error.kind === 'hostKey') {
        entry.suspended = error.message;
      }
      if (error.kind !== 'cancelled') {
        this.logger.error(`[${connection.config.name}] ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * Runs `work` with a connected connection. If the connection turns out to
   * have dropped (idle timeout, sleep, network change), it is re-established
   * and `work` is tried once more.
   */
  async use<T>(id: string, work: (connection: SftpConnection) => Promise<T>, options: UseOptions = {}): Promise<T> {
    const connection = await this.connect(id, options);
    try {
      return await work(connection);
    } catch (err) {
      if (!isSftpError(err, 'connection') || connection.state === 'connected') {
        throw err;
      }
      const reconnected = await this.connect(id, options);
      return work(reconnected);
    }
  }

  /** Disconnects and stays disconnected until the user connects again. */
  disconnect(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) {
      return;
    }
    entry.suspended = `Disconnected from ${entry.connection.config.name}. Run "SFTP: Connect" to reconnect.`;
    entry.lastFailure = undefined;
    entry.connection.disconnect();
  }

  /** Forgets the saved password and key passphrase for a connection. */
  async forgetCredentials(config: ConnectionConfig): Promise<void> {
    const passwordKey = ConnectionStore.passwordKey(config);
    this.sessionPasswords.delete(passwordKey);
    await this.store.deleteSecret(passwordKey);
    if (config.privateKeyPath) {
      await this.store.deleteSecret(ConnectionStore.passphraseKey(config.privateKeyPath));
    }
  }

  private entry(id: string): Entry {
    const existing = this.entries.get(id);
    if (existing) {
      return existing;
    }
    const config = this.store.get(id);
    if (!config) {
      throw new SftpError('notFound', `There is no saved SFTP connection named "${id}"`);
    }
    const connection = new SftpConnection(config, this.createUi(config), {
      connectTimeoutMs: this.store.connectTimeoutMs,
      keepaliveIntervalMs: this.store.keepaliveIntervalMs,
      logger: this.logger,
    });
    const entry: Entry = {
      connection,
      fingerprint: JSON.stringify(config),
      unsubscribe: connection.onDidChangeState(() => this.stateChanged.fire(id)),
    };
    this.entries.set(id, entry);
    return entry;
  }

  /** Drops connections whose saved settings were edited or removed. */
  private reconcile(): void {
    for (const [id, entry] of this.entries) {
      const config = this.store.get(id);
      if (config && JSON.stringify(config) === entry.fingerprint) {
        continue;
      }
      entry.unsubscribe();
      entry.connection.disconnect();
      this.entries.delete(id);
      this.stateChanged.fire(id);
    }
  }

  private createUi(config: ConnectionConfig): AuthUi {
    const endpoint = describeEndpoint(config);
    const title = `SFTP: ${config.name}`;
    const passwordKey = ConnectionStore.passwordKey(config);

    return {
      password: async ({ attempt, reason }: PasswordRequest) => {
        if (attempt === 1) {
          const remembered = this.sessionPasswords.get(passwordKey) ?? (await this.store.getSecret(passwordKey));
          if (remembered !== undefined) {
            return remembered;
          }
        } else {
          // The server refused what we had; never offer it again.
          this.sessionPasswords.delete(passwordKey);
          await this.store.deleteSecret(passwordKey);
        }
        let prompt = `Enter the password for ${endpoint}`;
        if (attempt > 1) {
          prompt = `That password was not accepted. Enter the password for ${endpoint}`;
        } else if (reason === 'keyRejected') {
          prompt = `The server did not accept your key. Enter the password for ${endpoint}`;
        } else if (reason === 'secondFactor') {
          prompt = `The server also asks for a password. Enter the password for ${endpoint}`;
        }
        return vscode.window.showInputBox({ title, prompt, password: true, ignoreFocusOut: true });
      },

      passphrase: async ({ keyPath, attempt }: PassphraseRequest) => {
        const key = ConnectionStore.passphraseKey(keyPath);
        if (attempt === 1) {
          const remembered = await this.store.getSecret(key);
          if (remembered !== undefined) {
            return remembered;
          }
        } else {
          await this.store.deleteSecret(key);
        }
        return vscode.window.showInputBox({
          title,
          prompt:
            attempt > 1
              ? `That passphrase did not unlock the key. Enter the passphrase for ${keyPath}`
              : `Enter the passphrase for the key ${keyPath}`,
          password: true,
          ignoreFocusOut: true,
        });
      },

      keyboardInteractive: async ({ name, instructions, prompts }: KeyboardInteractiveRequest) => {
        const answers: string[] = [];
        for (const [index, item] of prompts.entries()) {
          const question = item.prompt.trim().replace(/:$/, '') || 'Response';
          const answer = await vscode.window.showInputBox({
            title: name.trim() ? `${title} — ${name.trim()}` : title,
            prompt: index === 0 && instructions.trim() ? `${instructions.trim()} ${question}` : question,
            password: !item.echo,
            ignoreFocusOut: true,
          });
          if (answer === undefined) {
            return undefined;
          }
          answers.push(answer);
        }
        return answers;
      },

      verifyHostKey: (info: HostKeyInfo) => this.verifyHostKey(config, info),

      passwordAccepted: async (password: string) => {
        this.sessionPasswords.set(passwordKey, password);
        if (this.store.savePasswords) {
          await this.store.storeSecret(passwordKey, password);
        }
      },

      passphraseAccepted: async (keyPath: string, passphrase: string) => {
        if (this.store.savePasswords) {
          await this.store.storeSecret(ConnectionStore.passphraseKey(keyPath), passphrase);
        }
      },
    };
  }

  /** Trust-on-first-use host key checking, in the manner of OpenSSH's known_hosts. */
  private async verifyHostKey(config: ConnectionConfig, info: HostKeyInfo): Promise<boolean> {
    const { host, port, keyType, fingerprint } = info;
    const where = port === 22 ? host : `${host}:${port}`;
    const known = this.store.knownHostKeys(host, port);
    if (known[keyType] === fingerprint) {
      return true;
    }

    const trustedTypes = Object.keys(known);
    if (trustedTypes.length === 0) {
      if (this.store.hostKeyChecking === 'accept-new') {
        this.logger.info(`[${config.name}] trusting new host key for ${where}: ${keyType} ${fingerprint}`);
        await this.store.trustHostKey(host, port, keyType, fingerprint, false);
        return true;
      }
      const detail = [
        `The server's ${keyType} key fingerprint is:`,
        fingerprint,
        '',
        'You have not connected to this server before.',
        'If you were given a fingerprint by whoever runs the server, check that it matches.',
      ].join('\n');
      const choice = await vscode.window.showWarningMessage(
        `Do you trust the server "${where}"?`,
        { modal: true, detail },
        'Trust and Connect',
      );
      if (choice !== 'Trust and Connect') {
        return false;
      }
      await this.store.trustHostKey(host, port, keyType, fingerprint, false);
      return true;
    }

    // The server is known, but not by this key: either its key was replaced or
    // it shows a kind of key it did not show before. Someone intercepting the
    // connection looks exactly the same, so this is never accepted silently.
    const before = trustedTypes.map((type) => `${type} ${known[type]}`).join(', ');
    this.logger.warn(`[${config.name}] host key for ${where} changed: was ${before}, now ${keyType} ${fingerprint}`);
    const detail = [
      'The server is presenting a different key from the one you trusted before.',
      'This happens when a server is reinstalled or reconfigured, but it can also mean someone is intercepting the connection.',
      '',
      `Trusted before: ${before}`,
      `Presented now: ${keyType} ${fingerprint}`,
      '',
      'Only continue if you know why the key changed.',
    ].join('\n');
    const choice = await vscode.window.showWarningMessage(
      `The identity of "${where}" has changed.`,
      { modal: true, detail },
      'Trust New Key',
    );
    if (choice !== 'Trust New Key') {
      return false;
    }
    await this.store.trustHostKey(host, port, keyType, fingerprint, true);
    return true;
  }
}

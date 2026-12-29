import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { parseConnections, serializeConnection } from './core/config';
import type { ConnectionConfig, Logger } from './core/types';
import { connectionIdFromName, expandHome } from './core/util';

const SECTION = 'sftpEsy';
const KNOWN_HOSTS_KEY = 'knownHosts';

/** Fingerprints trusted for one server, by key type (e.g. `ssh-ed25519`). */
export type KnownHostKeys = Record<string, string>;

/**
 * Everything the extension persists: connections (user settings), secrets
 * (system keychain) and trusted host keys (extension storage).
 */
export class ConnectionStore implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires when the list of saved connections changes. */
  readonly onDidChange = this.changed.event;
  private readonly subscription: vscode.Disposable;
  private cache: ConnectionConfig[] | undefined;
  private reportedProblems = '';

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger: Logger,
  ) {
    this.subscription = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${SECTION}.connections`)) {
        this.cache = undefined;
        this.changed.fire();
      }
    });
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }

  // ------------------------------------------------------------ connections

  list(): ConnectionConfig[] {
    if (!this.cache) {
      const raw = vscode.workspace.getConfiguration(SECTION).get<unknown>('connections');
      const { connections, problems } = parseConnections(raw);
      this.cache = connections;
      this.reportProblems(problems);
    }
    return this.cache;
  }

  get(id: string): ConnectionConfig | undefined {
    return this.list().find((connection) => connection.id === id);
  }

  /** Adds a connection, or replaces the one with id `replaceId`. */
  async save(config: Omit<ConnectionConfig, 'id'>, replaceId?: string): Promise<ConnectionConfig> {
    const serialized = serializeConnection(config);
    await this.write((raw) => {
      const index = replaceId === undefined ? -1 : raw.findIndex((item) => rawId(item) === replaceId);
      if (index >= 0) {
        raw[index] = serialized;
      } else {
        raw.push(serialized);
      }
      return raw;
    });
    const id = connectionIdFromName(config.name);
    const saved = this.get(id);
    if (!saved) {
      throw new Error(`The connection "${config.name}" could not be saved to your settings`);
    }
    return saved;
  }

  async remove(id: string): Promise<void> {
    await this.write((raw) => raw.filter((item) => rawId(item) !== id));
  }

  private async write(mutate: (raw: unknown[]) => unknown[]): Promise<void> {
    const config = vscode.workspace.getConfiguration(SECTION);
    const current = config.inspect<unknown>('connections')?.globalValue;
    const next = mutate(Array.isArray(current) ? [...current] : []);
    await config.update('connections', next, vscode.ConfigurationTarget.Global);
    this.cache = undefined;
  }

  private reportProblems(problems: string[]): void {
    const summary = problems.join('\n');
    if (summary === this.reportedProblems) {
      return;
    }
    this.reportedProblems = summary;
    if (problems.length === 0) {
      return;
    }
    for (const problem of problems) {
      this.logger.warn(`Settings: ${problem}`);
    }
    void vscode.window
      .showWarningMessage(
        problems.length === 1
          ? `SFTP: ${problems[0]}.`
          : `SFTP: ${problems.length} saved connections were ignored because their settings are invalid.`,
        'Open Settings',
      )
      .then((choice) => {
        if (choice) {
          void vscode.commands.executeCommand('workbench.action.openSettingsJson', {
            revealSetting: { key: `${SECTION}.connections` },
          });
        }
      });
  }

  // --------------------------------------------------------------- settings

  get hostKeyChecking(): 'ask' | 'accept-new' {
    return this.setting<string>('hostKeyChecking', 'ask') === 'accept-new' ? 'accept-new' : 'ask';
  }

  get savePasswords(): boolean {
    return this.setting<boolean>('savePasswords', true) !== false;
  }

  get showHiddenFiles(): boolean {
    return this.setting<boolean>('showHiddenFiles', true) !== false;
  }

  get connectTimeoutMs(): number {
    const seconds = Number(this.setting('connectTimeout', 20));
    return (Number.isFinite(seconds) && seconds >= 1 ? seconds : 20) * 1000;
  }

  get keepaliveIntervalMs(): number {
    const seconds = Number(this.setting('keepaliveInterval', 30));
    return (Number.isFinite(seconds) && seconds >= 0 ? seconds : 30) * 1000;
  }

  private setting<T>(name: string, fallback: T): T {
    return vscode.workspace.getConfiguration(SECTION).get<T>(name, fallback);
  }

  // ---------------------------------------------------------------- secrets

  /**
   * Passwords are stored per endpoint rather than per connection name, so a
   * saved password is only ever sent to the server it was entered for, even
   * if a connection is later edited to point somewhere else.
   */
  static passwordKey(config: Pick<ConnectionConfig, 'username' | 'host' | 'port'>): string {
    return `password:${config.username}@${config.host.toLowerCase()}:${config.port}`;
  }

  static passphraseKey(keyPath: string): string {
    return `passphrase:${nodePath.resolve(expandHome(keyPath))}`;
  }

  getSecret(key: string): Thenable<string | undefined> {
    return this.context.secrets.get(key);
  }

  storeSecret(key: string, value: string): Thenable<void> {
    return this.context.secrets.store(key, value);
  }

  deleteSecret(key: string): Thenable<void> {
    return this.context.secrets.delete(key);
  }

  // ------------------------------------------------------------ known hosts

  knownHostKeys(host: string, port: number): KnownHostKeys {
    return this.knownHosts()[hostId(host, port)] ?? {};
  }

  /** Records a host key as trusted. With `replace`, keys previously trusted for the host are dropped. */
  async trustHostKey(host: string, port: number, keyType: string, fingerprint: string, replace: boolean): Promise<void> {
    const all = { ...this.knownHosts() };
    const id = hostId(host, port);
    all[id] = { ...(replace ? {} : all[id]), [keyType]: fingerprint };
    await this.context.globalState.update(KNOWN_HOSTS_KEY, all);
  }

  private knownHosts(): Record<string, KnownHostKeys> {
    return this.context.globalState.get<Record<string, KnownHostKeys>>(KNOWN_HOSTS_KEY, {});
  }
}

function hostId(host: string, port: number): string {
  return `${host.toLowerCase()}:${port}`;
}

/** The id a raw settings entry would get, or `undefined` if it has no usable name. */
function rawId(item: unknown): string | undefined {
  if (typeof item !== 'object' || item === null) {
    return undefined;
  }
  const name = (item as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() ? connectionIdFromName(name.trim()) : undefined;
}

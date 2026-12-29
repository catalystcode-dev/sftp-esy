import * as os from 'node:os';
import * as nodePath from 'node:path';
import { posix } from 'node:path';
import type { ConnectionConfig } from './types';

/** Joins a remote directory and a child name. Remote paths always use `/`. */
export function joinRemote(dir: string, name: string): string {
  return posix.join(dir, name);
}

export function remoteDirname(path: string): string {
  return posix.dirname(path);
}

export function remoteBasename(path: string): string {
  return posix.basename(path);
}

/**
 * Resolves the folder a connection should open in. `home` is the directory the
 * server reports for the login; a relative or `~`-prefixed `remotePath` is
 * taken relative to it.
 */
export function resolveRemoteRoot(remotePath: string | undefined, home: string): string {
  const raw = remotePath?.trim();
  if (!raw || raw === '~' || raw === '.') {
    return home;
  }
  if (raw.startsWith('~/')) {
    return posix.resolve(home, raw.slice(2));
  }
  return posix.resolve(home, raw);
}

/** Expands a leading `~` in a local path. */
export function expandHome(path: string): string {
  if (path === '~') {
    return os.homedir();
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return nodePath.join(os.homedir(), path.slice(2));
  }
  return path;
}

/**
 * Whether a name reported by the server can be used as a single path
 * component. Servers are untrusted here: a name such as `../../x` must never
 * be joined onto a local download folder. A backslash is an ordinary
 * character on most servers but a path separator on a Windows client.
 */
export function isSafeEntryName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (name === '' || name === '.' || name === '..') {
    return false;
  }
  return !(platform === 'win32' ? /[/\\\0]/ : /[/\0]/).test(name);
}

/**
 * Whether a file with this remote name can be created as it is on this
 * computer. Windows reserves some characters and names; `a:b`, for one, would
 * be written into a hidden stream of the file `a`.
 */
export function isSafeLocalName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!isSafeEntryName(name, platform)) {
    return false;
  }
  if (platform !== 'win32') {
    return true;
  }
  return (
    !/[<>:"|?*\x00-\x1f]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)
  );
}

/**
 * What two names must differ in to be separate files on this computer.
 * Windows and macOS normally ignore upper and lower case.
 */
export function localNameKey(name: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' || platform === 'darwin' ? name.normalize('NFC').toLowerCase() : name;
}

/**
 * Turns a connection name into the identifier used as a URI authority.
 * Authorities are compared case-insensitively, so the result is lowercase.
 */
export function connectionIdFromName(name: string): string {
  const id = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return id || 'connection';
}

/** `user@host`, with the port appended when it is not the default. */
export function describeEndpoint(config: Pick<ConnectionConfig, 'username' | 'host' | 'port'>): string {
  const port = config.port === 22 ? '' : `:${config.port}`;
  return `${config.username}@${config.host}${port}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Runs `fn` over `items` with at most `limit` calls in flight. Rejects as soon
 * as one call fails; no further items are started after that.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** A counting semaphore: `run` waits for a free slot before calling `fn`. */
export class Limiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) {
        next(); // hand the slot straight to the next waiter
      } else {
        this.active--;
      }
    }
  }
}

/**
 * A timeout that can be suspended, used so time the user spends answering a
 * prompt does not count against the connection timeout.
 */
export class PausableTimeout {
  private handle: NodeJS.Timeout | undefined;
  private pauses = 0;
  private stopped = false;

  constructor(
    private readonly ms: number,
    private readonly onTimeout: () => void,
  ) {}

  start(): void {
    if (this.stopped || this.pauses > 0) {
      return;
    }
    clearTimeout(this.handle);
    this.handle = setTimeout(this.onTimeout, this.ms);
  }

  pause(): void {
    this.pauses++;
    clearTimeout(this.handle);
    this.handle = undefined;
  }

  resume(): void {
    this.pauses = Math.max(0, this.pauses - 1);
    this.start();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.handle);
    this.handle = undefined;
  }
}

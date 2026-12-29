import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import { type SftpConnection, temporarySibling } from './sftpConnection';
import { SftpError, errorMessage, isSftpError } from './types';
import { isSafeLocalName, joinRemote, localNameKey, remoteBasename } from './util';

export interface TransferOptions {
  /** Aborting stops the transfer; the returned promise rejects with kind `cancelled`. */
  signal?: AbortSignal;
  /** Called once, before any data moves, with the size of the whole job. */
  onStart?(plan: { files: number; bytes: number }): void;
  /** Called as data moves, with the number of bytes since the previous call. */
  onProgress?(deltaBytes: number): void;
  /** Called when a file starts transferring, with its path relative to the job. */
  onFile?(relativePath: string): void;
}

export interface TransferResult {
  files: number;
  bytes: number;
  /** Entries that were left out, with the reason, e.g. links to folders. */
  skipped: string[];
}

interface PlannedFile {
  local: string;
  remote: string;
  size: number;
  /** Path shown to the user while this file transfers. */
  label: string;
}

interface Plan {
  /** Directories to create, parents before children. */
  dirs: Array<{ local: string; remote: string }>;
  files: PlannedFile[];
  skipped: string[];
}

interface Job {
  /** Set once the transfer is over, whatever the outcome; nothing new may start. */
  stopped: boolean;
  /** Incomplete files that must not be left behind if the transfer stops early. */
  readonly partial: Set<string>;
}

interface Steps {
  makeDirectory(dir: { local: string; remote: string }): Promise<void>;
  transferFile(sftp: SFTPWrapper, file: PlannedFile, job: Job): Promise<void>;
  /** Removes an incomplete file. */
  discard(path: string): Promise<void>;
}

/** Files in flight at once. Each one already pipelines many chunk requests. */
const FILE_CONCURRENCY = 4;
/** How long to wait for files in flight to let go before cleaning up after them. */
const CLEANUP_WAIT_MS = 3000;

/**
 * Uploads local files and folders (recursively) into the remote directory
 * `remoteDir`. A remote file that is replaced keeps its old contents until
 * the new ones have arrived in full.
 */
export async function upload(
  connection: SftpConnection,
  localPaths: readonly string[],
  remoteDir: string,
  options: TransferOptions = {},
): Promise<TransferResult> {
  const names = localPaths.map((local) => nodePath.basename(local));
  rejectClashingNames(names, (name) => name);

  const plan: Plan = { dirs: [], files: [], skipped: [] };
  for (const [index, local] of localPaths.entries()) {
    throwIfAborted(options.signal);
    await planUpload(local, joinRemote(remoteDir, names[index]), names[index], plan, options.signal);
  }

  const put = (sftp: SFTPWrapper, file: PlannedFile, target: string, mode?: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const step = (_total: number, chunk: number): void => options.onProgress?.(chunk);
      sftp.fastPut(file.local, target, mode === undefined ? { step } : { step, mode }, (err) =>
        err ? reject(transferError(connection, err, file.label)) : resolve(),
      );
    });

  return runTransfer(connection, plan, options, {
    makeDirectory: (dir) => connection.ensureDirectory(dir.remote),

    transferFile: async (sftp, file, job) => {
      const existing = await connection.lookup(file.remote);
      throwIfStopped(job);
      if (existing?.kind === 'file' && !existing.isSymbolicLink) {
        // Send to a temporary name and swap it in at the end.
        const incoming = temporarySibling(file.remote, 'uploading');
        job.partial.add(incoming);
        try {
          await put(sftp, file, incoming, existing.mode ? existing.mode & 0o7777 : undefined);
          throwIfStopped(job);
          await connection.replace(incoming, file.remote);
          job.partial.delete(incoming);
          return;
        } catch (err) {
          if (!isSftpError(err, 'permissionDenied') || job.stopped) {
            throw err;
          }
          // A folder that takes no new files may still allow changing this one.
          await connection.delete(incoming, { recursive: false }).catch(() => undefined);
          job.partial.delete(incoming);
        }
      } else if (!existing) {
        job.partial.add(file.remote);
      }
      // New files, links (written through to their target), and the fallback above.
      await put(sftp, file, file.remote);
      job.partial.delete(file.remote);
    },

    discard: (path) => connection.delete(path, { recursive: false }),
  });
}

/**
 * Downloads remote files and folders (recursively) into the local directory
 * `localDir`. A local file that is replaced keeps its old contents until the
 * new ones have arrived in full.
 */
export async function download(
  connection: SftpConnection,
  remotePaths: readonly string[],
  localDir: string,
  options: TransferOptions = {},
): Promise<TransferResult> {
  const plan: Plan = { dirs: [], files: [], skipped: [] };
  const usable = remotePaths.filter((remote) => {
    if (isSafeLocalName(remoteBasename(remote))) {
      return true;
    }
    plan.skipped.push(`${remote} (its name cannot be used on this computer)`);
    return false;
  });
  rejectClashingNames(usable.map(remoteBasename), localNameKey);

  for (const remote of usable) {
    throwIfAborted(options.signal);
    const name = remoteBasename(remote);
    await planDownload(connection, remote, nodePath.join(localDir, name), name, plan, options.signal);
  }

  const get = (sftp: SFTPWrapper, file: PlannedFile, target: string, mode?: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const step = (_total: number, chunk: number): void => options.onProgress?.(chunk);
      sftp.fastGet(file.remote, target, mode === undefined ? { step } : { step, mode }, (err) =>
        err ? reject(transferError(connection, err, file.label)) : resolve(),
      );
    });

  return runTransfer(connection, plan, options, {
    makeDirectory: async (dir) => {
      await fs.mkdir(dir.local, { recursive: true });
    },

    transferFile: async (sftp, file, job) => {
      const existing = await fs.lstat(file.local).catch(() => undefined);
      throwIfStopped(job);
      if (existing?.isFile()) {
        // Receive under a temporary name and swap it in at the end.
        const incoming = temporarySibling(file.local, 'downloading');
        job.partial.add(incoming);
        await get(sftp, file, incoming, existing.mode & 0o7777);
        throwIfStopped(job);
        await moveIntoPlace(incoming, file.local);
        job.partial.delete(incoming);
        return;
      }
      if (!existing) {
        job.partial.add(file.local);
      }
      await get(sftp, file, file.local);
      job.partial.delete(file.local);
    },

    discard: (path) => fs.rm(path, { force: true }),
  });
}

async function runTransfer(
  connection: SftpConnection,
  plan: Plan,
  options: TransferOptions,
  steps: Steps,
): Promise<TransferResult> {
  const bytes = plan.files.reduce((sum, file) => sum + file.size, 0);
  options.onStart?.({ files: plan.files.length, bytes });
  throwIfAborted(options.signal);

  // A dedicated channel: ending it is how in-flight requests are stopped, both
  // when the user cancels and when one file fails while others are running.
  const sftp = await connection.openChannel();
  const { signal } = options;
  const job: Job = { stopped: false, partial: new Set() };
  const workers: Array<Promise<void>> = [];
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  const work = async (): Promise<void> => {
    for (const dir of plan.dirs) {
      throwIfStopped(job, signal);
      await steps.makeDirectory(dir);
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < plan.files.length) {
        const file = plan.files[next++];
        throwIfStopped(job, signal);
        options.onFile?.(file.label);
        await steps.transferFile(sftp, file, job);
      }
    };
    for (let i = 0; i < Math.min(FILE_CONCURRENCY, plan.files.length); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
  };

  try {
    await Promise.race([work(), aborted]);
  } catch (err) {
    job.stopped = true;
    sftp.end();
    // Files in flight notice the closed channel and let go of what they have
    // open; after that, what they left half-written can be removed.
    await settledWithin(workers, CLEANUP_WAIT_MS);
    await Promise.allSettled([...job.partial].map((path) => steps.discard(path)));
    throw signal?.aborted ? cancelled() : err;
  } finally {
    job.stopped = true;
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
    sftp.end();
  }
  return { files: plan.files.length, bytes, skipped: plan.skipped };
}

async function planUpload(
  local: string,
  remote: string,
  label: string,
  plan: Plan,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  let stat;
  try {
    stat = await fs.stat(local);
  } catch (err) {
    plan.skipped.push(`${label} (${errorMessage(err)})`);
    return;
  }
  if (stat.isFile()) {
    plan.files.push({ local, remote, size: stat.size, label });
    return;
  }
  if (!stat.isDirectory()) {
    plan.skipped.push(`${label} (not a regular file)`);
    return;
  }
  plan.dirs.push({ local, remote });
  const children = await fs.readdir(local, { withFileTypes: true });
  for (const child of children) {
    const childLocal = nodePath.join(local, child.name);
    const childLabel = `${label}/${child.name}`;
    if (child.isSymbolicLink()) {
      // Follow links to files; a link to a folder could loop forever.
      const target = await fs.stat(childLocal).catch(() => undefined);
      if (!target?.isFile()) {
        plan.skipped.push(`${childLabel} (${target ? 'link to a folder' : 'broken link'})`);
        continue;
      }
    }
    await planUpload(childLocal, joinRemote(remote, child.name), childLabel, plan, signal);
  }
}

async function planDownload(
  connection: SftpConnection,
  remote: string,
  local: string,
  label: string,
  plan: Plan,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  const stat = await connection.stat(remote);
  if (stat.kind === 'file') {
    plan.files.push({ local, remote, size: stat.size, label });
    return;
  }
  if (stat.kind !== 'directory') {
    plan.skipped.push(`${label} (not a regular file)`);
    return;
  }
  plan.dirs.push({ local, remote });
  await planDownloadDir(connection, remote, local, label, plan, signal);
}

async function planDownloadDir(
  connection: SftpConnection,
  remote: string,
  local: string,
  label: string,
  plan: Plan,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  // `readdir` already drops names that could escape the target folder.
  const entries = await connection.readdir(remote);
  // Names the server keeps apart may be one and the same name locally.
  const taken = new Map<string, string>();
  for (const entry of entries) {
    const childRemote = joinRemote(remote, entry.name);
    const childLocal = nodePath.join(local, entry.name);
    const childLabel = `${label}/${entry.name}`;
    if (!isSafeLocalName(entry.name)) {
      plan.skipped.push(`${childLabel} (its name cannot be used on this computer)`);
      continue;
    }
    const key = localNameKey(entry.name);
    const clash = taken.get(key);
    if (clash !== undefined) {
      plan.skipped.push(`${childLabel} (would overwrite "${clash}" on this computer)`);
      continue;
    }
    if (entry.kind === 'file') {
      taken.set(key, entry.name);
      plan.files.push({ local: childLocal, remote: childRemote, size: entry.size, label: childLabel });
    } else if (entry.kind === 'directory' && !entry.isSymbolicLink) {
      taken.set(key, entry.name);
      plan.dirs.push({ local: childLocal, remote: childRemote });
      await planDownloadDir(connection, childRemote, childLocal, childLabel, plan, signal);
    } else {
      plan.skipped.push(`${childLabel} (${entry.kind === 'directory' ? 'link to a folder' : 'not a regular file'})`);
    }
  }
}

/** Two items written to the same place at the same time would corrupt each other. */
function rejectClashingNames(names: readonly string[], keyOf: (name: string) => string): void {
  const taken = new Map<string, string>();
  for (const name of names) {
    const clash = taken.get(keyOf(name));
    if (clash !== undefined) {
      throw new SftpError(
        'exists',
        clash === name
          ? `Two of the selected items are named "${name}". Transfer them separately so that one does not replace the other.`
          : `"${clash}" and "${name}" would get the same name on this computer. Transfer them separately.`,
      );
    }
    taken.set(keyOf(name), name);
  }
}

/** Replaces `to` with the finished file `from`. */
async function moveIntoPlace(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
      throw err;
    }
    // Windows refuses to rename over a file that another program has open,
    // but usually still allows writing into it.
    await fs.copyFile(from, to);
    await fs.rm(from, { force: true });
  }
}

function settledWithin(promises: ReadonlyArray<Promise<unknown>>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void Promise.allSettled(promises).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function transferError(connection: SftpConnection, err: unknown, label: string): SftpError {
  const mapped = connection.toError(err);
  if (mapped.kind === 'connection') {
    return mapped;
  }
  return new SftpError(mapped.kind, `${label}: ${mapped.message}`, { cause: err });
}

function cancelled(): SftpError {
  return new SftpError('cancelled', 'Transfer cancelled');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw cancelled();
  }
}

function throwIfStopped(job: Job, signal?: AbortSignal): void {
  if (job.stopped || signal?.aborted) {
    throw cancelled();
  }
}

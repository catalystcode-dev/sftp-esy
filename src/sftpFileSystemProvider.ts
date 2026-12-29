import * as vscode from 'vscode';
import type { ConnectionManager } from './connectionManager';
import type { SftpConnection } from './core/sftpConnection';
import { type FileStat, type Logger, SftpError, errorMessage, isSftpError } from './core/types';

export const SFTP_SCHEME = 'sftp';

/** `sftp://<connection id>/<absolute remote path>` */
export function toSftpUri(connectionId: string, path: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: SFTP_SCHEME,
    authority: connectionId,
    path: path.startsWith('/') ? path : `/${path}`,
  });
}

/**
 * Exposes saved connections to VS Code as a file system, which is what lets
 * remote files open in normal editors and remote folders be added to a
 * workspace.
 */
export class SftpFileSystemProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;
  /** The most recent failure, so callers that only get `false` back from VS Code can explain it. */
  private lastFailure: { message: string; at: number } | undefined;

  constructor(
    private readonly manager: ConnectionManager,
    private readonly logger: Logger,
  ) {}

  dispose(): void {
    this.changes.dispose();
  }

  /** SFTP has no change notifications; the view refreshes after our own operations instead. */
  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return this.run(uri, async (connection, path) => toVscodeStat(await connection.stat(path)));
  }

  readDirectory(uri: vscode.Uri): Promise<Array<[string, vscode.FileType]>> {
    return this.run(uri, async (connection, path) => {
      const entries = await connection.readdir(path);
      return entries.map((entry): [string, vscode.FileType] => [entry.name, toFileType(entry)]);
    });
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.run(uri, (connection, path) => connection.mkdir(path));
    this.notify([{ type: vscode.FileChangeType.Created, uri }]);
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.run(uri, (connection, path) => connection.readFile(path));
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { readonly create: boolean; readonly overwrite: boolean },
  ): Promise<void> {
    const existed = await this.run(uri, async (connection, path) => {
      const existing = await statIfExists(connection, path);
      if (existing?.kind === 'directory') {
        throw vscode.FileSystemError.FileIsADirectory(uri);
      }
      if (!existing && !options.create) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      if (existing && !options.overwrite) {
        throw vscode.FileSystemError.FileExists(uri);
      }
      await connection.writeFile(path, content);
      return existing !== undefined;
    });
    this.notify([{ type: existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
  }

  async delete(uri: vscode.Uri, options: { readonly recursive: boolean }): Promise<void> {
    await this.run(uri, (connection, path) => connection.delete(path, { recursive: options.recursive }));
    this.notify([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { readonly overwrite: boolean }): Promise<void> {
    if (oldUri.authority !== newUri.authority) {
      throw this.remember(vscode.FileSystemError.NoPermissions('Moving files between different servers is not supported'));
    }
    await this.run(oldUri, (connection, path) => connection.rename(path, newUri.path, { overwrite: options.overwrite }), newUri);
    this.notify([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }

  /** Announces changes made outside this provider, such as a finished upload. */
  notify(events: vscode.FileChangeEvent[]): void {
    this.changes.fire(events);
  }

  /** The reason for a failure in the last few seconds, if there was one. */
  recentFailure(): string | undefined {
    return this.lastFailure && Date.now() - this.lastFailure.at < 5000 ? this.lastFailure.message : undefined;
  }

  private async run<T>(
    uri: vscode.Uri,
    work: (connection: SftpConnection, path: string) => Promise<T>,
    targetUri?: vscode.Uri,
  ): Promise<T> {
    try {
      return await this.manager.use(uri.authority, (connection) => work(connection, uri.path || '/'));
    } catch (err) {
      throw this.remember(this.toFileSystemError(err, uri, targetUri));
    }
  }

  private remember<E extends Error>(error: E): E {
    // VS Code constantly probes for files that may not exist; that is not a failure.
    if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) {
      this.lastFailure = { message: error.message, at: Date.now() };
    }
    return error;
  }

  private toFileSystemError(err: unknown, uri: vscode.Uri, targetUri?: vscode.Uri): Error {
    if (err instanceof vscode.FileSystemError) {
      return err;
    }
    if (!(err instanceof SftpError)) {
      this.logger.error(`${uri.toString(true)}: ${errorMessage(err)}`);
      return new vscode.FileSystemError(errorMessage(err));
    }
    switch (err.kind) {
      case 'notFound':
        return vscode.FileSystemError.FileNotFound(err.message);
      case 'exists':
        return vscode.FileSystemError.FileExists(targetUri ?? uri);
      case 'permissionDenied':
        this.logger.warn(err.message);
        return vscode.FileSystemError.NoPermissions(err.message);
      case 'connection':
      case 'auth':
      case 'hostKey':
      case 'cancelled':
        return vscode.FileSystemError.Unavailable(err.message);
      default:
        this.logger.warn(err.message);
        return new vscode.FileSystemError(err.message);
    }
  }
}

async function statIfExists(connection: SftpConnection, path: string): Promise<FileStat | undefined> {
  try {
    return await connection.stat(path);
  } catch (err) {
    if (isSftpError(err, 'notFound')) {
      return undefined;
    }
    throw err;
  }
}

function toFileType(stat: FileStat): vscode.FileType {
  let type = vscode.FileType.Unknown;
  if (stat.kind === 'file') {
    type = vscode.FileType.File;
  } else if (stat.kind === 'directory') {
    type = vscode.FileType.Directory;
  }
  return stat.isSymbolicLink ? type | vscode.FileType.SymbolicLink : type;
}

function toVscodeStat(stat: FileStat): vscode.FileStat {
  return {
    type: toFileType(stat),
    // SFTP does not report a creation time.
    ctime: 0,
    mtime: stat.mtime,
    size: stat.size,
  };
}

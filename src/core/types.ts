export type AuthMethod = 'password' | 'privateKey' | 'agent';

/** A saved connection, as resolved from the user's settings. */
export interface ConnectionConfig {
  /** Stable identifier derived from the name; used as the authority of `sftp://` URIs. */
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath?: string;
  agent?: string;
  remotePath?: string;
}

export type FileKind = 'file' | 'directory' | 'other';

export interface FileStat {
  /** Kind of the entry itself, or of its target when it is a symbolic link. */
  kind: FileKind;
  isSymbolicLink: boolean;
  size: number;
  /** Modification time in milliseconds since the epoch. */
  mtime: number;
  /** Raw POSIX mode bits, or 0 when the server did not report them. */
  mode: number;
}

export interface DirEntry extends FileStat {
  name: string;
}

export type ConnectionState = 'disconnected' | 'connecting' | 'connected';

export type SftpErrorKind =
  | 'notFound'
  | 'permissionDenied'
  | 'exists'
  | 'cancelled'
  | 'connection'
  | 'auth'
  | 'hostKey'
  | 'unsupported'
  | 'failure';

export class SftpError extends Error {
  readonly kind: SftpErrorKind;

  constructor(kind: SftpErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SftpError';
    this.kind = kind;
  }
}

export function isSftpError(err: unknown, kind?: SftpErrorKind): err is SftpError {
  return err instanceof SftpError && (kind === undefined || err.kind === kind);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

export const nullLogger: Logger = { info() {}, warn() {}, error() {}, debug() {} };

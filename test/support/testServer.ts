import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Server, utils } from 'ssh2';
import type { AuthContext, Connection } from 'ssh2';

/**
 * A real SSH server for tests: ssh2 handles the transport and login, and the
 * system's OpenSSH `sftp-server` binary serves the files, so the client is
 * exercised against the implementation most servers actually run.
 */

export type TestAuthMethod = 'password' | 'publickey' | 'keyboard-interactive';

export interface TestUser {
  password?: string;
  /** Authorized public keys in OpenSSH format. */
  publicKeys?: string[];
}

export interface TestServerOptions {
  /** Directory the SFTP session starts in. */
  root: string;
  users: Record<string, TestUser>;
  /** Methods the server offers. Defaults to all three. */
  methods?: TestAuthMethod[];
  /**
   * Require every offered method to succeed, in order (multi-factor login).
   * As OpenSSH does, the server then names only the method that is due next.
   */
  requireAll?: boolean;
  /** Answer a correct password with a demand to change it, as for an expired account. */
  expiredPassword?: boolean;
  /** Kind of host key to present. Defaults to ed25519. */
  hostKeyType?: 'ed25519' | 'ecdsa';
  /** Prompts for keyboard-interactive; defaults to a single hidden password prompt. */
  keyboard?: { prompts: Array<{ prompt: string; echo: boolean }>; answers: string[] };
  /** Port to listen on. Defaults to any free port. */
  port?: number;
}

export interface TestServer {
  readonly port: number;
  /** Fingerprint of the host key, in the `SHA256:…` form the client reports. */
  readonly hostFingerprint: string;
  /** One entry per login attempt, e.g. `password:ok` or `publickey:fail`. */
  readonly attempts: string[];
  /** Number of SSH connections accepted so far. */
  readonly connectionCount: number;
  /** Abruptly drops every connected client, as a network failure would. */
  dropClients(): void;
  /** Ends every SFTP session while leaving the SSH connections open. */
  endSftpSessions(): void;
  close(): Promise<void>;
}

const SFTP_SERVER_CANDIDATES = [
  '/usr/libexec/sftp-server',
  '/usr/lib/openssh/sftp-server',
  '/usr/libexec/openssh/sftp-server',
  '/usr/lib/ssh/sftp-server',
];

export function findSftpServerBinary(): string | undefined {
  return SFTP_SERVER_CANDIDATES.find((candidate) => fs.existsSync(candidate));
}

export interface TestKeyPair {
  privateKey: string;
  publicKey: string;
}

export function generateKeyPair(passphrase?: string): TestKeyPair {
  const pair = passphrase
    ? utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr', rounds: 16 })
    : utils.generateKeyPairSync('ed25519');
  return { privateKey: pair.private, publicKey: pair.public };
}

export function startTestServer(options: TestServerOptions): Promise<TestServer> {
  const binary = findSftpServerBinary();
  if (!binary) {
    return Promise.reject(new Error('No OpenSSH sftp-server binary found on this machine'));
  }
  const hostKey =
    options.hostKeyType === 'ecdsa'
      ? (() => {
          const pair = utils.generateKeyPairSync('ecdsa', { bits: 256 });
          return { privateKey: pair.private, publicKey: pair.public };
        })()
      : generateKeyPair();
  const offered = options.methods ?? ['password', 'publickey', 'keyboard-interactive'];
  const attempts: string[] = [];
  const clients = new Set<Connection>();
  const sftpProcesses = new Set<ChildProcess>();
  let connectionCount = 0;

  const server = new Server({ hostKeys: [hostKey.privateKey] }, (client) => {
    connectionCount++;
    clients.add(client);
    const passed = new Set<TestAuthMethod>();

    client.on('authentication', (ctx: AuthContext) => {
      const user = options.users[ctx.username];
      const remaining = (): TestAuthMethod[] => {
        const left = offered.filter((method) => !passed.has(method));
        return options.requireAll ? left.slice(0, 1) : left;
      };
      const reject = (): void => {
        attempts.push(`${ctx.method}:fail`);
        ctx.reject(remaining(), false);
      };
      const accept = (method: TestAuthMethod): void => {
        attempts.push(`${method}:ok`);
        passed.add(method);
        if (options.requireAll && remaining().length > 0) {
          ctx.reject(remaining(), true);
        } else {
          ctx.accept();
        }
      };

      if (ctx.method === 'none' || !user || !offered.includes(ctx.method as TestAuthMethod)) {
        if (ctx.method === 'none') {
          ctx.reject(remaining(), false);
        } else {
          reject();
        }
        return;
      }
      // With multi-factor login the methods must be completed in the offered order.
      if (options.requireAll && remaining()[0] !== ctx.method) {
        reject();
        return;
      }

      switch (ctx.method) {
        case 'password':
          if (user.password !== undefined && ctx.password === user.password) {
            if (options.expiredPassword) {
              attempts.push('password:expired');
              ctx.requestChange('Your password has expired. Enter a new one:', () => {});
              return;
            }
            accept('password');
          } else {
            reject();
          }
          return;
        case 'publickey': {
          const match = (user.publicKeys ?? []).find((publicKey) => {
            const parsed = utils.parseKey(publicKey);
            return !(parsed instanceof Error) && parsed.getPublicSSH().equals(ctx.key.data);
          });
          if (!match) {
            reject();
            return;
          }
          if (!ctx.signature || !ctx.blob) {
            // The client is only asking whether this key would be acceptable.
            ctx.accept();
            return;
          }
          const parsed = utils.parseKey(match);
          if (!(parsed instanceof Error) && parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
            accept('publickey');
          } else {
            reject();
          }
          return;
        }
        case 'keyboard-interactive': {
          const keyboard = options.keyboard ?? {
            prompts: [{ prompt: 'Password: ', echo: false }],
            answers: [user.password ?? ''],
          };
          ctx.prompt(keyboard.prompts, (answers: string[]) => {
            const ok =
              answers.length === keyboard.answers.length &&
              answers.every((answer, index) => answer === keyboard.answers[index]);
            if (ok) {
              accept('keyboard-interactive');
            } else {
              reject();
            }
          });
          return;
        }
        default:
          reject();
      }
    });

    client.on('ready', () => {
      client.on('session', (acceptSession) => {
        const session = acceptSession();
        session.on('subsystem', (accept, rejectSubsystem, info) => {
          if (info.name !== 'sftp') {
            rejectSubsystem();
            return;
          }
          const channel = accept();
          const child = spawn(binary, ['-d', options.root], { stdio: ['pipe', 'pipe', 'ignore'] });
          channel.pipe(child.stdin);
          child.stdout.pipe(channel);
          child.stdin.on('error', () => {});
          sftpProcesses.add(child);
          child.on('exit', () => {
            sftpProcesses.delete(child);
            channel.end();
          });
          channel.on('close', () => child.kill());
        });
      });
    });
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const parsedHostKey = utils.parseKey(hostKey.publicKey);
      if (parsedHostKey instanceof Error) {
        reject(parsedHostKey);
        return;
      }
      const digest = createHash('sha256').update(parsedHostKey.getPublicSSH()).digest('base64').replace(/=+$/, '');
      resolve({
        port: (server.address() as AddressInfo).port,
        hostFingerprint: `SHA256:${digest}`,
        attempts,
        get connectionCount() {
          return connectionCount;
        },
        dropClients() {
          for (const client of clients) {
            // Destroy the socket rather than ending the session politely.
            (client as unknown as { _sock?: { destroy(): void } })._sock?.destroy();
          }
        },
        endSftpSessions() {
          for (const child of sftpProcesses) {
            child.kill();
          }
        },
        close() {
          return new Promise<void>((done) => {
            for (const client of clients) {
              client.end();
            }
            server.close(() => done());
          });
        },
      });
    });
  });
}

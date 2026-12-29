import { type ChildProcess, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AuthUi,
  HostKeyInfo,
  KeyboardInteractiveRequest,
  PassphraseRequest,
  PasswordRequest,
} from '../../src/core/sftpConnection';
import type { ConnectionConfig } from '../../src/core/types';

/** An {@link AuthUi} that answers from queues and records everything it was asked. */
export class ScriptedUi implements AuthUi {
  passwords: Array<string | undefined> = [];
  passphrases: Array<string | undefined> = [];
  keyboardAnswers: Array<string[] | undefined> = [];
  trustHost = true;
  /** Delay before each password answer, to simulate a slow typist. */
  passwordDelayMs = 0;

  readonly passwordRequests: PasswordRequest[] = [];
  readonly passphraseRequests: PassphraseRequest[] = [];
  readonly keyboardRequests: KeyboardInteractiveRequest[] = [];
  readonly hostKeys: HostKeyInfo[] = [];
  acceptedPassword: string | undefined;
  acceptedPassphrase: string | undefined;

  async password(request: PasswordRequest): Promise<string | undefined> {
    this.passwordRequests.push(request);
    if (this.passwordDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.passwordDelayMs));
    }
    return this.passwords.shift();
  }

  async passphrase(request: PassphraseRequest): Promise<string | undefined> {
    this.passphraseRequests.push(request);
    return this.passphrases.shift();
  }

  async keyboardInteractive(request: KeyboardInteractiveRequest): Promise<string[] | undefined> {
    this.keyboardRequests.push(request);
    return this.keyboardAnswers.shift();
  }

  async verifyHostKey(info: HostKeyInfo): Promise<boolean> {
    this.hostKeys.push(info);
    return this.trustHost;
  }

  passwordAccepted(password: string): void {
    this.acceptedPassword = password;
  }

  passphraseAccepted(_keyPath: string, passphrase: string): void {
    this.acceptedPassphrase = passphrase;
  }
}

export function testConfig(port: number, overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'test',
    name: 'Test',
    host: '127.0.0.1',
    port,
    username: 'alice',
    authMethod: 'password',
    ...overrides,
  };
}

/** Creates a temp directory; the real path is returned so it matches what the server reports. */
export async function makeTempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`)));
}

export async function removeDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

/** Collects `relative path -> contents` for every file under `dir`, for comparing trees. */
export async function readTree(dir: string, base = dir): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.set(`${path.relative(base, full).split(path.sep).join('/')}/`, Buffer.alloc(0));
      for (const [key, value] of await readTree(full, base)) {
        out.set(key, value);
      }
    } else if (entry.isFile()) {
      out.set(path.relative(base, full).split(path.sep).join('/'), await fs.readFile(full));
    }
  }
  return out;
}

export interface TestAgent {
  /** Path of the agent's socket, as `SSH_AUTH_SOCK` would hold it. */
  socket: string;
  stop(): Promise<void>;
}

/**
 * Starts a private `ssh-agent` holding the given unencrypted key files.
 * Resolves to `undefined` where OpenSSH's agent is not installed.
 */
export async function startTestAgent(keyFiles: string[]): Promise<TestAgent | undefined> {
  // Socket paths have a short length limit, so not the usual temp folder.
  const dir = await fs.mkdtemp(process.platform === 'win32' ? path.join(os.tmpdir(), 'sa-') : '/tmp/sa-');
  const socket = path.join(dir, 'agent.sock');
  let agent: ChildProcess;
  try {
    agent = spawn('ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' });
  } catch {
    await removeDir(dir);
    return undefined;
  }
  const failed = new Promise<boolean>((resolve) => {
    agent.once('error', () => resolve(true));
    agent.once('exit', () => resolve(true));
  });
  const stop = async (): Promise<void> => {
    agent.kill();
    await removeDir(dir);
  };
  const deadline = Date.now() + 5000;
  for (;;) {
    if (await fs.stat(socket).then(() => true, () => false)) {
      break;
    }
    const gone = await Promise.race([failed, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 25))]);
    if (gone || Date.now() > deadline) {
      await stop();
      return undefined;
    }
  }
  for (const keyFile of keyFiles) {
    const added = await new Promise<boolean>((resolve) => {
      execFile('ssh-add', [keyFile], { env: { ...process.env, SSH_AUTH_SOCK: socket } }, (err) => resolve(!err));
    });
    if (!added) {
      await stop();
      return undefined;
    }
  }
  return { socket, stop };
}

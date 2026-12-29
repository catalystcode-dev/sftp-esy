import { strict as assert } from 'node:assert';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { type ConnectionOptions, SftpConnection, isAccountPasswordPrompt } from '../../src/core/sftpConnection';
import { type ConnectionConfig, type ConnectionState, SftpError } from '../../src/core/types';
import { ScriptedUi, type TestAgent, makeTempDir, removeDir, startTestAgent, testConfig } from '../support/helpers';
import {
  type TestServer,
  type TestServerOptions,
  findSftpServerBinary,
  generateKeyPair,
  startTestServer,
} from '../support/testServer';

const skip = findSftpServerBinary() ? false : 'no OpenSSH sftp-server binary on this machine';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function rejectsWithKind(kind: SftpError['kind'], message?: RegExp) {
  return (err: unknown): boolean => {
    assert.ok(err instanceof SftpError, `expected an SftpError, got ${String(err)}`);
    assert.equal(err.kind, kind, err.message);
    if (message) {
      assert.match(err.message, message);
    }
    return true;
  };
}

describe('SftpConnection login', { skip }, () => {
  let root: string;
  let keys: string;
  let server: TestServer | undefined;
  const connections: SftpConnection[] = [];

  const serve = async (options: Partial<TestServerOptions> = {}): Promise<TestServer> => {
    server = await startTestServer({ root, users: { alice: { password: 'secret' } }, ...options });
    return server;
  };
  const open = (config: ConnectionConfig, ui: ScriptedUi, options?: ConnectionOptions): SftpConnection => {
    const connection = new SftpConnection(config, ui, options);
    connections.push(connection);
    return connection;
  };
  const writeKey = async (name: string, contents: string): Promise<string> => {
    const file = path.join(keys, name);
    await fs.writeFile(file, contents, { mode: 0o600 });
    return file;
  };

  before(async () => {
    root = await makeTempDir('sftp-login-root');
    keys = await makeTempDir('sftp-login-keys');
  });
  after(async () => {
    await removeDir(root);
    await removeDir(keys);
  });
  afterEach(async () => {
    for (const connection of connections.splice(0)) {
      connection.disconnect();
    }
    await server?.close();
    server = undefined;
  });

  it('logs in with a password and reports the home directory', async () => {
    const { port, hostFingerprint } = await serve();
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    const connection = open(testConfig(port), ui);
    const states: ConnectionState[] = [];
    connection.onDidChangeState((state) => states.push(state));

    await connection.connect();

    assert.equal(connection.state, 'connected');
    assert.deepEqual(states, ['connecting', 'connected']);
    assert.equal(connection.home, root);
    assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: undefined }]);
    assert.equal(ui.acceptedPassword, 'secret');
    assert.deepEqual(ui.hostKeys, [{ host: '127.0.0.1', port, keyType: 'ssh-ed25519', fingerprint: hostFingerprint }]);
  });

  it('shares one attempt between concurrent callers', async () => {
    const testServer = await serve();
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    const connection = open(testConfig(testServer.port), ui);

    await Promise.all([connection.connect(), connection.connect(), connection.connect()]);
    await connection.connect();

    assert.equal(testServer.connectionCount, 1);
    assert.equal(ui.passwordRequests.length, 1);
  });

  it('asks again after a wrong password and reports only the accepted one', async () => {
    const { port } = await serve();
    const ui = new ScriptedUi();
    ui.passwords = ['wrong', 'secret'];
    const connection = open(testConfig(port), ui);

    await connection.connect();

    assert.deepEqual(
      ui.passwordRequests.map((r) => r.attempt),
      [1, 2],
    );
    assert.equal(ui.acceptedPassword, 'secret');
  });

  it('gives up after three wrong passwords', async () => {
    const testServer = await serve({ methods: ['password'] });
    const ui = new ScriptedUi();
    ui.passwords = ['a', 'b', 'c', 'd'];
    const connection = open(testConfig(testServer.port), ui);

    await assert.rejects(connection.connect(), rejectsWithKind('auth', /password was not accepted/));

    assert.equal(ui.passwordRequests.length, 3);
    assert.equal(ui.acceptedPassword, undefined);
    assert.equal(connection.state, 'disconnected');
    assert.equal(testServer.attempts.filter((a) => a === 'password:fail').length, 3);
  });

  it('aborts quietly when the password prompt is dismissed', async () => {
    const { port } = await serve();
    const ui = new ScriptedUi();
    ui.passwords = [undefined];
    const connection = open(testConfig(port), ui);

    await assert.rejects(connection.connect(), rejectsWithKind('cancelled'));
    assert.equal(connection.state, 'disconnected');
  });

  it('refuses to log in when the host key is not trusted', async () => {
    const testServer = await serve();
    const ui = new ScriptedUi();
    ui.trustHost = false;
    ui.passwords = ['secret'];
    const connection = open(testConfig(testServer.port), ui);

    await assert.rejects(connection.connect(), rejectsWithKind('hostKey'));

    assert.equal(ui.passwordRequests.length, 0, 'no credentials may be requested for an untrusted host');
    assert.deepEqual(testServer.attempts, []);
  });

  it('logs in with a private key', async () => {
    const pair = generateKeyPair();
    const { port } = await serve({ users: { alice: { publicKeys: [pair.publicKey] } } });
    const ui = new ScriptedUi();
    const keyPath = await writeKey('plain', pair.privateKey);
    const connection = open(testConfig(port, { authMethod: 'privateKey', privateKeyPath: keyPath }), ui);

    await connection.connect();

    assert.equal(connection.state, 'connected');
    assert.equal(ui.passwordRequests.length, 0);
    assert.equal(ui.passphraseRequests.length, 0);
  });

  it('unlocks an encrypted key, asking again after a wrong passphrase', async () => {
    const pair = generateKeyPair('open sesame');
    const { port } = await serve({ users: { alice: { publicKeys: [pair.publicKey] } } });
    const ui = new ScriptedUi();
    ui.passphrases = ['wrong', 'open sesame'];
    const keyPath = await writeKey('locked', pair.privateKey);
    const connection = open(testConfig(port, { authMethod: 'privateKey', privateKeyPath: keyPath }), ui);

    await connection.connect();

    assert.deepEqual(ui.passphraseRequests, [
      { keyPath, attempt: 1 },
      { keyPath, attempt: 2 },
    ]);
    assert.equal(ui.acceptedPassphrase, 'open sesame');
  });

  it('stops when disconnected while the passphrase prompt is open', async () => {
    const pair = generateKeyPair('open sesame');
    const testServer = await serve({ users: { alice: { publicKeys: [pair.publicKey] } } });
    const ui = new ScriptedUi();
    let answer: (passphrase: string) => void = () => {};
    ui.passphrase = () => new Promise<string>((resolve) => (answer = resolve));
    const keyPath = await writeKey('locked-cancel', pair.privateKey);
    const connection = open(testConfig(testServer.port, { authMethod: 'privateKey', privateKeyPath: keyPath }), ui);

    const attempt = connection.connect();
    await sleep(20);
    connection.disconnect();
    answer('open sesame');

    await assert.rejects(attempt, rejectsWithKind('cancelled'));
    assert.equal(testServer.connectionCount, 0, 'the server is never contacted');
    assert.equal(connection.state, 'disconnected');
  });

  it('explains a missing or unusable key file without contacting the server', async () => {
    const testServer = await serve();
    const pair = generateKeyPair();
    const publicPath = await writeKey('only.pub', pair.publicKey);
    const garbagePath = await writeKey('garbage', 'this is not a key');

    const cases: Array<[string | undefined, RegExp]> = [
      [undefined, /No private key file is set/],
      [path.join(keys, 'missing'), /Cannot read the private key/],
      [publicPath, /is a public key/],
      [garbagePath, /Cannot use the private key/],
    ];
    for (const [privateKeyPath, message] of cases) {
      const connection = open(testConfig(testServer.port, { authMethod: 'privateKey', privateKeyPath }), new ScriptedUi());
      await assert.rejects(connection.connect(), rejectsWithKind('auth', message));
    }
    assert.equal(testServer.connectionCount, 0);
  });

  it('offers a password when the server does not accept the key', async () => {
    const authorized = generateKeyPair();
    const other = generateKeyPair();
    const testServer = await serve({ users: { alice: { password: 'secret', publicKeys: [authorized.publicKey] } } });
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    const keyPath = await writeKey('other', other.privateKey);
    const connection = open(testConfig(testServer.port, { authMethod: 'privateKey', privateKeyPath: keyPath }), ui);

    await connection.connect();

    assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: 'keyRejected' }]);
    assert.deepEqual(testServer.attempts, ['publickey:fail', 'password:ok']);
  });

  it('names the rejected key when no other method is available', async () => {
    const other = generateKeyPair();
    const { port } = await serve({ methods: ['publickey'] });
    const keyPath = await writeKey('rejected', other.privateKey);
    const connection = open(testConfig(port, { authMethod: 'privateKey', privateKeyPath: keyPath }), new ScriptedUi());

    await assert.rejects(connection.connect(), rejectsWithKind('auth', /did not accept the private key/));
  });

  it('completes a multi-factor login: key first, then password', async () => {
    const pair = generateKeyPair();
    const testServer = await serve({
      users: { alice: { password: 'secret', publicKeys: [pair.publicKey] } },
      methods: ['publickey', 'password'],
      requireAll: true,
    });
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    const keyPath = await writeKey('mfa', pair.privateKey);
    const connection = open(testConfig(testServer.port, { authMethod: 'privateKey', privateKeyPath: keyPath }), ui);

    await connection.connect();

    assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: 'secondFactor' }]);
    assert.deepEqual(testServer.attempts, ['publickey:ok', 'password:ok']);
    assert.equal(ui.acceptedPassword, 'secret');
  });

  it('completes a multi-factor login: password first, then key', async () => {
    const pair = generateKeyPair();
    const testServer = await serve({
      users: { alice: { password: 'secret', publicKeys: [pair.publicKey] } },
      methods: ['password', 'publickey'],
      requireAll: true,
    });
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    const keyPath = await writeKey('mfa-second', pair.privateKey);
    const connection = open(testConfig(testServer.port, { authMethod: 'privateKey', privateKeyPath: keyPath }), ui);

    await connection.connect();

    assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: undefined }], 'the key is not blamed for anything');
    assert.deepEqual(testServer.attempts, ['password:ok', 'publickey:ok']);
    assert.equal(ui.acceptedPassword, 'secret');
  });

  it('keeps the password apart from a one-time code asked for afterwards', async () => {
    const testServer = await serve({
      methods: ['password', 'keyboard-interactive'],
      requireAll: true,
      keyboard: { prompts: [{ prompt: "One-time password (OATH) for `alice': ", echo: false }], answers: ['123456'] },
    });
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    ui.keyboardAnswers = [['123456']];
    const connection = open(testConfig(testServer.port), ui);

    await connection.connect();

    assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: undefined }], 'the password is asked for once');
    assert.equal(ui.keyboardRequests.length, 1, 'the code is asked for as what it is');
    assert.equal(ui.acceptedPassword, 'secret', 'the code is not remembered in place of the password');
    assert.deepEqual(testServer.attempts, ['password:ok', 'keyboard-interactive:ok']);
  });

  it('does not take a one-time code prompt for the password', async () => {
    const { port } = await serve({
      methods: ['keyboard-interactive'],
      keyboard: { prompts: [{ prompt: 'One-time password: ', echo: false }], answers: ['123456'] },
    });
    const ui = new ScriptedUi();
    ui.keyboardAnswers = [['123456']];
    const connection = open(testConfig(port), ui);

    await connection.connect();

    assert.equal(ui.passwordRequests.length, 0);
    assert.equal(ui.acceptedPassword, undefined);
  });

  it('recognises only plain account password prompts', () => {
    for (const prompt of ['Password: ', 'password', "alice@example.com's password: ", 'Password for alice@EXAMPLE.COM: ']) {
      assert.equal(isAccountPasswordPrompt(prompt), true, prompt);
    }
    for (const prompt of [
      'New password: ',
      'Retype new password: ',
      '(current) UNIX password: ',
      'One-time password: ',
      "One-time password (OATH) for `alice': ",
      'Verification code: ',
      'Password + code: ',
    ]) {
      assert.equal(isAccountPasswordPrompt(prompt), false, prompt);
    }
  });

  it('explains an expired password instead of timing out', async () => {
    const testServer = await serve({ expiredPassword: true });
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    const connection = open(testConfig(testServer.port), ui, { connectTimeoutMs: 5000 });

    await assert.rejects(connection.connect(), rejectsWithKind('auth', /has expired/));
    assert.deepEqual(testServer.attempts, ['password:expired']);
  });

  describe('with an SSH agent', () => {
    let agent: TestAgent | undefined;
    const held = generateKeyPair();

    before(async () => {
      agent = await startTestAgent([await writeKey('agent-key', held.privateKey)]);
    });
    after(async () => {
      await agent?.stop();
    });
    const agentConfig = (port: number): ConnectionConfig => testConfig(port, { authMethod: 'agent', agent: agent?.socket });

    it('logs in with a key the agent holds', async (t) => {
      if (!agent) {
        t.skip('ssh-agent is not available');
        return;
      }
      const testServer = await serve({ users: { alice: { publicKeys: [held.publicKey] } }, methods: ['publickey'] });
      const ui = new ScriptedUi();
      const connection = open(agentConfig(testServer.port), ui);

      await connection.connect();

      assert.equal(connection.state, 'connected');
      assert.deepEqual(testServer.attempts, ['publickey:ok']);
      assert.equal(ui.passwordRequests.length, 0);
    });

    it('goes on to a one-time code after the agent key is accepted', async (t) => {
      if (!agent) {
        t.skip('ssh-agent is not available');
        return;
      }
      const testServer = await serve({
        users: { alice: { publicKeys: [held.publicKey] } },
        methods: ['publickey', 'keyboard-interactive'],
        requireAll: true,
        keyboard: { prompts: [{ prompt: 'Verification code: ', echo: true }], answers: ['123456'] },
      });
      const ui = new ScriptedUi();
      ui.keyboardAnswers = [['123456']];
      const connection = open(agentConfig(testServer.port), ui);

      await connection.connect();

      assert.deepEqual(testServer.attempts, ['publickey:ok', 'keyboard-interactive:ok']);
    });

    it('goes on to a password after the agent key is accepted', async (t) => {
      if (!agent) {
        t.skip('ssh-agent is not available');
        return;
      }
      const testServer = await serve({
        users: { alice: { password: 'secret', publicKeys: [held.publicKey] } },
        methods: ['publickey', 'password'],
        requireAll: true,
      });
      const ui = new ScriptedUi();
      ui.passwords = ['secret'];
      const connection = open(agentConfig(testServer.port), ui);

      await connection.connect();

      assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: 'secondFactor' }]);
      assert.deepEqual(testServer.attempts, ['publickey:ok', 'password:ok']);
    });

    it('offers a password when the server accepts none of the agent keys', async (t) => {
      if (!agent) {
        t.skip('ssh-agent is not available');
        return;
      }
      const testServer = await serve({ users: { alice: { password: 'secret', publicKeys: [generateKeyPair().publicKey] } } });
      const ui = new ScriptedUi();
      ui.passwords = ['secret'];
      const connection = open(agentConfig(testServer.port), ui);

      await connection.connect();

      assert.deepEqual(ui.passwordRequests, [{ attempt: 1, reason: 'keyRejected' }]);
      assert.deepEqual(testServer.attempts, ['publickey:fail', 'password:ok']);
    });

    it('names the agent when its keys are refused and nothing else is on offer', async (t) => {
      if (!agent) {
        t.skip('ssh-agent is not available');
        return;
      }
      const { port } = await serve({ users: { alice: { publicKeys: [generateKeyPair().publicKey] } }, methods: ['publickey'] });
      const ui = new ScriptedUi();
      const connection = open(agentConfig(port), ui);

      await assert.rejects(connection.connect(), rejectsWithKind('auth', /did not accept any key from the SSH agent/));
      assert.equal(ui.passwordRequests.length, 0, 'no password is asked for when the server takes none');
    });

    it('says so when no agent is running', async () => {
      const { port } = await serve({ methods: ['publickey'] });
      const connection = open(testConfig(port, { authMethod: 'agent', agent: path.join(keys, 'no-such.sock') }), new ScriptedUi());

      await assert.rejects(connection.connect(), rejectsWithKind('auth', /SSH agent/));
    });
  });

  it('answers a keyboard-interactive password prompt with the password', async () => {
    const testServer = await serve({ methods: ['keyboard-interactive'] });
    const ui = new ScriptedUi();
    ui.passwords = ['nope', 'secret'];
    const connection = open(testConfig(testServer.port), ui);

    await connection.connect();

    assert.equal(ui.keyboardRequests.length, 0, 'a plain password prompt should not use the generic dialog');
    assert.deepEqual(testServer.attempts, ['keyboard-interactive:fail', 'keyboard-interactive:ok']);
    assert.equal(ui.acceptedPassword, 'secret');
  });

  it('passes other keyboard-interactive prompts through to the user', async () => {
    const { port } = await serve({
      methods: ['keyboard-interactive'],
      keyboard: {
        prompts: [
          { prompt: 'Password: ', echo: false },
          { prompt: 'Verification code: ', echo: true },
        ],
        answers: ['secret', '123456'],
      },
    });
    const ui = new ScriptedUi();
    ui.keyboardAnswers = [['secret', '123456']];
    const connection = open(testConfig(port), ui);

    await connection.connect();

    assert.deepEqual(ui.keyboardRequests[0].prompts, [
      { prompt: 'Password: ', echo: false },
      { prompt: 'Verification code: ', echo: true },
    ]);
    assert.equal(ui.acceptedPassword, undefined, 'one-time answers must not be remembered');
  });

  it('reports a refused connection', async () => {
    // Bind and release a port so that nothing is listening on it.
    const probe = net.createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => probe.once('listening', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));

    const connection = open(testConfig(port), new ScriptedUi());
    await assert.rejects(connection.connect(), rejectsWithKind('connection', /refused the connection on port/));
  });

  it('reports an unknown host', async () => {
    const connection = open(testConfig(22, { host: 'no-such-host.invalid' }), new ScriptedUi(), {
      connectTimeoutMs: 5000,
    });
    await assert.rejects(connection.connect(), rejectsWithKind('connection', /Cannot find the server/));
  });

  describe('timeouts', () => {
    let silent: net.Server;
    let silentPort: number;
    const sockets = new Set<net.Socket>();

    beforeEach(async () => {
      // Accepts connections and then never says anything.
      silent = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => {});
      });
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      silentPort = (silent.address() as AddressInfo).port;
    });
    afterEach(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise((resolve) => silent.close(resolve));
    });

    it('gives up on a server that never answers', async () => {
      const connection = open(testConfig(silentPort), new ScriptedUi(), { connectTimeoutMs: 150 });
      const started = Date.now();
      await assert.rejects(connection.connect(), rejectsWithKind('connection', /Timed out/));
      assert.ok(Date.now() - started < 2000);
      assert.equal(connection.state, 'disconnected');
    });

    it('does not count time the user spends on a prompt', async () => {
      const { port } = await serve();
      const ui = new ScriptedUi();
      ui.passwords = ['secret'];
      ui.passwordDelayMs = 500;
      const connection = open(testConfig(port), ui, { connectTimeoutMs: 200 });

      await connection.connect();
      assert.equal(connection.state, 'connected');
    });

    it('can be cancelled while a login is in progress', async () => {
      const connection = open(testConfig(silentPort), new ScriptedUi(), { connectTimeoutMs: 10_000 });
      const attempt = connection.connect();
      await sleep(50);
      connection.disconnect();
      await assert.rejects(attempt, rejectsWithKind('cancelled'));
      assert.equal(connection.state, 'disconnected');
    });
  });
});

describe('SftpConnection file operations', { skip }, () => {
  let root: string;
  let outside: string;
  let server: TestServer;
  let connection: SftpConnection;
  let ui: ScriptedUi;
  let dir: string;
  let counter = 0;

  const local = (...parts: string[]): string => path.join(dir, ...parts);
  const remote = (...parts: string[]): string => [dir, ...parts].join('/');

  before(async () => {
    root = await makeTempDir('sftp-files-root');
    outside = await makeTempDir('sftp-files-outside');
    server = await startTestServer({ root, users: { alice: { password: 'secret' } } });
    ui = new ScriptedUi();
    ui.passwords = ['secret'];
    connection = new SftpConnection(testConfig(server.port), ui);
    await connection.connect();
  });
  after(async () => {
    connection.disconnect();
    await server.close();
    await removeDir(root);
    await removeDir(outside);
  });
  beforeEach(async () => {
    dir = path.join(root, `case-${++counter}`);
    await fs.mkdir(dir);
  });

  it('lists a directory with the kind of every entry', async () => {
    await fs.writeFile(local('file.txt'), 'hello');
    await fs.mkdir(local('folder'));
    await fs.writeFile(local('.hidden'), '');
    await fs.symlink(local('file.txt'), local('link-to-file'));
    await fs.symlink(local('folder'), local('link-to-folder'));
    await fs.symlink(local('nowhere'), local('broken-link'));

    const entries = await connection.readdir(dir);
    const summary = Object.fromEntries(
      entries.map((e) => [e.name, `${e.kind}${e.isSymbolicLink ? ' (link)' : ''}`]),
    );

    assert.deepEqual(summary, {
      '.hidden': 'file',
      'broken-link': 'other (link)',
      'file.txt': 'file',
      folder: 'directory',
      'link-to-file': 'file (link)',
      'link-to-folder': 'directory (link)',
    });
    const file = entries.find((e) => e.name === 'file.txt');
    assert.equal(file?.size, 5);
    assert.ok(Math.abs((file?.mtime ?? 0) - Date.now()) < 60_000, 'mtime is in milliseconds');
    assert.equal(entries.find((e) => e.name === 'link-to-file')?.size, 5, 'a link reports its target size');
  });

  it('stats files, folders, links and missing paths', async () => {
    await fs.writeFile(local('a.txt'), 'abc');
    await fs.symlink(local('a.txt'), local('link'));
    await fs.symlink(local('gone'), local('dangling'));

    assert.deepEqual(pick(await connection.stat(remote('a.txt'))), { kind: 'file', isSymbolicLink: false, size: 3 });
    assert.deepEqual(pick(await connection.stat(dir)), { kind: 'directory', isSymbolicLink: false });
    assert.deepEqual(pick(await connection.stat(remote('link'))), { kind: 'file', isSymbolicLink: true, size: 3 });
    assert.equal((await connection.stat(remote('dangling'))).kind, 'other');
    await assert.rejects(connection.stat(remote('missing')), rejectsWithKind('notFound', /missing/));

    assert.equal(await connection.exists(remote('a.txt')), true);
    assert.equal(await connection.exists(remote('dangling')), true);
    assert.equal(await connection.exists(remote('missing')), false);
  });

  it('round-trips file contents, including empty, binary and large files', async () => {
    const samples: Record<string, Buffer> = {
      'empty.bin': Buffer.alloc(0),
      'text.txt': Buffer.from('héllo wörld\n', 'utf8'),
      'binary.bin': Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      'large.bin': Buffer.from(Array.from({ length: 700_000 }, (_, i) => (i * 31) % 251)),
    };
    for (const [name, data] of Object.entries(samples)) {
      await connection.writeFile(remote(name), data);
      assert.ok((await fs.readFile(local(name))).equals(data), `${name} written correctly`);
      assert.ok((await connection.readFile(remote(name))).equals(data), `${name} read back correctly`);
    }
  });

  it('replaces existing contents completely when overwriting', async () => {
    await connection.writeFile(remote('f.txt'), Buffer.from('a much longer original text'));
    await connection.writeFile(remote('f.txt'), Buffer.from('short'));
    assert.equal(await fs.readFile(local('f.txt'), 'utf8'), 'short');
  });

  it('accepts a Uint8Array view into a larger buffer', async () => {
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9]);
    await connection.writeFile(remote('view.bin'), backing.subarray(2, 5));
    assert.deepEqual([...(await fs.readFile(local('view.bin')))], [1, 2, 3]);
  });

  it('fails clearly when writing into a missing folder or reading a missing file', async () => {
    await assert.rejects(connection.writeFile(remote('nope', 'f.txt'), Buffer.from('x')), rejectsWithKind('notFound'));
    await assert.rejects(connection.readFile(remote('nope.txt')), rejectsWithKind('notFound'));
  });

  it('reports permission problems', async () => {
    await fs.writeFile(local('locked.txt'), 'x');
    await fs.chmod(local('locked.txt'), 0o000);
    try {
      await assert.rejects(connection.readFile(remote('locked.txt')), rejectsWithKind('permissionDenied'));
    } finally {
      await fs.chmod(local('locked.txt'), 0o644);
    }
  });

  it('creates directories and distinguishes the ways that can fail', async () => {
    await connection.mkdir(remote('new'));
    assert.ok((await fs.stat(local('new'))).isDirectory());

    await assert.rejects(connection.mkdir(remote('new')), rejectsWithKind('exists'));
    await assert.rejects(connection.mkdir(remote('a', 'b')), rejectsWithKind('notFound'));

    await connection.ensureDirectory(remote('new'));
    await connection.ensureDirectory(remote('fresh'));
    assert.ok((await fs.stat(local('fresh'))).isDirectory());

    await fs.writeFile(local('file'), '');
    await assert.rejects(connection.ensureDirectory(remote('file')), rejectsWithKind('exists', /file is in the way/));
  });

  it('renames, and only replaces an existing target when asked to', async () => {
    await fs.writeFile(local('a.txt'), 'A');
    await fs.writeFile(local('b.txt'), 'B');

    await connection.rename(remote('a.txt'), remote('c.txt'), { overwrite: false });
    assert.equal(await fs.readFile(local('c.txt'), 'utf8'), 'A');

    await assert.rejects(connection.rename(remote('c.txt'), remote('b.txt'), { overwrite: false }), rejectsWithKind('exists'));
    assert.equal(await fs.readFile(local('b.txt'), 'utf8'), 'B', 'target untouched');

    await connection.rename(remote('c.txt'), remote('b.txt'), { overwrite: true });
    assert.equal(await fs.readFile(local('b.txt'), 'utf8'), 'A');
    assert.equal(await connection.exists(remote('c.txt')), false);

    await assert.rejects(connection.rename(remote('missing'), remote('x'), { overwrite: false }), rejectsWithKind('notFound'));
  });

  it('replaces a non-empty folder when renaming over it with overwrite', async () => {
    await fs.mkdir(local('src'));
    await fs.writeFile(local('src', 'new.txt'), 'new');
    await fs.mkdir(local('dst'));
    await fs.writeFile(local('dst', 'old.txt'), 'old');

    await connection.rename(remote('src'), remote('dst'), { overwrite: true });

    assert.deepEqual(await fs.readdir(local('dst')), ['new.txt']);
    assert.deepEqual(await fs.readdir(dir), ['dst'], 'neither the source nor a spare copy is left');
  });

  it('checks that the source exists before replacing anything', async () => {
    await fs.mkdir(local('dst'));
    await fs.writeFile(local('dst', 'old.txt'), 'old');
    await fs.writeFile(local('keep.txt'), 'keep');

    await assert.rejects(connection.rename(remote('missing'), remote('dst'), { overwrite: true }), rejectsWithKind('notFound'));
    await assert.rejects(connection.rename(remote('missing'), remote('keep.txt'), { overwrite: true }), rejectsWithKind('notFound'));

    assert.deepEqual(await fs.readdir(local('dst')), ['old.txt']);
    assert.equal(await fs.readFile(local('keep.txt'), 'utf8'), 'keep');
    assert.deepEqual((await fs.readdir(dir)).sort(), ['dst', 'keep.txt']);
  });

  it('puts a folder back when the server refuses to replace it after all', async () => {
    await fs.mkdir(local('locked', 'src'), { recursive: true });
    await fs.writeFile(local('locked', 'src', 'new.txt'), 'new');
    await fs.mkdir(local('dst'));
    await fs.writeFile(local('dst', 'old.txt'), 'old');
    // Nothing can be moved out of a folder that may not be changed.
    await fs.chmod(local('locked'), 0o555);
    try {
      await assert.rejects(
        connection.rename(remote('locked', 'src'), remote('dst'), { overwrite: true }),
        rejectsWithKind('permissionDenied'),
      );
    } finally {
      await fs.chmod(local('locked'), 0o755);
    }

    assert.deepEqual(await fs.readdir(local('dst')), ['old.txt'], 'the target is as it was');
    assert.deepEqual((await fs.readdir(dir)).sort(), ['dst', 'locked']);
    assert.deepEqual(await fs.readdir(local('locked', 'src')), ['new.txt']);
  });

  it('describes a link itself with lookup, and nothing as undefined', async () => {
    await fs.writeFile(local('real.txt'), 'x');
    await fs.symlink('real.txt', local('link'));

    assert.deepEqual(
      [(await connection.lookup(remote('link')))?.isSymbolicLink, (await connection.lookup(remote('real.txt')))?.kind],
      [true, 'file'],
    );
    assert.equal(await connection.lookup(remote('nothing')), undefined);
  });

  it('deletes files and empty folders, and refuses a non-empty folder without recursive', async () => {
    await fs.writeFile(local('f'), '');
    await fs.mkdir(local('empty'));
    await fs.mkdir(local('full'));
    await fs.writeFile(local('full', 'x'), '');

    await connection.delete(remote('f'), { recursive: false });
    await connection.delete(remote('empty'), { recursive: false });
    await assert.rejects(connection.delete(remote('full'), { recursive: false }), rejectsWithKind('failure', /is it empty/));
    await assert.rejects(connection.delete(remote('missing'), { recursive: true }), rejectsWithKind('notFound'));

    assert.deepEqual(await fs.readdir(dir), ['full']);
  });

  it('deletes a deep tree without following links out of it', async () => {
    await fs.writeFile(path.join(outside, 'precious.txt'), 'keep me');
    for (let i = 0; i < 6; i++) {
      await fs.mkdir(local('tree', `d${i}`, 'nested', 'deeper'), { recursive: true });
      for (let j = 0; j < 8; j++) {
        await fs.writeFile(local('tree', `d${i}`, 'nested', `f${j}.txt`), 'x');
      }
    }
    await fs.symlink(outside, local('tree', 'link-to-outside'));
    await fs.symlink(path.join(outside, 'precious.txt'), local('tree', 'd0', 'link-to-file'));

    await connection.delete(remote('tree'), { recursive: true });

    assert.equal(await connection.exists(remote('tree')), false);
    assert.equal(await fs.readFile(path.join(outside, 'precious.txt'), 'utf8'), 'keep me');
  });

  it('removes a link to a folder without touching the folder', async () => {
    await fs.mkdir(local('real'));
    await fs.writeFile(local('real', 'keep.txt'), 'keep');
    await fs.symlink(local('real'), local('alias'));

    await connection.delete(remote('alias'), { recursive: true });

    assert.equal(await connection.exists(remote('alias')), false);
    assert.equal(await fs.readFile(local('real', 'keep.txt'), 'utf8'), 'keep');
  });

  it('resolves relative paths against the home directory', async () => {
    assert.equal(await connection.realpath('.'), root);
    assert.equal(await connection.realpath(`${dir}/../`), root);
  });

  it('notices a dropped connection and can reconnect', async () => {
    const states: ConnectionState[] = [];
    const unsubscribe = connection.onDidChangeState((state) => states.push(state));
    await fs.writeFile(local('still-here.txt'), 'yes');

    server.dropClients();
    await waitFor(() => connection.state === 'disconnected');
    await assert.rejects(connection.readdir(dir), rejectsWithKind('connection'));

    ui.passwords = ['secret'];
    await connection.connect();
    unsubscribe();

    assert.deepEqual(states, ['disconnected', 'connecting', 'connected']);
    assert.equal((await connection.readFile(remote('still-here.txt'))).toString(), 'yes');
  });

  it('treats an ended SFTP session as a lost connection even if SSH stays up', async () => {
    await fs.writeFile(local('after.txt'), 'ok');

    server.endSftpSessions();
    await waitFor(() => connection.state === 'disconnected');
    await assert.rejects(connection.stat(dir), rejectsWithKind('connection'));

    ui.passwords = ['secret'];
    await connection.connect();
    assert.equal((await connection.readFile(remote('after.txt'))).toString(), 'ok');
  });

  it('fails pending requests when the connection drops mid-flight', async () => {
    await fs.writeFile(local('big.bin'), Buffer.alloc(8 * 1024 * 1024, 1));
    const pending = connection.readFile(remote('big.bin'));
    const outcome = pending.then(
      () => 'completed',
      (err: unknown) => err,
    );
    server.dropClients();
    const result = await outcome;
    // On a fast machine the read may finish before the drop lands; if it does
    // not, the failure must be reported as a lost connection.
    if (result !== 'completed') {
      rejectsWithKind('connection')(result);
    }
    await waitFor(() => connection.state === 'disconnected');
    ui.passwords = ['secret'];
    await connection.connect();
  });
});

function pick(stat: { kind: string; isSymbolicLink: boolean; size: number }) {
  return stat.kind === 'directory'
    ? { kind: stat.kind, isSymbolicLink: stat.isSymbolicLink }
    : { kind: stat.kind, isSymbolicLink: stat.isSymbolicLink, size: stat.size };
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for a condition');
    }
    await sleep(10);
  }
}

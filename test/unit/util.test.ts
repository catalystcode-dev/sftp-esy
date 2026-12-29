import { strict as assert } from 'node:assert';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { parseConnections, parseHostInput, serializeConnection } from '../../src/core/config';
import {
  Limiter,
  PausableTimeout,
  connectionIdFromName,
  describeEndpoint,
  expandHome,
  formatBytes,
  isSafeEntryName,
  isSafeLocalName,
  localNameKey,
  mapLimit,
  resolveRemoteRoot,
} from '../../src/core/util';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('connectionIdFromName', () => {
  it('produces a lowercase identifier safe to use as a URI authority', () => {
    assert.equal(connectionIdFromName('My Server (prod)'), 'my-server-prod');
    assert.equal(connectionIdFromName('  web_01.example  '), 'web_01.example');
    assert.equal(connectionIdFromName('user@host:22/path?x#y'), 'user-host-22-path-x-y');
  });

  it('keeps letters from other scripts and never returns an empty id', () => {
    assert.equal(connectionIdFromName('Сервер'), 'сервер');
    assert.equal(connectionIdFromName('!!!'), 'connection');
  });
});

describe('resolveRemoteRoot', () => {
  it('uses the home directory when no path is configured', () => {
    assert.equal(resolveRemoteRoot(undefined, '/home/alice'), '/home/alice');
    assert.equal(resolveRemoteRoot('  ', '/home/alice'), '/home/alice');
    assert.equal(resolveRemoteRoot('~', '/home/alice'), '/home/alice');
  });

  it('resolves absolute, relative and ~ paths', () => {
    assert.equal(resolveRemoteRoot('/var/www/', '/home/alice'), '/var/www');
    assert.equal(resolveRemoteRoot('sites/blog', '/home/alice'), '/home/alice/sites/blog');
    assert.equal(resolveRemoteRoot('~/sites', '/home/alice'), '/home/alice/sites');
    assert.equal(resolveRemoteRoot('/', '/home/alice'), '/');
  });
});

describe('isSafeEntryName', () => {
  it('rejects names that could escape the folder they are listed in', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      for (const name of ['', '.', '..', '../x', 'a/b', 'a\0b']) {
        assert.equal(isSafeEntryName(name, platform), false, `${JSON.stringify(name)} on ${platform}`);
      }
      for (const name of ['a', '.env', '...', 'a b', 'ünï.txt', '..hidden']) {
        assert.equal(isSafeEntryName(name, platform), true, `${JSON.stringify(name)} on ${platform}`);
      }
    }
    // A backslash separates folders only on a Windows client.
    assert.equal(isSafeEntryName('..\\x', 'win32'), false);
    assert.equal(isSafeEntryName('a\\b', 'win32'), false);
    assert.equal(isSafeEntryName('a\\b', 'linux'), true);
  });
});

describe('small helpers', () => {
  it('expands ~ in local paths', () => {
    assert.equal(expandHome('~'), os.homedir());
    assert.equal(expandHome('~/.ssh/id_ed25519'), path.join(os.homedir(), '.ssh/id_ed25519'));
    assert.equal(expandHome('/etc/key'), '/etc/key');
    assert.equal(expandHome('~other/key'), '~other/key');
  });

  it('describes endpoints without the default port', () => {
    assert.equal(describeEndpoint({ username: 'a', host: 'h', port: 22 }), 'a@h');
    assert.equal(describeEndpoint({ username: 'a', host: 'h', port: 2222 }), 'a@h:2222');
  });

  it('formats byte counts', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1023), '1023 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
    assert.equal(formatBytes(250 * 1024 * 1024), '250 MB');
  });
});

describe('mapLimit', () => {
  it('keeps order and never exceeds the limit', async () => {
    let active = 0;
    let peak = 0;
    const result = await mapLimit([5, 1, 4, 2, 3, 6], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await sleep(n);
      active--;
      return n * 2;
    });
    assert.deepEqual(result, [10, 2, 8, 4, 6, 12]);
    assert.equal(peak, 2);
  });

  it('stops starting work after a failure', async () => {
    const started: number[] = [];
    await assert.rejects(
      mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
        started.push(n);
        await sleep(2);
        if (n === 2) {
          throw new Error('boom');
        }
      }),
      /boom/,
    );
    await sleep(20);
    assert.ok(started.length <= 3, `started ${started.join(',')}`);
  });

  it('handles an empty list', async () => {
    assert.deepEqual(await mapLimit([], 4, async () => 1), []);
  });
});

describe('Limiter', () => {
  it('bounds concurrency and releases slots after failures', async () => {
    const limiter = new Limiter(3);
    let active = 0;
    let peak = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        limiter.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await sleep(3);
          active--;
          if (i % 4 === 0) {
            throw new Error('x');
          }
          return i;
        }),
      ),
    );
    assert.equal(peak, 3);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 3);
    assert.equal(await limiter.run(async () => 'still works'), 'still works');
  });
});

describe('PausableTimeout', () => {
  it('fires after the delay', async () => {
    let fired = 0;
    const timer = new PausableTimeout(20, () => fired++);
    timer.start();
    await sleep(60);
    assert.equal(fired, 1);
  });

  it('does not fire while paused and gets a full delay after resuming', async () => {
    let fired = 0;
    const timer = new PausableTimeout(30, () => fired++);
    timer.start();
    timer.pause();
    timer.pause();
    await sleep(70);
    timer.resume();
    await sleep(50);
    assert.equal(fired, 0, 'still paused by the outer pause');
    timer.resume();
    await sleep(10);
    assert.equal(fired, 0);
    await sleep(60);
    assert.equal(fired, 1);
  });

  it('never fires once stopped', async () => {
    let fired = 0;
    const timer = new PausableTimeout(10, () => fired++);
    timer.start();
    timer.stop();
    timer.resume();
    timer.start();
    await sleep(40);
    assert.equal(fired, 0);
  });
});

describe('parseConnections', () => {
  it('applies defaults and derives ids', () => {
    const { connections, problems } = parseConnections([
      { name: 'Prod Web', host: ' example.com ', username: 'deploy' },
      { name: 'Staging', host: '10.0.0.5', port: 2222, username: 'root', privateKeyPath: '~/.ssh/id_ed25519' },
      { name: 'Agent', host: 'h', username: 'u', authMethod: 'agent', remotePath: '/srv' },
    ]);
    assert.deepEqual(problems, []);
    assert.deepEqual(connections, [
      {
        id: 'prod-web',
        name: 'Prod Web',
        host: 'example.com',
        port: 22,
        username: 'deploy',
        authMethod: 'password',
        privateKeyPath: undefined,
        agent: undefined,
        remotePath: undefined,
      },
      {
        id: 'staging',
        name: 'Staging',
        host: '10.0.0.5',
        port: 2222,
        username: 'root',
        authMethod: 'privateKey',
        privateKeyPath: '~/.ssh/id_ed25519',
        agent: undefined,
        remotePath: undefined,
      },
      {
        id: 'agent',
        name: 'Agent',
        host: 'h',
        port: 22,
        username: 'u',
        authMethod: 'agent',
        privateKeyPath: undefined,
        agent: undefined,
        remotePath: '/srv',
      },
    ]);
  });

  it('skips invalid entries and reports why', () => {
    const { connections, problems } = parseConnections([
      'nope',
      { name: 'No host', username: 'u' },
      { name: 'Bad port', host: 'h', username: 'u', port: 70000 },
      { name: 'Bad auth', host: 'h', username: 'u', authMethod: 'telepathy' },
      { name: 'Good', host: 'h', username: 'u' },
      { name: 'good', host: 'other', username: 'u' },
    ]);
    assert.deepEqual(
      connections.map((c) => c.name),
      ['Good'],
    );
    assert.equal(problems.length, 5);
    assert.match(problems[4], /same name/);
  });

  it('tolerates a missing or malformed setting', () => {
    assert.deepEqual(parseConnections(undefined), { connections: [], problems: [] });
    assert.equal(parseConnections({}).problems.length, 1);
  });

  it('round-trips through serializeConnection without the id or defaults', () => {
    const [config] = parseConnections([
      { name: 'A', host: 'h', username: 'u', authMethod: 'privateKey', privateKeyPath: '~/k', remotePath: '/x' },
    ]).connections;
    const saved = serializeConnection(config);
    assert.deepEqual(saved, {
      name: 'A',
      host: 'h',
      username: 'u',
      authMethod: 'privateKey',
      privateKeyPath: '~/k',
      remotePath: '/x',
    });
    assert.deepEqual(parseConnections([saved]).connections, [config]);
  });
});

describe('parseHostInput', () => {
  it('parses the common shapes', () => {
    assert.deepEqual(parseHostInput('example.com'), { host: 'example.com' });
    assert.deepEqual(parseHostInput(' example.com:2222 '), { host: 'example.com', port: 2222 });
    assert.deepEqual(parseHostInput('deploy@example.com'), { host: 'example.com', username: 'deploy' });
    assert.deepEqual(parseHostInput('deploy@example.com:/var/www'), {
      host: 'example.com',
      username: 'deploy',
      remotePath: '/var/www',
    });
    assert.deepEqual(parseHostInput('sftp://deploy@example.com:2222/var/www%20site'), {
      host: 'example.com',
      port: 2222,
      username: 'deploy',
      remotePath: '/var/www site',
    });
    assert.deepEqual(parseHostInput('ssh://example.com/'), { host: 'example.com' });
  });

  it('handles IPv6 addresses', () => {
    assert.deepEqual(parseHostInput('::1'), { host: '::1' });
    assert.deepEqual(parseHostInput('[2001:db8::1]:2200'), { host: '2001:db8::1', port: 2200 });
    assert.deepEqual(parseHostInput('root@[::1]'), { host: '::1', username: 'root' });
  });

  it('never keeps a password that was embedded in a URL', () => {
    const parsed = parseHostInput('sftp://deploy:hunter2@example.com');
    assert.deepEqual(parsed, { host: 'example.com', username: 'deploy' });
    assert.ok(!JSON.stringify(parsed).includes('hunter2'));
  });

  it('rejects input without a usable host', () => {
    for (const bad of ['', '   ', 'user@', 'host:notaport', 'host:99999', 'two words', 'a/b']) {
      assert.equal(parseHostInput(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe('isSafeLocalName', () => {
  it('accepts everything a server may use on macOS and Linux, apart from path tricks', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      for (const name of ['a:b', 'what?.txt', 'CON', 'ends with dot.', 'a\\b', '<tag>']) {
        assert.equal(isSafeLocalName(name, platform), true, `${name} on ${platform}`);
      }
      assert.equal(isSafeLocalName('..', platform), false);
      assert.equal(isSafeLocalName('a/b', platform), false);
    }
  });

  it('rejects names Windows cannot hold or would read differently', () => {
    for (const name of ['a:b', 'what?.txt', 'CON', 'con.txt', 'LPT1', 'ends with dot.', 'ends with space ', '.. ', 'a\\b', '<tag>', 'tab\there', 'a|b', 'a*b', '"q"']) {
      assert.equal(isSafeLocalName(name, 'win32'), false, JSON.stringify(name));
    }
    for (const name of ['readme.md', '.env', 'console.log', 'com', 'a b', 'ünï.txt', '...x']) {
      assert.equal(isSafeLocalName(name, 'win32'), true, JSON.stringify(name));
    }
  });
});

describe('localNameKey', () => {
  it('treats names differing only in case as the same where the system does', () => {
    assert.equal(localNameKey('Makefile', 'darwin'), localNameKey('makefile', 'darwin'));
    assert.equal(localNameKey('Makefile', 'win32'), localNameKey('MAKEFILE', 'win32'));
    assert.notEqual(localNameKey('Makefile', 'linux'), localNameKey('makefile', 'linux'));
    // The same letter written as one character or as letter plus accent.
    assert.equal(localNameKey('caf\u00e9', 'darwin'), localNameKey('cafe\u0301', 'darwin'));
  });
});

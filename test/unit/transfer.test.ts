import { strict as assert } from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SftpConnection } from '../../src/core/sftpConnection';
import { download, upload } from '../../src/core/transfer';
import { SftpError } from '../../src/core/types';
import { ScriptedUi, makeTempDir, readTree, removeDir, testConfig } from '../support/helpers';
import { type TestServer, findSftpServerBinary, startTestServer } from '../support/testServer';

const skip = findSftpServerBinary() ? false : 'no OpenSSH sftp-server binary on this machine';

function pattern(length: number, seed: number): Buffer {
  const data = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    data[i] = (i * 7 + seed) % 256;
  }
  return data;
}

/** Builds a folder with nested folders, an empty folder, an empty file and a multi-megabyte file. */
async function makeSampleTree(base: string): Promise<void> {
  await fs.mkdir(path.join(base, 'project', 'src', 'deep', 'er'), { recursive: true });
  await fs.mkdir(path.join(base, 'project', 'empty-folder'));
  await fs.writeFile(path.join(base, 'project', 'README.md'), '# hello\n');
  await fs.writeFile(path.join(base, 'project', 'empty.txt'), '');
  await fs.writeFile(path.join(base, 'project', 'src', 'main.ts'), 'export {};\n');
  await fs.writeFile(path.join(base, 'project', 'src', 'deep', 'er', 'data.bin'), pattern(70_000, 3));
  await fs.writeFile(path.join(base, 'project', 'big.bin'), pattern(3 * 1024 * 1024 + 123, 11));
  await fs.writeFile(path.join(base, 'project', 'name with spaces & ünïcode.txt'), 'x');
}

describe('transfers', { skip }, () => {
  let root: string;
  let localBase: string;
  let server: TestServer;
  let connection: SftpConnection;
  let remoteDir: string;
  let localDir: string;
  let counter = 0;

  before(async () => {
    root = await makeTempDir('sftp-transfer-root');
    localBase = await makeTempDir('sftp-transfer-local');
    server = await startTestServer({ root, users: { alice: { password: 'secret' } } });
    const ui = new ScriptedUi();
    ui.passwords = ['secret'];
    connection = new SftpConnection(testConfig(server.port), ui);
    await connection.connect();
  });
  after(async () => {
    connection.disconnect();
    await server.close();
    await removeDir(root);
    await removeDir(localBase);
  });
  beforeEach(async () => {
    counter++;
    remoteDir = path.join(root, `remote-${counter}`);
    localDir = path.join(localBase, `local-${counter}`);
    await fs.mkdir(remoteDir);
    await fs.mkdir(localDir);
  });

  it('uploads a folder tree and reports progress that adds up', async () => {
    await makeSampleTree(localDir);
    await fs.writeFile(path.join(localDir, 'loose.txt'), 'loose');
    let planned: { files: number; bytes: number } | undefined;
    let progressed = 0;
    const started: string[] = [];

    const result = await upload(
      connection,
      [path.join(localDir, 'project'), path.join(localDir, 'loose.txt')],
      remoteDir,
      {
        onStart: (plan) => (planned = plan),
        onProgress: (delta) => (progressed += delta),
        onFile: (file) => started.push(file),
      },
    );

    assert.deepEqual(await readTree(remoteDir), await readTree(localDir));
    assert.equal(result.files, 7);
    assert.deepEqual(planned, { files: 7, bytes: result.bytes });
    assert.equal(progressed, result.bytes);
    assert.deepEqual(result.skipped, []);
    assert.ok(started.includes('project/src/deep/er/data.bin'));
    assert.ok(started.includes('loose.txt'));
  });

  it('merges into existing remote folders and replaces existing files', async () => {
    await fs.mkdir(path.join(localDir, 'site'));
    await fs.writeFile(path.join(localDir, 'site', 'index.html'), 'new');
    await fs.mkdir(path.join(remoteDir, 'site'));
    await fs.writeFile(path.join(remoteDir, 'site', 'index.html'), 'old and longer');
    await fs.writeFile(path.join(remoteDir, 'site', 'keep.txt'), 'keep');

    await upload(connection, [path.join(localDir, 'site')], remoteDir);

    assert.equal(await fs.readFile(path.join(remoteDir, 'site', 'index.html'), 'utf8'), 'new');
    assert.equal(await fs.readFile(path.join(remoteDir, 'site', 'keep.txt'), 'utf8'), 'keep');
  });

  it('follows local links to files but skips links to folders', async () => {
    await fs.mkdir(path.join(localDir, 'pkg', 'real'), { recursive: true });
    await fs.writeFile(path.join(localDir, 'pkg', 'real', 'a.txt'), 'a');
    await fs.symlink(path.join(localDir, 'pkg', 'real', 'a.txt'), path.join(localDir, 'pkg', 'file-link'));
    await fs.symlink(path.join(localDir, 'pkg'), path.join(localDir, 'pkg', 'loop'));
    await fs.symlink(path.join(localDir, 'missing'), path.join(localDir, 'pkg', 'broken'));

    const result = await upload(connection, [path.join(localDir, 'pkg')], remoteDir);

    assert.equal(await fs.readFile(path.join(remoteDir, 'pkg', 'file-link'), 'utf8'), 'a');
    assert.deepEqual((await fs.readdir(path.join(remoteDir, 'pkg'))).sort(), ['file-link', 'real']);
    assert.deepEqual(result.skipped.sort(), ['pkg/broken (broken link)', 'pkg/loop (link to a folder)']);
  });

  it('downloads a folder tree and reports progress that adds up', async () => {
    await makeSampleTree(remoteDir);
    let progressed = 0;

    const result = await download(connection, [path.join(remoteDir, 'project')], localDir, {
      onProgress: (delta) => (progressed += delta),
    });

    assert.deepEqual(await readTree(localDir), await readTree(remoteDir));
    assert.equal(result.files, 6);
    assert.equal(progressed, result.bytes);
  });

  it('downloads a single file and follows remote links to files only', async () => {
    await fs.mkdir(path.join(remoteDir, 'd', 'sub'), { recursive: true });
    await fs.writeFile(path.join(remoteDir, 'd', 'sub', 'f.txt'), 'content');
    await fs.symlink(path.join(remoteDir, 'd', 'sub', 'f.txt'), path.join(remoteDir, 'd', 'file-link'));
    await fs.symlink(path.join(remoteDir, 'd'), path.join(remoteDir, 'd', 'loop'));

    const single = await download(connection, [path.join(remoteDir, 'd', 'sub', 'f.txt')], localDir);
    assert.equal(single.files, 1);
    assert.equal(await fs.readFile(path.join(localDir, 'f.txt'), 'utf8'), 'content');

    const tree = await download(connection, [path.join(remoteDir, 'd')], localDir);
    assert.equal(await fs.readFile(path.join(localDir, 'd', 'file-link'), 'utf8'), 'content');
    assert.deepEqual(tree.skipped, ['d/loop (link to a folder)']);
    assert.deepEqual((await fs.readdir(path.join(localDir, 'd'))).sort(), ['file-link', 'sub']);
  });

  it('reports a missing remote path', async () => {
    await assert.rejects(download(connection, [path.join(remoteDir, 'nope')], localDir), (err: unknown) => {
      assert.ok(err instanceof SftpError);
      assert.equal(err.kind, 'notFound');
      return true;
    });
  });

  it('reports which file failed when the destination is not writable', async () => {
    await fs.writeFile(path.join(localDir, 'a.txt'), 'a');
    await fs.mkdir(path.join(remoteDir, 'readonly'));
    await fs.chmod(path.join(remoteDir, 'readonly'), 0o555);
    try {
      await assert.rejects(
        upload(connection, [path.join(localDir, 'a.txt')], path.join(remoteDir, 'readonly')),
        (err: unknown) => {
          assert.ok(err instanceof SftpError);
          assert.equal(err.kind, 'permissionDenied');
          assert.match(err.message, /a\.txt/);
          return true;
        },
      );
    } finally {
      await fs.chmod(path.join(remoteDir, 'readonly'), 0o755);
    }
  });

  it('stops promptly when cancelled and leaves the connection usable', async () => {
    await fs.writeFile(path.join(localDir, 'huge.bin'), Buffer.alloc(64 * 1024 * 1024, 7));
    const controller = new AbortController();
    let progressed = 0;

    await assert.rejects(
      upload(connection, [path.join(localDir, 'huge.bin')], remoteDir, {
        signal: controller.signal,
        onProgress: (delta) => {
          progressed += delta;
          controller.abort();
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof SftpError);
        assert.equal(err.kind, 'cancelled');
        return true;
      },
    );

    assert.ok(progressed < 64 * 1024 * 1024, 'the transfer did not run to completion');
    assert.equal(connection.state, 'connected');
    assert.ok((await connection.readdir(remoteDir)).length <= 1);
  });

  const cancelledError = (err: unknown): boolean => {
    assert.ok(err instanceof SftpError, String(err));
    assert.equal(err.kind, 'cancelled', err.message);
    return true;
  };

  it('leaves a remote file as it was when its replacement is cancelled', async () => {
    await fs.writeFile(path.join(localDir, 'site.bin'), Buffer.alloc(64 * 1024 * 1024, 7));
    await fs.writeFile(path.join(remoteDir, 'site.bin'), 'live version');
    const controller = new AbortController();

    await assert.rejects(
      upload(connection, [path.join(localDir, 'site.bin')], remoteDir, {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
      cancelledError,
    );

    assert.equal(await fs.readFile(path.join(remoteDir, 'site.bin'), 'utf8'), 'live version');
    assert.deepEqual(await fs.readdir(remoteDir), ['site.bin'], 'nothing half-sent is left next to it');
  });

  it('removes a half-sent new file when the upload is cancelled', async () => {
    await fs.writeFile(path.join(localDir, 'new.bin'), Buffer.alloc(64 * 1024 * 1024, 7));
    const controller = new AbortController();

    await assert.rejects(
      upload(connection, [path.join(localDir, 'new.bin')], remoteDir, {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
      cancelledError,
    );

    assert.deepEqual(await fs.readdir(remoteDir), []);
  });

  it('leaves a local file as it was when its replacement is cancelled', async () => {
    await fs.writeFile(path.join(remoteDir, 'huge.bin'), Buffer.alloc(64 * 1024 * 1024, 7));
    await fs.writeFile(path.join(localDir, 'huge.bin'), 'my copy');
    const controller = new AbortController();

    await assert.rejects(
      download(connection, [path.join(remoteDir, 'huge.bin')], localDir, {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
      cancelledError,
    );

    assert.equal(await fs.readFile(path.join(localDir, 'huge.bin'), 'utf8'), 'my copy');
    assert.deepEqual(await fs.readdir(localDir), ['huge.bin'], 'nothing half-received is left next to it');
  });

  it('leaves files that were not reached alone when another file fails', async () => {
    await fs.mkdir(path.join(localDir, 'site'));
    await fs.mkdir(path.join(remoteDir, 'site', 'locked'), { recursive: true });
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      await fs.writeFile(path.join(localDir, 'site', name), `new ${name}`);
      await fs.writeFile(path.join(remoteDir, 'site', name), `old ${name}`);
    }
    await fs.mkdir(path.join(localDir, 'site', 'locked'));
    await fs.writeFile(path.join(localDir, 'site', 'locked', 'x.txt'), 'x');
    await fs.chmod(path.join(remoteDir, 'site', 'locked'), 0o555);
    try {
      await assert.rejects(upload(connection, [path.join(localDir, 'site')], remoteDir), (err: unknown) => {
        assert.ok(err instanceof SftpError);
        assert.equal(err.kind, 'permissionDenied');
        return true;
      });
    } finally {
      await fs.chmod(path.join(remoteDir, 'site', 'locked'), 0o755);
    }

    const names = (await fs.readdir(path.join(remoteDir, 'site'))).sort();
    assert.deepEqual(names, ['a.txt', 'b.txt', 'c.txt', 'locked'], 'no temporary files are left');
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      const contents = await fs.readFile(path.join(remoteDir, 'site', name), 'utf8');
      assert.ok(contents === `old ${name}` || contents === `new ${name}`, `${name} is whole: ${contents}`);
    }
  });

  it('keeps the permissions of a file it replaces', async () => {
    await fs.writeFile(path.join(localDir, 'run.sh'), 'echo new\n');
    await fs.writeFile(path.join(remoteDir, 'run.sh'), 'echo old\n');
    await fs.chmod(path.join(remoteDir, 'run.sh'), 0o750);

    await upload(connection, [path.join(localDir, 'run.sh')], remoteDir);

    assert.equal(await fs.readFile(path.join(remoteDir, 'run.sh'), 'utf8'), 'echo new\n');
    assert.equal((await fs.stat(path.join(remoteDir, 'run.sh'))).mode & 0o777, 0o750);
    assert.deepEqual(await fs.readdir(remoteDir), ['run.sh']);

    await fs.writeFile(path.join(remoteDir, 'run.sh'), 'echo newer\n');
    await fs.chmod(path.join(localDir, 'run.sh'), 0o700);
    await download(connection, [path.join(remoteDir, 'run.sh')], localDir);

    assert.equal(await fs.readFile(path.join(localDir, 'run.sh'), 'utf8'), 'echo newer\n');
    assert.equal((await fs.stat(path.join(localDir, 'run.sh'))).mode & 0o777, 0o700);
    assert.deepEqual(await fs.readdir(localDir), ['run.sh']);
  });

  it('writes through a remote link rather than replacing the link', async () => {
    await fs.writeFile(path.join(remoteDir, 'real.txt'), 'old');
    await fs.symlink('real.txt', path.join(remoteDir, 'link.txt'));
    await fs.writeFile(path.join(localDir, 'link.txt'), 'new');

    await upload(connection, [path.join(localDir, 'link.txt')], remoteDir);

    assert.ok((await fs.lstat(path.join(remoteDir, 'link.txt'))).isSymbolicLink());
    assert.equal(await fs.readFile(path.join(remoteDir, 'real.txt'), 'utf8'), 'new');
  });

  it('still replaces a file in a folder that takes no new files', async () => {
    await fs.writeFile(path.join(localDir, 'page.html'), 'new');
    await fs.mkdir(path.join(remoteDir, 'fixed'));
    await fs.writeFile(path.join(remoteDir, 'fixed', 'page.html'), 'old');
    await fs.chmod(path.join(remoteDir, 'fixed'), 0o555);
    try {
      await upload(connection, [path.join(localDir, 'page.html')], path.join(remoteDir, 'fixed'));
    } finally {
      await fs.chmod(path.join(remoteDir, 'fixed'), 0o755);
    }

    assert.equal(await fs.readFile(path.join(remoteDir, 'fixed', 'page.html'), 'utf8'), 'new');
    assert.deepEqual(await fs.readdir(path.join(remoteDir, 'fixed')), ['page.html']);
  });

  it('refuses to send two items to the same name', async () => {
    for (const folder of ['a', 'b']) {
      await fs.mkdir(path.join(remoteDir, folder));
      await fs.writeFile(path.join(remoteDir, folder, 'config.json'), folder);
      await fs.mkdir(path.join(localDir, folder));
      await fs.writeFile(path.join(localDir, folder, 'config.json'), folder);
    }
    const clash = (err: unknown): boolean => {
      assert.ok(err instanceof SftpError);
      assert.equal(err.kind, 'exists');
      assert.match(err.message, /config\.json/);
      return true;
    };
    const target = path.join(localDir, 'target');
    await fs.mkdir(target);

    await assert.rejects(
      download(connection, [path.join(remoteDir, 'a', 'config.json'), path.join(remoteDir, 'b', 'config.json')], target),
      clash,
    );
    assert.deepEqual(await fs.readdir(target), []);

    await assert.rejects(
      upload(connection, [path.join(localDir, 'a', 'config.json'), path.join(localDir, 'b', 'config.json')], remoteDir),
      clash,
    );
    assert.deepEqual((await fs.readdir(remoteDir)).sort(), ['a', 'b']);
  });

  it('does nothing when cancelled before it starts', async () => {
    await fs.writeFile(path.join(localDir, 'a.txt'), 'a');
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      upload(connection, [path.join(localDir, 'a.txt')], remoteDir, { signal: controller.signal }),
      (err: unknown) => err instanceof SftpError && err.kind === 'cancelled',
    );
    assert.deepEqual(await fs.readdir(remoteDir), []);
  });
});

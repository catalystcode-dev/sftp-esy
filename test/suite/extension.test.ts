import { strict as assert } from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ConnectionStore } from '../../src/connectionStore';
import type { ConnectionNode, EntryNode, ExplorerNode, MessageNode } from '../../src/explorer';
import type { ExtensionApi } from '../../src/extension';
import { toSftpUri } from '../../src/sftpFileSystemProvider';
import { makeTempDir, readTree, removeDir } from '../support/helpers';
import { type TestServer, findSftpServerBinary, generateKeyPair, startTestServer } from '../support/testServer';

/**
 * Runs inside a real VS Code window with the bundled extension loaded, against
 * a local SSH server. Prompts are answered by replacing the `vscode.window`
 * functions the extension calls.
 */

const packageJson = require('../../../package.json') as {
  publisher: string;
  name: string;
  contributes: { commands: Array<{ command: string }> };
};

type WindowFunction = 'showInputBox' | 'showQuickPick' | 'showWarningMessage' | 'showOpenDialog' | 'showErrorMessage';

describe('SFTP Esy in VS Code', function () {
  let api: ExtensionApi;
  let root: string;
  let scratch: string;
  let server: TestServer;
  let keyPath: string;
  let caseDir: string;
  let counter = 0;
  const restores: Array<() => void> = [];
  const extraServers: TestServer[] = [];

  /** Replaces a `vscode.window` function until the end of the current test. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stub = (name: WindowFunction, replacement: (...args: any[]) => unknown): void => {
    const target = vscode.window as unknown as Record<string, unknown>;
    const original = target[name];
    target[name] = replacement;
    restores.push(() => {
      target[name] = original;
    });
  };
  /** Answers input boxes from a queue, recording each prompt. */
  const answerInputs = (answers: Array<string | undefined>): vscode.InputBoxOptions[] => {
    const seen: vscode.InputBoxOptions[] = [];
    stub('showInputBox', async (options: vscode.InputBoxOptions) => {
      seen.push(options);
      if (answers.length === 0) {
        throw new Error(`Unexpected input box: ${options.prompt}`);
      }
      return answers.shift();
    });
    return seen;
  };
  /** Confirms modal warnings with the given button, recording each message. */
  const answerWarnings = (button: string | undefined): string[] => {
    const seen: string[] = [];
    stub('showWarningMessage', async (message: string, options?: vscode.MessageOptions) => {
      seen.push([message, options?.detail].filter(Boolean).join('\n'));
      return button;
    });
    return seen;
  };

  const setConnections = async (connections: Array<Record<string, unknown>>): Promise<void> => {
    await vscode.workspace
      .getConfiguration('sftpEsy')
      .update('connections', connections, vscode.ConfigurationTarget.Global);
  };
  const keyConnection = (): Record<string, unknown> => ({
    name: 'Test Server',
    host: '127.0.0.1',
    port: server.port,
    username: 'alice',
    authMethod: 'privateKey',
    privateKeyPath: keyPath,
  });
  const uriOf = (...parts: string[]): vscode.Uri => toSftpUri('test-server', path.posix.join(caseDir, ...parts));
  const local = (...parts: string[]): string => path.join(caseDir, ...parts);

  const connectionNode = async (id = 'test-server'): Promise<ConnectionNode> => {
    const roots = await api.explorer.getChildren();
    const node = roots.find((n): n is ConnectionNode => n.type === 'connection' && n.config.id === id);
    assert.ok(node, `connection ${id} is listed`);
    return node;
  };
  /** Finds the tree node for a path below the connection's folder by walking the tree. */
  const entryNode = async (...parts: string[]): Promise<EntryNode> => {
    let parent: ExplorerNode = await connectionNode();
    const relative = path.relative(root, local(...parts)).split(path.sep);
    for (const name of relative) {
      const children: ExplorerNode[] = await api.explorer.getChildren(parent);
      const next: ExplorerNode | undefined = children.find((n) => n.type === 'entry' && n.entry.name === name);
      assert.ok(next, `${name} is listed under ${parent.type === 'entry' ? parent.path : 'the connection'}`);
      parent = next;
    }
    assert.equal(parent.type, 'entry');
    return parent as EntryNode;
  };
  const labels = (nodes: ExplorerNode[]): string[] =>
    nodes.map((n) => (n.type === 'entry' ? n.entry.name : n.type === 'message' ? `(${n.text})` : n.config.name));

  before(async function () {
    if (!findSftpServerBinary()) {
      this.skip();
    }
    const extension = vscode.extensions.getExtension<ExtensionApi>(`${packageJson.publisher}.${packageJson.name}`);
    assert.ok(extension, 'the extension is installed in the test window');
    api = await extension.activate();

    root = await makeTempDir('sftp-vscode-root');
    scratch = await makeTempDir('sftp-vscode-local');
    const pair = generateKeyPair();
    keyPath = path.join(scratch, 'id_test');
    await fs.writeFile(keyPath, pair.privateKey, { mode: 0o600 });
    server = await startTestServer({
      root,
      users: { alice: { password: 'secret', publicKeys: [pair.publicKey] }, bob: { password: 'hunter2' } },
    });

    const config = vscode.workspace.getConfiguration('sftpEsy');
    await config.update('hostKeyChecking', 'accept-new', vscode.ConfigurationTarget.Global);
    await config.update('showHiddenFiles', undefined, vscode.ConfigurationTarget.Global);
    await setConnections([keyConnection()]);
  });

  after(async () => {
    if (!api) {
      return;
    }
    for (const connection of api.store.list()) {
      api.manager.disconnect(connection.id);
    }
    const config = vscode.workspace.getConfiguration('sftpEsy');
    await config.update('connections', undefined, vscode.ConfigurationTarget.Global);
    await config.update('hostKeyChecking', undefined, vscode.ConfigurationTarget.Global);
    await config.update('showHiddenFiles', undefined, vscode.ConfigurationTarget.Global);
    await server?.close();
    await removeDir(root);
    await removeDir(scratch);
  });

  beforeEach(async () => {
    caseDir = path.join(root, `case-${++counter}`);
    await fs.mkdir(caseDir);
  });

  afterEach(async () => {
    // Undo in reverse so the first replacement restores the real function last.
    for (const restore of restores.splice(0).reverse()) {
      restore();
    }
    for (const extra of extraServers.splice(0)) {
      await extra.close();
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('registers every command it contributes', async () => {
    const registered = new Set(await vscode.commands.getCommands(true));
    const missing = packageJson.contributes.commands.map((c) => c.command).filter((id) => !registered.has(id));
    assert.deepEqual(missing, []);
  });

  it('reads saved connections from the settings', () => {
    assert.deepEqual(
      api.store.list().map((c) => ({ id: c.id, name: c.name, port: c.port, authMethod: c.authMethod })),
      [{ id: 'test-server', name: 'Test Server', port: server.port, authMethod: 'privateKey' }],
    );
  });

  it('serves remote files through the sftp:// file system', async () => {
    await fs.writeFile(local('a.txt'), 'alpha');
    await fs.mkdir(local('sub'));
    await fs.symlink(local('a.txt'), local('link'));

    const listing = await vscode.workspace.fs.readDirectory(uriOf());
    assert.deepEqual(
      listing.sort(([a], [b]) => a.localeCompare(b)),
      [
        ['a.txt', vscode.FileType.File],
        ['link', vscode.FileType.File | vscode.FileType.SymbolicLink],
        ['sub', vscode.FileType.Directory],
      ],
    );
    assert.equal(api.manager.state('test-server'), 'connected', 'the first request connected on demand');

    const stat = await vscode.workspace.fs.stat(uriOf('a.txt'));
    assert.equal(stat.type, vscode.FileType.File);
    assert.equal(stat.size, 5);
    assert.ok(Math.abs(stat.mtime - Date.now()) < 60_000);

    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(uriOf('a.txt'))).toString(), 'alpha');

    await vscode.workspace.fs.writeFile(uriOf('sub', 'b.txt'), Buffer.from('beta'));
    assert.equal(await fs.readFile(local('sub', 'b.txt'), 'utf8'), 'beta');

    await vscode.workspace.fs.createDirectory(uriOf('made', 'deeper'));
    assert.ok((await fs.stat(local('made', 'deeper'))).isDirectory());

    await vscode.workspace.fs.rename(uriOf('sub', 'b.txt'), uriOf('made', 'c.txt'));
    assert.equal(await fs.readFile(local('made', 'c.txt'), 'utf8'), 'beta');

    await vscode.workspace.fs.copy(uriOf('made'), uriOf('copied'));
    assert.equal(await fs.readFile(local('copied', 'c.txt'), 'utf8'), 'beta');

    await vscode.workspace.fs.delete(uriOf('made'), { recursive: true });
    assert.deepEqual((await fs.readdir(caseDir)).sort(), ['a.txt', 'copied', 'link', 'sub']);
  });

  it('reports the standard error codes VS Code relies on', async () => {
    await fs.writeFile(local('exists.txt'), 'x');
    await fs.writeFile(local('other.txt'), 'y');
    const codeOf = async (work: Thenable<unknown>): Promise<string> => {
      try {
        await work;
        return 'no error';
      } catch (err) {
        return err instanceof vscode.FileSystemError ? err.code : `not a FileSystemError: ${String(err)}`;
      }
    };
    assert.equal(await codeOf(vscode.workspace.fs.stat(uriOf('missing.txt'))), 'FileNotFound');
    assert.equal(await codeOf(vscode.workspace.fs.readFile(uriOf('missing.txt'))), 'FileNotFound');
    assert.equal(
      await codeOf(vscode.workspace.fs.rename(uriOf('other.txt'), uriOf('exists.txt'), { overwrite: false })),
      'FileExists',
    );
    assert.equal(await fs.readFile(local('exists.txt'), 'utf8'), 'x', 'the existing file is untouched');
    assert.equal(await codeOf(vscode.workspace.fs.stat(toSftpUri('no-such-connection', '/'))), 'FileNotFound');
  });

  it('opens, edits and saves a remote file in an editor', async () => {
    await fs.writeFile(local('notes.txt'), 'world\n');
    const uri = uriOf('notes.txt');

    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document);
    assert.equal(document.getText(), 'world\n');

    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(0, 0), 'hello ');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(document.isDirty);
    assert.ok(await document.save(), 'the document saved');

    assert.equal(await fs.readFile(local('notes.txt'), 'utf8'), 'hello world\n');
    assert.equal(document.isDirty, false);
  });

  it('does not overwrite a file that changed on the server while it was open', async () => {
    await fs.writeFile(local('shared.txt'), 'original\n');
    const uri = uriOf('shared.txt');
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document);

    // Someone else edits the file on the server; its timestamp moves forward.
    await fs.writeFile(local('shared.txt'), 'edited by someone else, and longer\n');
    const later = new Date(Date.now() + 10_000);
    await fs.utimes(local('shared.txt'), later, later);

    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(0, 0), 'mine ');
    assert.ok(await vscode.workspace.applyEdit(edit));
    const saved = await document.save();

    assert.equal(saved, false, 'VS Code refuses the save and offers to compare');
    assert.equal(await fs.readFile(local('shared.txt'), 'utf8'), 'edited by someone else, and longer\n');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  it('shows connections and remote folders in the tree, folders first', async () => {
    await fs.writeFile(local('zeta.txt'), '');
    await fs.writeFile(local('Alpha.txt'), '');
    await fs.writeFile(local('file10.txt'), '');
    await fs.writeFile(local('file2.txt'), '');
    await fs.writeFile(local('.env'), '');
    await fs.mkdir(local('src'));
    await fs.writeFile(local('src', 'main.ts'), 'x');
    await fs.symlink(local('nowhere'), local('broken'));

    const connection = await connectionNode();
    const connectionItem = api.explorer.getTreeItem(connection);
    assert.equal(connectionItem.label, 'Test Server');
    assert.equal(connectionItem.description, `alice@127.0.0.1:${server.port}`);
    assert.equal(connectionItem.contextValue, 'connection:connected');

    const folder = await entryNode();
    assert.deepEqual(labels(await api.explorer.getChildren(folder)), [
      'src',
      '.env',
      'Alpha.txt',
      'broken',
      'file2.txt',
      'file10.txt',
      'zeta.txt',
    ]);

    const src = await entryNode('src');
    const srcItem = api.explorer.getTreeItem(src);
    assert.equal(srcItem.contextValue, 'directory');
    assert.equal(srcItem.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.deepEqual(labels(await api.explorer.getChildren(src)), ['main.ts']);

    const file = await entryNode('src', 'main.ts');
    const fileItem = api.explorer.getTreeItem(file);
    assert.equal(fileItem.contextValue, 'file');
    assert.equal(fileItem.resourceUri?.toString(), uriOf('src', 'main.ts').toString());
    assert.equal(fileItem.command?.command, 'vscode.open');
    assert.equal((api.explorer.getParent(file) as EntryNode).path, src.path);

    const broken = api.explorer.getTreeItem(await entryNode('broken'));
    assert.equal(broken.contextValue, 'other');
    assert.equal(broken.description, 'broken link');
    assert.equal(broken.command, undefined);
  });

  it('hides dot files when the setting is off', async () => {
    await fs.writeFile(local('.hidden'), '');
    await fs.writeFile(local('shown.txt'), '');
    const config = vscode.workspace.getConfiguration('sftpEsy');
    await config.update('showHiddenFiles', false, vscode.ConfigurationTarget.Global);
    try {
      assert.deepEqual(labels(await api.explorer.getChildren(await entryNode())), ['shown.txt']);
    } finally {
      await config.update('showHiddenFiles', undefined, vscode.ConfigurationTarget.Global);
    }
    assert.deepEqual(labels(await api.explorer.getChildren(await entryNode())), ['.hidden', 'shown.txt']);
  });

  it('uploads local files dropped on a remote folder', async () => {
    const source = path.join(scratch, `drop-${counter}`);
    await fs.mkdir(path.join(source, 'folder', 'inner'), { recursive: true });
    await fs.writeFile(path.join(source, 'folder', 'inner', 'deep.txt'), 'deep');
    await fs.writeFile(path.join(source, 'one.txt'), 'one');

    const transfer = new vscode.DataTransfer();
    const dropped = [vscode.Uri.file(path.join(source, 'folder')), vscode.Uri.file(path.join(source, 'one.txt'))];
    transfer.set('text/uri-list', new vscode.DataTransferItem(dropped.map((uri) => uri.toString()).join('\r\n')));

    await api.explorer.handleDrop(await entryNode(), transfer);

    assert.deepEqual(await readTree(caseDir), await readTree(source));
  });

  it('asks before replacing files on upload and leaves them alone when declined', async () => {
    const source = path.join(scratch, `clash-${counter}`);
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'same.txt'), 'new');
    await fs.writeFile(local('same.txt'), 'old');

    const declined = answerWarnings(undefined);
    await api.commands.upload({ connectionId: 'test-server', path: caseDir }, [path.join(source, 'same.txt')]);
    assert.match(declined[0], /"same\.txt" already exists/);
    assert.equal(await fs.readFile(local('same.txt'), 'utf8'), 'old');

    answerWarnings('Replace');
    await api.commands.upload({ connectionId: 'test-server', path: caseDir }, [path.join(source, 'same.txt')]);
    assert.equal(await fs.readFile(local('same.txt'), 'utf8'), 'new');
  });

  it('downloads a remote folder to a chosen local folder', async () => {
    await fs.mkdir(local('site', 'css'), { recursive: true });
    await fs.writeFile(local('site', 'index.html'), '<h1>hi</h1>');
    await fs.writeFile(local('site', 'css', 'main.css'), 'body{}');
    const destination = path.join(scratch, `download-${counter}`);
    await fs.mkdir(destination);
    stub('showOpenDialog', async () => [vscode.Uri.file(destination)]);

    await api.commands.download(await entryNode('site'));

    assert.deepEqual(await readTree(path.join(destination, 'site')), await readTree(local('site')));
  });

  it('creates files and folders from the tree', async () => {
    const folder = await entryNode();

    answerInputs(['fresh.txt']);
    await api.commands.newFile(folder);
    assert.equal(await fs.readFile(local('fresh.txt'), 'utf8'), '');
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), uriOf('fresh.txt').toString());

    answerInputs(['assets']);
    await api.commands.newFolder(folder);
    assert.ok((await fs.stat(local('assets'))).isDirectory());

    const errors: string[] = [];
    stub('showErrorMessage', async (message: string) => void errors.push(message));
    answerInputs(['fresh.txt']);
    await api.commands.newFile(folder);
    assert.match(errors[0], /"fresh\.txt" already exists/);

    const prompts = answerInputs([undefined]);
    await api.commands.newFile(folder);
    const validate = prompts[0].validateInput;
    assert.ok(validate);
    assert.ok(await validate('a/b'), 'a path separator is rejected');
    assert.ok(await validate('..'), 'a parent reference is rejected');
    assert.equal(await validate('ok.txt'), undefined);
  });

  it('renames a file and keeps its open editor attached', async () => {
    await fs.writeFile(local('old-name.txt'), 'content');
    await vscode.window.showTextDocument(uriOf('old-name.txt'));

    answerInputs(['new-name.txt']);
    await api.commands.rename(await entryNode('old-name.txt'));

    assert.deepEqual(await fs.readdir(caseDir), ['new-name.txt']);
    const open = vscode.workspace.textDocuments.map((d) => d.uri.toString());
    assert.ok(open.includes(uriOf('new-name.txt').toString()), `editor follows the rename (open: ${open.join(', ')})`);
  });

  it('refuses to rename onto an existing name', async () => {
    await fs.writeFile(local('a.txt'), 'A');
    await fs.writeFile(local('b.txt'), 'B');
    const errors: string[] = [];
    stub('showErrorMessage', async (message: string) => void errors.push(message));

    answerInputs(['b.txt']);
    await api.commands.rename(await entryNode('a.txt'));

    assert.match(errors[0], /"b\.txt" already exists/);
    assert.equal(await fs.readFile(local('a.txt'), 'utf8'), 'A');
    assert.equal(await fs.readFile(local('b.txt'), 'utf8'), 'B');
  });

  it('deletes only after confirmation', async () => {
    await fs.mkdir(local('doomed', 'inner'), { recursive: true });
    await fs.writeFile(local('doomed', 'inner', 'f.txt'), 'x');
    await fs.writeFile(local('also.txt'), 'x');
    await fs.writeFile(local('keep.txt'), 'x');
    const doomed = await entryNode('doomed');
    const also = await entryNode('also.txt');

    const declined = answerWarnings(undefined);
    await api.commands.delete(doomed, [doomed, also]);
    assert.match(declined[0], /Delete these 2 items from the server\?/);
    assert.match(declined[0], /everything inside them/);
    assert.equal((await fs.readdir(caseDir)).length, 3, 'nothing is deleted when the dialog is dismissed');

    answerWarnings('Delete');
    await api.commands.delete(doomed, [doomed, also]);
    assert.deepEqual(await fs.readdir(caseDir), ['keep.txt']);
  });

  it('moves entries dragged onto another folder', async () => {
    await fs.mkdir(local('target'));
    await fs.writeFile(local('moving.txt'), 'm');
    const source = await entryNode('moving.txt');
    const target = await entryNode('target');

    const transfer = new vscode.DataTransfer();
    api.explorer.handleDrag([source], transfer);
    answerWarnings('Move');
    await api.explorer.handleDrop(target, transfer);

    assert.equal(await fs.readFile(local('target', 'moving.txt'), 'utf8'), 'm');
    assert.deepEqual(await fs.readdir(caseDir), ['target']);
  });

  it('stays disconnected after Disconnect until the user connects again', async () => {
    await fs.writeFile(local('f.txt'), 'x');
    await vscode.workspace.fs.stat(uriOf('f.txt'));
    const connection = await connectionNode();
    const before = server.connectionCount;

    await vscode.commands.executeCommand('sftpEsy.disconnect', connection);
    assert.equal(api.manager.state('test-server'), 'disconnected');
    assert.equal(api.explorer.getTreeItem(connection).contextValue, 'connection:disconnected');

    // Background requests must not silently reconnect.
    await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uriOf('f.txt'))), (err: unknown) => {
      assert.ok(err instanceof vscode.FileSystemError);
      assert.equal(err.code, 'Unavailable');
      return true;
    });
    const children = await api.explorer.getChildren(connection);
    assert.equal(children.length, 1);
    const message = children[0] as MessageNode;
    assert.equal(message.type, 'message');
    assert.equal(message.connect, true);
    assert.equal(api.explorer.getTreeItem(message).command?.command, 'sftpEsy.connect');
    assert.equal(server.connectionCount, before);

    await vscode.commands.executeCommand('sftpEsy.connect', message);
    assert.equal(api.manager.state('test-server'), 'connected');
    assert.equal((await vscode.workspace.fs.stat(uriOf('f.txt'))).size, 1);
  });

  it('reconnects on its own after the connection drops', async () => {
    await fs.writeFile(local('f.txt'), 'still here');
    await vscode.workspace.fs.stat(uriOf('f.txt'));
    const before = server.connectionCount;

    server.dropClients();
    // The drop is noticed either as a disconnected state or, when the visible
    // tree has already asked for its folders again, as a new connection.
    await waitFor(() => api.manager.state('test-server') === 'disconnected' || server.connectionCount > before);

    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(uriOf('f.txt'))).toString(), 'still here');
    assert.equal(api.manager.state('test-server'), 'connected');
    assert.equal(server.connectionCount, before + 1, 'exactly one new connection was made');
  });

  it('walks through adding a password connection and remembers the password', async () => {
    const prompts = answerInputs([
      `sftp://bob@127.0.0.1:${server.port}${caseDir}`, // host: a pasted URL fills in the rest
      String(server.port),
      'bob',
      caseDir,
      'Wizard Made',
      'hunter2', // the password prompt on first connect
    ]);
    stub('showQuickPick', async (items: vscode.QuickPickItem[]) => items.find((item) => item.label === 'Password'));
    await fs.writeFile(local('inside.txt'), 'x');

    await vscode.commands.executeCommand('sftpEsy.addConnection');

    assert.equal(prompts[1].value, String(server.port), 'the port from the URL is pre-filled');
    assert.equal(prompts[2].value, 'bob', 'the user from the URL is pre-filled');
    assert.equal(prompts[3].value, caseDir, 'the path from the URL is pre-filled');
    assert.equal(prompts[5].password, true);
    const saved = api.store.get('wizard-made');
    assert.deepEqual(saved && { ...saved }, {
      id: 'wizard-made',
      name: 'Wizard Made',
      host: '127.0.0.1',
      port: server.port,
      username: 'bob',
      authMethod: 'password',
      privateKeyPath: undefined,
      agent: undefined,
      remotePath: caseDir,
    });
    assert.equal(api.manager.state('wizard-made'), 'connected');
    assert.deepEqual(labels(await api.explorer.getChildren(await connectionNode('wizard-made'))), ['inside.txt']);

    // The settings hold no secret; the keychain does.
    const raw = JSON.stringify(vscode.workspace.getConfiguration('sftpEsy').get('connections'));
    assert.ok(!raw.includes('hunter2'));
    assert.equal(await api.store.getSecret(ConnectionStore.passwordKey(saved!)), 'hunter2');

    // Reconnecting needs no prompt.
    answerInputs([]);
    api.manager.disconnect('wizard-made');
    await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('wizard-made'));
    assert.equal(api.manager.state('wizard-made'), 'connected');

    // Removing the connection removes its password as well.
    answerWarnings('Remove');
    await vscode.commands.executeCommand('sftpEsy.removeConnection', await connectionNode('wizard-made'));
    assert.equal(api.store.get('wizard-made'), undefined);
    assert.equal(await api.store.getSecret(ConnectionStore.passwordKey(saved!)), undefined);
    assert.deepEqual(
      api.store.list().map((c) => c.id),
      ['test-server'],
    );
  });

  it('replaces a saved password that the server no longer accepts', async () => {
    const bob = { name: 'Bob', host: '127.0.0.1', port: server.port, username: 'bob', authMethod: 'password' };
    await setConnections([keyConnection(), bob]);
    const key = ConnectionStore.passwordKey({ username: 'bob', host: '127.0.0.1', port: server.port });
    await api.store.storeSecret(key, 'outdated');
    try {
      const prompts = answerInputs(['hunter2']);
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('bob'));

      assert.equal(api.manager.state('bob'), 'connected');
      assert.equal(prompts.length, 1);
      assert.match(String(prompts[0].prompt), /not accepted/);
      assert.equal(await api.store.getSecret(key), 'hunter2');
    } finally {
      api.manager.disconnect('bob');
      await setConnections([keyConnection()]);
      await api.store.deleteSecret(key);
    }
  });

  it('asks before trusting a new server and warns when its key changes', async () => {
    const config = vscode.workspace.getConfiguration('sftpEsy');
    await config.update('hostKeyChecking', 'ask', vscode.ConfigurationTarget.Global);
    const users = { carol: { password: 'pw' } };
    const first = await startTestServer({ root, users });
    extraServers.push(first);
    const carol = { name: 'Carol', host: '127.0.0.1', port: first.port, username: 'carol', authMethod: 'password' };
    await setConnections([keyConnection(), carol]);
    const errors: string[] = [];
    stub('showErrorMessage', async (message: string) => void errors.push(message));
    try {
      // Unknown server, user declines: no password is asked for, nothing is sent.
      let warnings = answerWarnings(undefined);
      answerInputs([]);
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('carol'));
      assert.equal(api.manager.state('carol'), 'disconnected');
      assert.match(warnings[0], /Do you trust the server "127\.0\.0\.1:\d+"\?/);
      assert.ok(warnings[0].includes(first.hostFingerprint), 'the fingerprint is shown');
      assert.match(errors[0], /was not trusted/);
      assert.deepEqual(first.attempts, []);

      // User accepts: connects, and the key is remembered.
      warnings = answerWarnings('Trust and Connect');
      answerInputs(['pw']);
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('carol'));
      assert.equal(api.manager.state('carol'), 'connected');
      api.manager.disconnect('carol');

      warnings = answerWarnings(undefined);
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('carol'));
      assert.equal(api.manager.state('carol'), 'connected');
      assert.deepEqual(warnings, [], 'a known server connects without asking');
      api.manager.disconnect('carol');

      // A different server appears on the same address: it has a different key.
      await first.close();
      const second = await startTestServer({ root, users, port: first.port });
      extraServers.push(second);
      assert.notEqual(second.hostFingerprint, first.hostFingerprint);

      warnings = answerWarnings(undefined);
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('carol'));
      assert.equal(api.manager.state('carol'), 'disconnected');
      assert.match(warnings[0], /The identity of "127\.0\.0\.1:\d+" has changed/);
      assert.ok(warnings[0].includes(first.hostFingerprint) && warnings[0].includes(second.hostFingerprint));
      assert.deepEqual(second.attempts, [], 'the saved password is not offered to the changed server');

      // The same goes for a server showing another kind of key, even when new
      // servers are trusted automatically: this one is not new.
      await second.close();
      const third = await startTestServer({ root, users, port: first.port, hostKeyType: 'ecdsa' });
      extraServers.push(third);
      await config.update('hostKeyChecking', 'accept-new', vscode.ConfigurationTarget.Global);

      warnings = answerWarnings(undefined);
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('carol'));
      assert.equal(api.manager.state('carol'), 'disconnected');
      assert.match(warnings[0], /The identity of "127\.0\.0\.1:\d+" has changed/);
      assert.ok(warnings[0].includes('ecdsa-sha2-nistp256') && warnings[0].includes(third.hostFingerprint));
      assert.deepEqual(third.attempts, [], 'nothing is sent to it');

      // Accepting it replaces what was trusted before.
      warnings = answerWarnings('Trust New Key');
      await vscode.commands.executeCommand('sftpEsy.connect', await connectionNode('carol'));
      assert.equal(api.manager.state('carol'), 'connected');
      assert.deepEqual(api.store.knownHostKeys('127.0.0.1', first.port), { 'ecdsa-sha2-nistp256': third.hostFingerprint });
    } finally {
      api.manager.disconnect('carol');
      await config.update('hostKeyChecking', 'accept-new', vscode.ConfigurationTarget.Global);
      await setConnections([keyConnection()]);
    }
  });

  it('drops a connection when its settings are edited', async () => {
    await vscode.workspace.fs.stat(uriOf());
    assert.equal(api.manager.state('test-server'), 'connected');
    const before = server.connectionCount;

    await setConnections([{ ...keyConnection(), remotePath: caseDir }]);
    await waitFor(() => api.manager.state('test-server') === 'disconnected');

    await fs.writeFile(local('rooted.txt'), 'x');
    assert.deepEqual(labels(await api.explorer.getChildren(await connectionNode())), ['rooted.txt']);
    assert.equal(server.connectionCount, before + 1);

    await setConnections([keyConnection()]);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for a condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

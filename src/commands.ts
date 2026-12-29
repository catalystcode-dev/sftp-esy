import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import type { ConnectionManager } from './connectionManager';
import { ConnectionStore } from './connectionStore';
import { type TransferOptions, type TransferResult, download, upload } from './core/transfer';
import { type ConnectionConfig, errorMessage, isSftpError } from './core/types';
import { formatBytes, isSafeEntryName, joinRemote, remoteBasename, remoteDirname } from './core/util';
import {
  type ConnectionNode,
  type DropHandler,
  EXPLORER_VIEW_ID,
  type EntryNode,
  type ExplorerNode,
  type RemoteFolder,
  type SftpExplorer,
} from './explorer';
import { type SftpFileSystemProvider, toSftpUri } from './sftpFileSystemProvider';
import { promptForConnection } from './ui/connectionWizard';

export interface CommandDependencies {
  store: ConnectionStore;
  manager: ConnectionManager;
  provider: SftpFileSystemProvider;
  explorer: SftpExplorer;
  treeView: vscode.TreeView<ExplorerNode>;
  log: vscode.LogOutputChannel;
}

/** Implements every command the extension contributes. */
export class Commands implements DropHandler {
  constructor(private readonly deps: CommandDependencies) {}

  register(): vscode.Disposable[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- VS Code passes whatever the caller supplied
    const commands: Record<string, (...args: any[]) => unknown> = {
      'sftpEsy.addConnection': () => this.addConnection(),
      'sftpEsy.editConnection': (node?: ExplorerNode) => this.editConnection(node),
      'sftpEsy.removeConnection': (node?: ExplorerNode) => this.removeConnection(node),
      'sftpEsy.connect': (node?: ExplorerNode) => this.connect(node),
      'sftpEsy.disconnect': (node?: ExplorerNode) => this.disconnect(node),
      // The title-bar button refreshes everything, whatever happens to be selected.
      'sftpEsy.refresh': () => this.deps.explorer.refresh(),
      'sftpEsy.refreshFolder': (node?: ExplorerNode) =>
        this.deps.explorer.refresh(node?.type === 'connection' || node?.type === 'entry' ? node : undefined),
      'sftpEsy.newFile': (node?: ExplorerNode) => this.newFile(node),
      'sftpEsy.newFolder': (node?: ExplorerNode) => this.newFolder(node),
      'sftpEsy.rename': (node?: ExplorerNode) => this.rename(node),
      'sftpEsy.delete': (node?: ExplorerNode, selected?: ExplorerNode[]) => this.delete(node, selected),
      'sftpEsy.uploadFiles': (node?: ExplorerNode) => this.pickAndUpload(node, false),
      'sftpEsy.uploadFolder': (node?: ExplorerNode) => this.pickAndUpload(node, true),
      'sftpEsy.download': (node?: ExplorerNode, selected?: ExplorerNode[]) => this.download(node, selected),
      'sftpEsy.copyPath': (node?: ExplorerNode, selected?: ExplorerNode[]) => this.copyPath(node, selected),
      'sftpEsy.addToWorkspace': (node?: ExplorerNode) => this.addToWorkspace(node),
      'sftpEsy.forgetCredentials': (node?: ExplorerNode) => this.forgetCredentials(node),
      'sftpEsy.showLog': () => this.deps.log.show(),
    };
    return Object.entries(commands).map(([id, handler]) =>
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          return await handler(...args);
        } catch (err) {
          // Each command reports the failures it expects; this is the safety net.
          this.reportError('SFTP', err);
          return undefined;
        }
      }),
    );
  }

  // ------------------------------------------------------------ connections

  async addConnection(): Promise<void> {
    const { store } = this.deps;
    const draft = await promptForConnection(new Set(store.list().map((c) => c.id)));
    if (!draft) {
      return;
    }
    const saved = await store.save(draft);
    await this.connectTo(saved);
  }

  async editConnection(node?: ExplorerNode): Promise<void> {
    const { store, manager } = this.deps;
    const current = await this.pickConnection(node, 'Which connection do you want to edit?');
    if (!current) {
      return;
    }
    const others = new Set(store.list().filter((c) => c.id !== current.id).map((c) => c.id));
    const draft = await promptForConnection(others, current);
    if (!draft) {
      return;
    }
    const wasConnected = manager.state(current.id) !== 'disconnected';
    const saved = await store.save(draft, current.id);
    if (wasConnected) {
      await this.connectTo(saved);
    }
  }

  async removeConnection(node?: ExplorerNode): Promise<void> {
    const { store, manager } = this.deps;
    const config = await this.pickConnection(node, 'Which connection do you want to remove?');
    if (!config) {
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Remove the SFTP connection "${config.name}"?`,
      { modal: true, detail: 'Its saved password is removed too. Nothing on the server is changed.' },
      'Remove',
    );
    if (choice !== 'Remove') {
      return;
    }
    manager.disconnect(config.id);
    await store.remove(config.id);
    // Keep the password if another saved connection logs in to the same account.
    const key = ConnectionStore.passwordKey(config);
    if (!store.list().some((other) => ConnectionStore.passwordKey(other) === key)) {
      await manager.forgetCredentials(config);
    }
  }

  async connect(node?: ExplorerNode): Promise<void> {
    const config = await this.pickConnection(node, 'Which server do you want to connect to?');
    if (config) {
      await this.connectTo(config);
    }
  }

  disconnect(node?: ExplorerNode): void {
    const { manager, store } = this.deps;
    if (node?.type === 'connection') {
      manager.disconnect(node.config.id);
      return;
    }
    const connected = store.list().filter((c) => manager.state(c.id) !== 'disconnected');
    if (connected.length === 1) {
      manager.disconnect(connected[0].id);
    } else if (connected.length > 1) {
      void this.pickFrom(connected, 'Which connection do you want to close?').then((config) => {
        if (config) {
          manager.disconnect(config.id);
        }
      });
    }
  }

  async forgetCredentials(node?: ExplorerNode): Promise<void> {
    const config = await this.pickConnection(node, 'Forget the saved password for which connection?');
    if (!config) {
      return;
    }
    await this.deps.manager.forgetCredentials(config);
    void vscode.window.showInformationMessage(`The saved password for "${config.name}" has been removed.`);
  }

  private async connectTo(config: ConnectionConfig): Promise<void> {
    const { manager, explorer, treeView } = this.deps;
    try {
      await vscode.window.withProgress({ location: { viewId: EXPLORER_VIEW_ID } }, () =>
        manager.connect(config.id, { explicit: true }),
      );
    } catch (err) {
      if (isSftpError(err, 'cancelled')) {
        return;
      }
      // Not awaited: the notification may stay up long after the command is done.
      void vscode.window.showErrorMessage(errorMessage(err), 'Edit Connection', 'Show Log').then((choice) => {
        if (choice === 'Edit Connection') {
          void vscode.commands.executeCommand('sftpEsy.editConnection', explorer.connectionNode(config.id));
        } else if (choice === 'Show Log') {
          this.deps.log.show();
        }
      });
      return;
    }
    const node = explorer.connectionNode(config.id);
    if (node) {
      explorer.refresh(node);
      try {
        await treeView.reveal(node, { expand: true, select: false, focus: false });
      } catch {
        // The view may not have been shown yet; nothing to reveal in that case.
      }
    }
  }

  // ------------------------------------------------------------------ files

  async newFile(node?: ExplorerNode): Promise<void> {
    const folder = await this.targetFolder(node);
    if (!folder) {
      return;
    }
    const name = await this.askName('New File', 'File name', '', folder);
    if (!name) {
      return;
    }
    const uri = toSftpUri(folder.connectionId, joinRemote(folder.path, name));
    try {
      await vscode.workspace.fs.writeFile(uri, new Uint8Array());
      await vscode.window.showTextDocument(uri);
    } catch (err) {
      this.reportError(`Could not create "${name}"`, err);
    }
  }

  async newFolder(node?: ExplorerNode): Promise<void> {
    const folder = await this.targetFolder(node);
    if (!folder) {
      return;
    }
    const name = await this.askName('New Folder', 'Folder name', '', folder);
    if (!name) {
      return;
    }
    try {
      await vscode.workspace.fs.createDirectory(toSftpUri(folder.connectionId, joinRemote(folder.path, name)));
    } catch (err) {
      this.reportError(`Could not create the folder "${name}"`, err);
    }
  }

  async rename(clicked?: ExplorerNode): Promise<void> {
    // A keybinding passes no node; act on the selected item instead.
    const node = clicked ?? this.deps.treeView.selection[0];
    if (node?.type !== 'entry') {
      return;
    }
    const folder: RemoteFolder = { connectionId: node.connectionId, path: remoteDirname(node.path) };
    const name = await this.askName(`Rename "${node.entry.name}"`, 'New name', node.entry.name, folder);
    if (!name || name === node.entry.name) {
      return;
    }
    await this.moveEntry(node, joinRemote(folder.path, name));
  }

  async delete(node?: ExplorerNode, selected?: ExplorerNode[]): Promise<void> {
    const entries = topLevelOnly(this.selectedEntries(node, selected));
    if (entries.length === 0) {
      return;
    }
    const containsFolder = entries.some((entry) => entry.entry.kind === 'directory' && !entry.entry.isSymbolicLink);
    const what = entries.length === 1 ? `"${entries[0].entry.name}"` : `these ${entries.length} items`;
    const choice = await vscode.window.showWarningMessage(
      `Delete ${what} from the server?`,
      {
        modal: true,
        detail: `${containsFolder ? 'Folders are deleted with everything inside them. ' : ''}This cannot be undone.`,
      },
      'Delete',
    );
    if (choice !== 'Delete') {
      return;
    }
    const failures: string[] = [];
    await vscode.window.withProgress({ location: { viewId: EXPLORER_VIEW_ID } }, async () => {
      for (const entry of entries) {
        try {
          await vscode.workspace.fs.delete(toSftpUri(entry.connectionId, entry.path), { recursive: true, useTrash: false });
        } catch (err) {
          failures.push(`${entry.entry.name}: ${errorMessage(err)}`);
        }
      }
    });
    if (failures.length > 0) {
      void vscode.window.showErrorMessage(`Could not delete ${failures.join('; ')}`);
    }
  }

  async copyPath(node?: ExplorerNode, selected?: ExplorerNode[]): Promise<void> {
    const paths = this.selectedEntries(node, selected).map((entry) => entry.path);
    if (paths.length > 0) {
      await vscode.env.clipboard.writeText(paths.join('\n'));
    }
  }

  async addToWorkspace(node?: ExplorerNode): Promise<void> {
    let target: ConnectionNode | EntryNode | undefined;
    if (node?.type === 'connection' || (node?.type === 'entry' && node.entry.kind === 'directory')) {
      target = node;
    } else if (!node) {
      const config = await this.pickConnection(undefined, 'Add the remote folder of which connection?');
      target = config && this.deps.explorer.connectionNode(config.id);
    }
    if (!target) {
      return;
    }
    let folder: RemoteFolder;
    try {
      folder = await this.deps.explorer.folderOf(target);
    } catch (err) {
      this.reportError('Could not open the remote folder', err);
      return;
    }
    const uri = toSftpUri(folder.connectionId, folder.path);
    const existing = vscode.workspace.workspaceFolders ?? [];
    if (existing.some((workspaceFolder) => workspaceFolder.uri.toString() === uri.toString())) {
      void vscode.window.showInformationMessage('That folder is already part of this workspace.');
      return;
    }
    const config = this.deps.store.get(folder.connectionId);
    const name = `${config?.name ?? folder.connectionId}: ${remoteBasename(folder.path) || '/'}`;
    vscode.workspace.updateWorkspaceFolders(existing.length, 0, { uri, name });
  }

  // -------------------------------------------------------------- transfers

  private async pickAndUpload(node: ExplorerNode | undefined, folders: boolean): Promise<void> {
    const folder = await this.targetFolder(node);
    if (!folder) {
      return;
    }
    const picked = await vscode.window.showOpenDialog({
      title: `Upload to ${folder.path}`,
      openLabel: 'Upload',
      canSelectFiles: !folders,
      canSelectFolders: folders,
      canSelectMany: true,
    });
    if (picked?.length) {
      await this.upload(
        folder,
        picked.map((uri) => uri.fsPath),
      );
    }
  }

  /** Uploads local files and folders into a remote folder, with progress and confirmation of overwrites. */
  async upload(target: RemoteFolder, localPaths: string[]): Promise<void> {
    const { manager, provider, store } = this.deps;
    const serverName = store.get(target.connectionId)?.name ?? target.connectionId;
    try {
      const present = await manager.use(
        target.connectionId,
        async (connection) => new Set((await connection.readdir(target.path)).map((entry) => entry.name)),
        { explicit: true },
      );
      const clashes = localPaths.map((path) => nodePath.basename(path)).filter((name) => present.has(name));
      if (!(await confirmReplace(clashes, `${target.path} on ${serverName}`))) {
        return;
      }
      const connection = await manager.connect(target.connectionId, { explicit: true });
      const result = await runTransfer(`Uploading to ${serverName}`, (options) =>
        upload(connection, localPaths, target.path, options),
      );
      reportTransfer('Uploaded', result, `to ${target.path}`);
    } catch (err) {
      if (isSftpError(err, 'cancelled')) {
        void vscode.window.showInformationMessage(
          'Upload cancelled. Files that had finished uploading remain on the server; the others are as they were before.',
        );
      } else {
        this.reportError('Upload failed', err);
      }
    } finally {
      // Whatever happened, show what is on the server now.
      provider.notify([
        { type: vscode.FileChangeType.Changed, uri: toSftpUri(target.connectionId, target.path) },
        ...localPaths.map((path) => ({
          type: vscode.FileChangeType.Created,
          uri: toSftpUri(target.connectionId, joinRemote(target.path, nodePath.basename(path))),
        })),
      ]);
    }
  }

  async download(node?: ExplorerNode, selected?: ExplorerNode[]): Promise<void> {
    const entries = topLevelOnly(this.selectedEntries(node, selected)).filter((entry) => entry.entry.kind !== 'other');
    if (entries.length === 0) {
      return;
    }
    const { manager, store } = this.deps;
    const connectionId = entries[0].connectionId;
    const sameServer = entries.filter((entry) => entry.connectionId === connectionId);
    const picked = await vscode.window.showOpenDialog({
      title: sameServer.length === 1 ? `Download "${sameServer[0].entry.name}" to…` : `Download ${sameServer.length} items to…`,
      openLabel: 'Download Here',
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
    });
    const destination = picked?.[0]?.fsPath;
    if (!destination) {
      return;
    }
    const clashes = sameServer
      .map((entry) => entry.entry.name)
      .filter((name) => fs.existsSync(nodePath.join(destination, name)));
    if (!(await confirmReplace(clashes, destination))) {
      return;
    }
    const serverName = store.get(connectionId)?.name ?? connectionId;
    try {
      const connection = await manager.connect(connectionId, { explicit: true });
      const result = await runTransfer(`Downloading from ${serverName}`, (options) =>
        download(
          connection,
          sameServer.map((entry) => entry.path),
          destination,
          options,
        ),
      );
      const first = vscode.Uri.file(nodePath.join(destination, sameServer[0].entry.name));
      reportTransfer('Downloaded', result, `to ${destination}`, first);
    } catch (err) {
      if (isSftpError(err, 'cancelled')) {
        void vscode.window.showInformationMessage(
          'Download cancelled. Files that had finished downloading remain on disk; the others are as they were before.',
        );
      } else {
        this.reportError('Download failed', err);
      }
    }
  }

  /** Moves entries dragged onto another folder of the same server. */
  async move(target: RemoteFolder, sources: EntryNode[]): Promise<void> {
    const movable = topLevelOnly(sources).filter(
      (source) =>
        source.connectionId === target.connectionId &&
        remoteDirname(source.path) !== target.path &&
        // A folder cannot be moved into itself or one of its own subfolders.
        source.path !== target.path &&
        !target.path.startsWith(`${source.path}/`),
    );
    if (movable.length === 0) {
      if (sources.some((source) => source.connectionId !== target.connectionId)) {
        void vscode.window.showWarningMessage('Files cannot be moved between different servers. Download and upload them instead.');
      }
      return;
    }
    const what = movable.length === 1 ? `"${movable[0].entry.name}"` : `${movable.length} items`;
    const choice = await vscode.window.showWarningMessage(`Move ${what} to ${target.path}?`, { modal: true }, 'Move');
    if (choice !== 'Move') {
      return;
    }
    for (const source of movable) {
      await this.moveEntry(source, joinRemote(target.path, source.entry.name));
    }
  }

  // ---------------------------------------------------------------- helpers

  /** Renames through a workspace edit so that open editors follow the file. */
  private async moveEntry(source: EntryNode, newPath: string): Promise<void> {
    const { manager } = this.deps;
    const newName = remoteBasename(newPath);
    try {
      const taken = await manager.use(source.connectionId, (connection) => connection.exists(newPath), { explicit: true });
      if (taken) {
        void vscode.window.showErrorMessage(`"${newName}" already exists in ${remoteDirname(newPath)}.`);
        return;
      }
    } catch (err) {
      this.reportError(`Could not move "${source.entry.name}"`, err);
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(toSftpUri(source.connectionId, source.path), toSftpUri(source.connectionId, newPath), {
      overwrite: false,
    });
    if (!(await vscode.workspace.applyEdit(edit))) {
      const reason = this.deps.provider.recentFailure() ?? 'see the SFTP log for details';
      void vscode.window.showErrorMessage(`Could not move "${source.entry.name}": ${reason}`);
    }
  }

  /** Asks for a single file or folder name that is free in `folder`. */
  private async askName(title: string, prompt: string, value: string, folder: RemoteFolder): Promise<string | undefined> {
    const name = (
      await vscode.window.showInputBox({
        title,
        prompt: `${prompt} (in ${folder.path})`,
        value,
        valueSelection: value.includes('.') && !value.startsWith('.') ? [0, value.lastIndexOf('.')] : undefined,
        ignoreFocusOut: true,
        validateInput: (text) => {
          const trimmed = text.trim();
          if (!trimmed) {
            return 'Enter a name';
          }
          return isSafeEntryName(trimmed) ? undefined : 'A name cannot contain / or \\, and cannot be . or ..';
        },
      })
    )?.trim();
    if (!name || name === value) {
      return name;
    }
    try {
      const taken = await this.deps.manager.use(
        folder.connectionId,
        (connection) => connection.exists(joinRemote(folder.path, name)),
        { explicit: true },
      );
      if (taken) {
        void vscode.window.showErrorMessage(`"${name}" already exists in ${folder.path}.`);
        return undefined;
      }
    } catch (err) {
      this.reportError('SFTP', err);
      return undefined;
    }
    return name;
  }

  /** The remote folder a command applies to: the clicked folder or connection, else one the user picks. */
  private async targetFolder(node: ExplorerNode | undefined): Promise<RemoteFolder | undefined> {
    const { explorer } = this.deps;
    let source: ConnectionNode | EntryNode | undefined;
    if (node?.type === 'connection') {
      source = node;
    } else if (node?.type === 'entry') {
      source = node.entry.kind === 'directory' ? node : node.parent;
    } else if (!node) {
      const config = await this.pickConnection(undefined, 'On which server?');
      source = config && explorer.connectionNode(config.id);
    }
    if (!source) {
      return undefined;
    }
    try {
      return await explorer.folderOf(source);
    } catch (err) {
      if (!isSftpError(err, 'cancelled')) {
        this.reportError('Could not open the remote folder', err);
      }
      return undefined;
    }
  }

  private async pickConnection(node: ExplorerNode | undefined, placeHolder: string): Promise<ConnectionConfig | undefined> {
    if (node?.type === 'connection') {
      return node.config;
    }
    if (node?.type === 'message' && node.parent.type === 'connection') {
      return node.parent.config;
    }
    const all = this.deps.store.list();
    if (all.length === 0) {
      const choice = await vscode.window.showInformationMessage('There are no saved SFTP connections yet.', 'Add Connection');
      if (choice) {
        await this.addConnection();
      }
      return undefined;
    }
    return all.length === 1 ? all[0] : this.pickFrom(all, placeHolder);
  }

  private async pickFrom(configs: ConnectionConfig[], placeHolder: string): Promise<ConnectionConfig | undefined> {
    const picked = await vscode.window.showQuickPick(
      configs.map((config) => ({
        label: config.name,
        description: `${config.username}@${config.host}${config.port === 22 ? '' : `:${config.port}`}`,
        config,
      })),
      { placeHolder },
    );
    return picked?.config;
  }

  /**
   * The entries a command applies to: the whole selection when the clicked
   * item is part of it, the clicked item alone otherwise, and the view's
   * selection when the command came from a keybinding.
   */
  private selectedEntries(node: ExplorerNode | undefined, selected: ExplorerNode[] | undefined): EntryNode[] {
    let nodes: readonly ExplorerNode[];
    if (selected?.length && (!node || selected.includes(node))) {
      nodes = selected;
    } else {
      nodes = node ? [node] : this.deps.treeView.selection;
    }
    return nodes.filter((item): item is EntryNode => item.type === 'entry');
  }

  private reportError(context: string, err: unknown): void {
    if (isSftpError(err, 'cancelled')) {
      return;
    }
    const message = errorMessage(err);
    this.deps.log.error(`${context}: ${message}`);
    void vscode.window.showErrorMessage(context === 'SFTP' ? message : `${context}: ${message}`);
  }
}

/** Drops entries that sit inside another selected folder, which already covers them. */
function topLevelOnly(entries: EntryNode[]): EntryNode[] {
  return entries.filter(
    (entry) =>
      !entries.some(
        (other) =>
          other !== entry && other.connectionId === entry.connectionId && entry.path.startsWith(`${other.path}/`),
      ),
  );
}

async function confirmReplace(clashes: string[], where: string): Promise<boolean> {
  if (clashes.length === 0) {
    return true;
  }
  const what = clashes.length === 1 ? `"${clashes[0]}" already exists` : `${clashes.length} of these items already exist`;
  const choice = await vscode.window.showWarningMessage(
    `${what} in ${where}.`,
    { modal: true, detail: 'Files with the same name are replaced. Folders are merged.' },
    'Replace',
  );
  return choice === 'Replace';
}

/** Runs a transfer behind a cancellable progress notification. */
function runTransfer(title: string, start: (options: TransferOptions) => Promise<TransferResult>): Promise<TransferResult> {
  const running = vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    (progress, token) => {
      const controller = new AbortController();
      const cancellation = token.onCancellationRequested(() => controller.abort());
      let total = 0;
      let done = 0;
      let reported = 0;
      let lastReport = 0;
      let current = '';
      const report = (force: boolean): void => {
        const now = Date.now();
        // A chunk arrives every few milliseconds; the UI needs far fewer updates.
        if (!force && now - lastReport < 150) {
          return;
        }
        lastReport = now;
        const increment = total > 0 ? ((done - reported) / total) * 100 : 0;
        reported = done;
        const amount = total > 0 ? `${formatBytes(done)} of ${formatBytes(total)}` : '';
        progress.report({ increment, message: [amount, current].filter(Boolean).join(' — ') });
      };
      return start({
        signal: controller.signal,
        onStart: (plan) => {
          total = plan.bytes;
          report(true);
        },
        onFile: (file) => {
          current = file;
          report(false);
        },
        onProgress: (delta) => {
          done += delta;
          report(false);
        },
      }).finally(() => cancellation.dispose());
    },
  );
  return Promise.resolve(running);
}

function reportTransfer(verb: string, result: TransferResult, where: string, reveal?: vscode.Uri): void {
  const count = result.files === 1 ? '1 file' : `${result.files} files`;
  let message = `${verb} ${count} (${formatBytes(result.bytes)}) ${where}.`;
  if (result.skipped.length > 0) {
    const shown = result.skipped.slice(0, 3).join(', ');
    const more = result.skipped.length > 3 ? ` and ${result.skipped.length - 3} more` : '';
    message += ` Skipped: ${shown}${more}.`;
  }
  const actions = reveal ? ['Show in Folder'] : [];
  const show = result.skipped.length > 0 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
  void show(message, ...actions).then((choice) => {
    if (choice && reveal) {
      void vscode.commands.executeCommand('revealFileInOS', reveal);
    }
  });
}

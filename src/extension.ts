import * as vscode from 'vscode';
import { Commands } from './commands';
import { ConnectionManager } from './connectionManager';
import { ConnectionStore } from './connectionStore';
import { EXPLORER_VIEW_ID, type ExplorerNode, SftpExplorer } from './explorer';
import { SFTP_SCHEME, SftpFileSystemProvider } from './sftpFileSystemProvider';

/** Returned from `activate` so tests can reach the extension's parts. Not a stable API. */
export interface ExtensionApi {
  readonly store: ConnectionStore;
  readonly manager: ConnectionManager;
  readonly provider: SftpFileSystemProvider;
  readonly explorer: SftpExplorer;
  readonly commands: Commands;
  readonly treeView: vscode.TreeView<ExplorerNode>;
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  const log = vscode.window.createOutputChannel('SFTP Esy', { log: true });
  const store = new ConnectionStore(context, log);
  const manager = new ConnectionManager(store, log);
  const provider = new SftpFileSystemProvider(manager, log);
  const explorer = new SftpExplorer(store, manager, provider);
  const treeView = vscode.window.createTreeView(EXPLORER_VIEW_ID, {
    treeDataProvider: explorer,
    dragAndDropController: explorer,
    canSelectMany: true,
    showCollapseAll: true,
  });
  const commands = new Commands({ store, manager, provider, explorer, treeView, log });
  explorer.dropHandler = commands;

  context.subscriptions.push(
    log,
    store,
    manager,
    provider,
    explorer,
    treeView,
    // Most servers are case-sensitive; saying so keeps `a.txt` and `A.txt` distinct.
    vscode.workspace.registerFileSystemProvider(SFTP_SCHEME, provider, { isCaseSensitive: true }),
    ...commands.register(),
  );

  return { store, manager, provider, explorer, commands, treeView };
}

export function deactivate(): void {
  // Connections are closed when the manager in `context.subscriptions` is disposed.
}

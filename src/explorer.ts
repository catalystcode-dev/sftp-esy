import * as vscode from 'vscode';
import type { ConnectionManager } from './connectionManager';
import type { ConnectionStore } from './connectionStore';
import type { SftpConnection } from './core/sftpConnection';
import { type ConnectionConfig, type DirEntry, errorMessage, isSftpError } from './core/types';
import { describeEndpoint, formatBytes, joinRemote, remoteDirname, resolveRemoteRoot } from './core/util';
import { SFTP_SCHEME, type SftpFileSystemProvider, toSftpUri } from './sftpFileSystemProvider';

export const EXPLORER_VIEW_ID = 'sftpEsy.explorer';
/** VS Code derives this from the view id; it identifies items dragged within the view. */
const TREE_MIME = `application/vnd.code.tree.${EXPLORER_VIEW_ID.toLowerCase()}`;
const URI_LIST_MIME = 'text/uri-list';

export interface ConnectionNode {
  readonly type: 'connection';
  readonly config: ConnectionConfig;
}

export interface EntryNode {
  readonly type: 'entry';
  readonly connectionId: string;
  /** Absolute remote path. */
  readonly path: string;
  readonly entry: DirEntry;
  readonly parent: ConnectionNode | EntryNode;
}

/** A line of text shown in place of a listing, e.g. why a connection is not open. */
export interface MessageNode {
  readonly type: 'message';
  readonly text: string;
  readonly parent: ConnectionNode | EntryNode;
  /** When set, clicking the line connects. */
  readonly connect: boolean;
}

export type ExplorerNode = ConnectionNode | EntryNode | MessageNode;

/** A remote folder that things can be put into. */
export interface RemoteFolder {
  connectionId: string;
  path: string;
}

/** What the view asks its owner to do when something is dropped on a folder. */
export interface DropHandler {
  upload(target: RemoteFolder, localPaths: string[]): Promise<void>;
  move(target: RemoteFolder, sources: EntryNode[]): Promise<void>;
}

/** The tree of connections and remote files shown in the SFTP view. */
export class SftpExplorer
  implements vscode.TreeDataProvider<ExplorerNode>, vscode.TreeDragAndDropController<ExplorerNode>, vscode.Disposable
{
  readonly dragMimeTypes = [URI_LIST_MIME];
  readonly dropMimeTypes = [TREE_MIME, URI_LIST_MIME];

  private readonly changed = new vscode.EventEmitter<ExplorerNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  private connectionNodes = new Map<string, ConnectionNode>();
  /** The node under which each listed remote folder appears, for targeted refreshes. */
  private readonly folderNodes = new Map<string, ConnectionNode | EntryNode>();
  /** Listings in flight, shared by the overlapping requests a state change triggers. */
  private readonly listings = new Map<string, Promise<DirEntry[]>>();
  private readonly pendingRefresh = new Set<ConnectionNode | EntryNode>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private readonly subscriptions: vscode.Disposable[];
  dropHandler: DropHandler | undefined;

  constructor(
    private readonly store: ConnectionStore,
    private readonly manager: ConnectionManager,
    provider: SftpFileSystemProvider,
  ) {
    this.rebuildConnectionNodes();
    this.subscriptions = [
      store.onDidChange(() => this.refresh()),
      manager.onDidChangeState((id) => {
        const node = this.connectionNodes.get(id);
        if (node) {
          this.changed.fire(node);
        }
      }),
      provider.onDidChangeFile((events) => this.onFilesChanged(events)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('sftpEsy.showHiddenFiles')) {
          this.refresh();
        }
      }),
    ];
  }

  dispose(): void {
    clearTimeout(this.refreshTimer);
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.changed.dispose();
  }

  /** Reloads one folder or connection, or everything when no node is given. */
  refresh(node?: ExplorerNode): void {
    if (!node) {
      this.folderNodes.clear();
      this.rebuildConnectionNodes();
      this.changed.fire(undefined);
    } else {
      this.changed.fire(node.type === 'message' ? node.parent : node);
    }
  }

  connectionNode(id: string): ConnectionNode | undefined {
    return this.connectionNodes.get(id);
  }

  /** Kept in step with the settings, so commands work before the view has ever been opened. */
  private rebuildConnectionNodes(): void {
    this.connectionNodes = new Map(
      this.store.list().map((config): [string, ConnectionNode] => [config.id, { type: 'connection', config }]),
    );
  }

  /** The remote folder a node stands for: a connection's root, or a directory entry. */
  async folderOf(node: ConnectionNode | EntryNode): Promise<RemoteFolder> {
    if (node.type === 'entry') {
      return { connectionId: node.connectionId, path: node.path };
    }
    const path = await this.manager.use(
      node.config.id,
      async (connection) => resolveRemoteRoot(node.config.remotePath, connection.home),
      { explicit: true },
    );
    return { connectionId: node.config.id, path };
  }

  // ------------------------------------------------------- TreeDataProvider

  getTreeItem(node: ExplorerNode): vscode.TreeItem {
    switch (node.type) {
      case 'connection':
        return this.connectionItem(node);
      case 'entry':
        return entryItem(node);
      case 'message':
        return messageItem(node);
    }
  }

  getParent(node: ExplorerNode): ExplorerNode | undefined {
    return node.type === 'connection' ? undefined : node.parent;
  }

  async getChildren(node?: ExplorerNode): Promise<ExplorerNode[]> {
    if (!node) {
      this.rebuildConnectionNodes();
      return [...this.connectionNodes.values()];
    }
    if (node.type === 'message' || (node.type === 'entry' && node.entry.kind !== 'directory')) {
      return [];
    }
    const connectionId = node.type === 'connection' ? node.config.id : node.connectionId;
    let path: string | undefined;
    try {
      // Opening a folder may connect, but it never overrides the user's
      // decision to stay disconnected: that takes a click on Connect.
      return await this.manager.use(connectionId, async (connection) => {
        path = node.type === 'connection' ? resolveRemoteRoot(node.config.remotePath, connection.home) : node.path;
        return this.list(node, connectionId, path, connection);
      });
    } catch (err) {
      const connected = this.manager.state(connectionId) === 'connected';
      const text = connected && path !== undefined ? `Cannot open ${path}: ${describe(err)}` : describe(err);
      return [{ type: 'message', text, parent: node, connect: !connected }];
    }
  }

  private async list(
    parent: ConnectionNode | EntryNode,
    connectionId: string,
    path: string,
    connection: SftpConnection,
  ): Promise<ExplorerNode[]> {
    const key = folderKey(connectionId, path);
    let listing = this.listings.get(key);
    if (!listing) {
      listing = connection.readdir(path).finally(() => this.listings.delete(key));
      this.listings.set(key, listing);
    }
    const entries = await listing;
    this.folderNodes.set(key, parent);

    const showHidden = this.store.showHiddenFiles;
    return entries
      .filter((entry) => showHidden || !entry.name.startsWith('.'))
      .sort(compareEntries)
      .map((entry): EntryNode => ({ type: 'entry', connectionId, path: joinRemote(path, entry.name), entry, parent }));
  }

  private connectionItem(node: ConnectionNode): vscode.TreeItem {
    const { config } = node;
    const state = this.manager.state(config.id);
    const item = new vscode.TreeItem(config.name, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `connection:${config.id}`;
    item.description = describeEndpoint(config);
    item.contextValue = `connection:${state}`;
    item.tooltip = `${config.name}\n${describeEndpoint(config)}\n${state === 'connected' ? 'Connected' : state === 'connecting' ? 'Connecting…' : 'Not connected'}`;
    if (state === 'connected') {
      item.iconPath = new vscode.ThemeIcon('vm-active', new vscode.ThemeColor('testing.iconPassed'));
    } else if (state === 'connecting') {
      item.iconPath = new vscode.ThemeIcon('loading~spin');
    } else {
      item.iconPath = new vscode.ThemeIcon('vm-outline');
    }
    return item;
  }

  /** Refreshes the folders affected by file changes, batching bursts into one pass. */
  private onFilesChanged(events: readonly vscode.FileChangeEvent[]): void {
    for (const event of events) {
      if (event.uri.scheme !== SFTP_SCHEME) {
        continue;
      }
      const id = event.uri.authority;
      // A change to a folder we list refreshes that folder; anything created
      // or deleted refreshes the folder it lives in.
      const self = this.folderNodes.get(folderKey(id, event.uri.path));
      if (self && event.type === vscode.FileChangeType.Changed) {
        this.pendingRefresh.add(self);
      }
      if (event.type !== vscode.FileChangeType.Changed) {
        const parent = this.folderNodes.get(folderKey(id, remoteDirname(event.uri.path)));
        if (parent) {
          this.pendingRefresh.add(parent);
        }
      }
    }
    if (this.pendingRefresh.size > 0 && !this.refreshTimer) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        const nodes = [...this.pendingRefresh];
        this.pendingRefresh.clear();
        for (const node of nodes) {
          this.changed.fire(node);
        }
      }, 50);
    }
  }

  // --------------------------------------------- TreeDragAndDropController

  handleDrag(source: readonly ExplorerNode[], dataTransfer: vscode.DataTransfer): void {
    const entries = source.filter((node): node is EntryNode => node.type === 'entry');
    if (entries.length === 0) {
      return;
    }
    dataTransfer.set(TREE_MIME, new vscode.DataTransferItem(entries));
    // Lets remote files be dropped onto the editor area to open them.
    const uris = entries.map((node) => toSftpUri(node.connectionId, node.path).toString());
    dataTransfer.set(URI_LIST_MIME, new vscode.DataTransferItem(uris.join('\r\n')));
  }

  async handleDrop(target: ExplorerNode | undefined, dataTransfer: vscode.DataTransfer): Promise<void> {
    const handler = this.dropHandler;
    const folderNode = dropFolder(target);
    if (!handler || !folderNode) {
      return;
    }

    const dragged = dataTransfer.get(TREE_MIME)?.value as unknown;
    if (Array.isArray(dragged) && dragged.length > 0) {
      const sources = dragged.filter(isEntryNode);
      if (sources.length > 0) {
        await handler.move(await this.folderOf(folderNode), sources);
      }
      return;
    }

    const list = await dataTransfer.get(URI_LIST_MIME)?.asString();
    const localPaths = (list ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => {
        try {
          return vscode.Uri.parse(line, true);
        } catch {
          return undefined;
        }
      })
      .filter((uri): uri is vscode.Uri => uri?.scheme === 'file')
      .map((uri) => uri.fsPath);
    if (localPaths.length > 0) {
      await handler.upload(await this.folderOf(folderNode), localPaths);
    }
  }
}

/** Dropping on a file means "into the folder that file is in". */
function dropFolder(target: ExplorerNode | undefined): ConnectionNode | EntryNode | undefined {
  if (!target) {
    return undefined;
  }
  if (target.type === 'connection') {
    return target;
  }
  if (target.type === 'entry' && target.entry.kind === 'directory') {
    return target;
  }
  return target.parent;
}

function isEntryNode(value: unknown): value is EntryNode {
  const node = value as Partial<EntryNode> | null;
  return typeof node === 'object' && node !== null && node.type === 'entry' && typeof node.path === 'string';
}

function folderKey(connectionId: string, path: string): string {
  return `${connectionId}\n${path}`;
}

function compareEntries(a: DirEntry, b: DirEntry): number {
  const rank = (entry: DirEntry): number => (entry.kind === 'directory' ? 0 : 1);
  return rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

function describe(err: unknown): string {
  return isSftpError(err, 'cancelled') ? 'Not connected' : errorMessage(err);
}

function entryItem(node: EntryNode): vscode.TreeItem {
  const { entry } = node;
  const uri = toSftpUri(node.connectionId, node.path);
  const isFolder = entry.kind === 'directory';
  const item = new vscode.TreeItem(
    uri,
    isFolder ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
  );
  item.id = `entry:${node.connectionId}:${node.path}`;
  item.contextValue = isFolder ? 'directory' : entry.kind === 'file' ? 'file' : 'other';
  if (entry.isSymbolicLink) {
    item.description = entry.kind === 'other' ? 'broken link' : 'link';
  }
  const details = [node.path];
  if (entry.kind === 'file') {
    details.push(formatBytes(entry.size));
  }
  if (entry.mtime > 0) {
    details.push(`Modified ${new Date(entry.mtime).toLocaleString()}`);
  }
  item.tooltip = details.join('\n');
  if (entry.kind === 'file') {
    item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
  } else if (entry.kind === 'other') {
    item.iconPath = new vscode.ThemeIcon('circle-slash');
  }
  return item;
}

function messageItem(node: MessageNode): vscode.TreeItem {
  const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
  item.contextValue = 'message';
  if (node.connect && node.parent.type === 'connection') {
    item.iconPath = new vscode.ThemeIcon('plug');
    item.description = 'click to connect';
    item.tooltip = `${node.text}\nClick to connect.`;
    item.command = { command: 'sftpEsy.connect', title: 'Connect', arguments: [node.parent] };
  } else {
    item.iconPath = new vscode.ThemeIcon('warning');
    item.tooltip = node.text;
  }
  return item;
}

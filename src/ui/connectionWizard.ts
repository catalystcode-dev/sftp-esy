import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { isValidPort, parseHostInput } from '../core/config';
import type { AuthMethod, ConnectionConfig } from '../core/types';
import { connectionIdFromName } from '../core/util';

type Draft = Omit<ConnectionConfig, 'id'>;

/**
 * Walks the user through the fields of a connection. Returns `undefined` if
 * any step is dismissed. `existing` pre-fills the steps when editing, and
 * `takenIds` are the ids of the other saved connections.
 */
export async function promptForConnection(
  takenIds: ReadonlySet<string>,
  existing?: ConnectionConfig,
): Promise<Draft | undefined> {
  const heading = existing ? `Edit SFTP Connection "${existing.name}"` : 'Add SFTP Connection';
  const input = (step: number, options: vscode.InputBoxOptions): Thenable<string | undefined> =>
    vscode.window.showInputBox({ ...options, title: `${heading} (${step}/6)`, ignoreFocusOut: true });

  // 1. Host. Pasting user@host:port or an sftp:// URL fills in the later steps.
  const hostText = await input(1, {
    prompt: 'Server address',
    placeHolder: 'example.com   (you can also paste user@example.com:22 or sftp://…)',
    value: existing?.host,
    validateInput: (value) => (parseHostInput(value) ? undefined : 'Enter a hostname or IP address, e.g. example.com'),
  });
  const parsed = hostText === undefined ? undefined : parseHostInput(hostText);
  if (!parsed) {
    return undefined;
  }

  // 2. Port
  const portText = await input(2, {
    prompt: 'Port',
    value: String(parsed.port ?? existing?.port ?? 22),
    validateInput: (value) => (isValidPort(Number(value.trim())) ? undefined : 'Enter a port number between 1 and 65535'),
  });
  if (portText === undefined) {
    return undefined;
  }
  const port = Number(portText.trim());

  // 3. Username
  const username = (
    await input(3, {
      prompt: `Username on ${parsed.host}`,
      value: parsed.username ?? existing?.username,
      placeHolder: 'e.g. deploy',
      validateInput: (value) => (value.trim() ? undefined : 'Enter the username to log in with'),
    })
  )?.trim();
  if (!username) {
    return undefined;
  }

  // 4. Authentication
  const auth = await pickAuthMethod(`${heading} (4/6)`, existing);
  if (!auth) {
    return undefined;
  }

  // 5. Remote folder
  const remotePath = (
    await input(5, {
      prompt: 'Remote folder to open (optional)',
      value: parsed.remotePath ?? existing?.remotePath,
      placeHolder: 'Leave empty to start in your home folder, or enter a path such as /var/www',
    })
  )?.trim();
  if (remotePath === undefined) {
    return undefined;
  }

  // 6. Name
  const name = (
    await input(6, {
      prompt: 'Name for this connection',
      value: existing?.name ?? suggestName(parsed.host, takenIds),
      validateInput: (value) => {
        const trimmed = value.trim();
        if (!trimmed) {
          return 'Enter a name';
        }
        return takenIds.has(connectionIdFromName(trimmed)) ? 'Another connection already uses this name' : undefined;
      },
    })
  )?.trim();
  if (!name) {
    return undefined;
  }

  return {
    name,
    host: parsed.host,
    port,
    username,
    authMethod: auth.method,
    privateKeyPath: auth.privateKeyPath,
    // Not asked for here; keep whatever was set by hand in settings.
    agent: auth.method === 'agent' ? existing?.agent : undefined,
    remotePath: remotePath || undefined,
  };
}

async function pickAuthMethod(
  title: string,
  existing: ConnectionConfig | undefined,
): Promise<{ method: AuthMethod; privateKeyPath?: string } | undefined> {
  interface MethodItem extends vscode.QuickPickItem {
    method: AuthMethod;
  }
  const items: MethodItem[] = [
    { method: 'password', label: 'Password', detail: 'You are asked once; it is then kept in your system keychain.' },
    { method: 'privateKey', label: 'Private key file', detail: 'Use an SSH key such as ~/.ssh/id_ed25519.' },
    { method: 'agent', label: 'SSH agent', detail: 'Use the keys loaded in your running SSH agent.' },
  ];
  if (existing) {
    // Offer the current choice first.
    items.sort((a, b) => Number(b.method === existing.authMethod) - Number(a.method === existing.authMethod));
  }
  const picked = await vscode.window.showQuickPick(items, {
    title,
    placeHolder: 'How do you log in to this server?',
    ignoreFocusOut: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.method !== 'privateKey') {
    return { method: picked.method };
  }
  const privateKeyPath = await pickPrivateKey(title, existing?.privateKeyPath);
  return privateKeyPath ? { method: 'privateKey', privateKeyPath } : undefined;
}

async function pickPrivateKey(title: string, current: string | undefined): Promise<string | undefined> {
  interface KeyItem extends vscode.QuickPickItem {
    path?: string;
  }
  const browse: KeyItem = { label: '$(folder-opened) Browse…', detail: 'Choose a private key file from disk.' };
  const items: KeyItem[] = [];
  const seen = new Set<string>();
  for (const path of [current, ...(await findPrivateKeys())]) {
    if (path && !seen.has(path)) {
      seen.add(path);
      items.push({ label: path, description: path === current ? 'current' : undefined, path });
    }
  }
  items.push(browse);

  const picked = await vscode.window.showQuickPick(items, {
    title,
    placeHolder: 'Which private key should be used?',
    ignoreFocusOut: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.path) {
    return picked.path;
  }
  const chosen = await vscode.window.showOpenDialog({
    title: 'Choose a private key file',
    openLabel: 'Use This Key',
    canSelectMany: false,
    defaultUri: vscode.Uri.file(nodePath.join(os.homedir(), '.ssh')),
  });
  return chosen?.[0] ? abbreviateHome(chosen[0].fsPath) : undefined;
}

/** Private keys in ~/.ssh: files that have a `.pub` sibling or the usual `id_*` name. */
async function findPrivateKeys(): Promise<string[]> {
  const dir = nodePath.join(os.homedir(), '.ssh');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const all = new Set(names);
  return names
    .filter((name) => !name.endsWith('.pub') && (all.has(`${name}.pub`) || /^id_[a-z0-9]+$/.test(name)))
    .sort()
    .map((name) => `~/.ssh/${name}`);
}

function abbreviateHome(path: string): string {
  const home = os.homedir();
  return path.startsWith(home + nodePath.sep) ? `~/${path.slice(home.length + 1).split(nodePath.sep).join('/')}` : path;
}

function suggestName(host: string, takenIds: ReadonlySet<string>): string {
  if (!takenIds.has(connectionIdFromName(host))) {
    return host;
  }
  for (let n = 2; ; n++) {
    const candidate = `${host} (${n})`;
    if (!takenIds.has(connectionIdFromName(candidate))) {
      return candidate;
    }
  }
}

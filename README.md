# SFTP Esy

Connect to SFTP servers from VS Code, browse remote files in the side bar, and
edit them in place. Saving a file writes it straight back to the server.

Works in VS Code 1.90 or newer on Windows, macOS and Linux.

## Getting started

After installing, connecting takes about a minute.

1. Click the **SFTP** icon in the activity bar, the strip of icons at the left
   edge of VS Code.
2. Click **Add Connection**. If you already have a connection, use the **+**
   at the top of the view instead.
3. Type your server address (an IP address or a name) and press `Enter`. Then
   answer the questions that follow: the port (22 unless you were told
   otherwise), your username, how you log in (password, private key file, or
   SSH agent), an optional start folder, and a name for the connection.

![Steps 1 to 3: the SFTP icon, the Add Connection button and the box for the server address](images/how-to-connect-1.png)

4. The first time you connect to a server you are shown its key fingerprint.
   Choose **Trust and Connect**, then enter your password when asked. Your
   server now appears in the SFTP view with a green tick.
5. Click a file to open it. Saving writes it straight back to the server.
   Right-click files, folders and connections for the other actions, such as
   upload, download, rename and delete.

![Steps 4 and 5: the connected server's folders in the SFTP view and a remote file open in the editor](images/how-to-connect-2.png)

As the server address you can also paste `user@example.com:22` or an `sftp://`
URL, and the answers it contains are filled in for you.

## Features

- **Edit in place.** Remote files open in normal editors; save to upload.
- **Browse.** Folders load as you expand them. Links are followed.
- **Upload and download** files or whole folders, with progress and cancel.
  You can also drag files from your computer onto a remote folder. A file that
  is being replaced keeps its old contents until the new ones have arrived in
  full, so a cancelled or interrupted transfer does not leave a broken file.
- **Manage files.** New file, new folder, rename (`F2`), delete
  (`Delete`, or `Cmd+Backspace` on macOS), and drag to move within a server.
- **Add a remote folder to the workspace** so it appears in the regular
  Explorer next to your local folders.
- **Reconnects when needed.** If a connection drops while idle, the next
  action reconnects without asking for the password again.

## Logging in

| Method | Notes |
| --- | --- |
| Password | Asked once, then kept in your system keychain. Also answers servers that ask for the password interactively. |
| Private key file | For example `~/.ssh/id_ed25519`. If the key has a passphrase you are asked for it. Keys in OpenSSH or PEM format work. PuTTY `.ppk` keys must be exported to OpenSSH format first (PuTTYgen: Conversions > Export OpenSSH key). |
| SSH agent | Uses the keys in your running agent (`SSH_AUTH_SOCK`, or the OpenSSH agent service on Windows). Pageant is not supported. |

Servers that require two steps, such as a key followed by a password or a
one-time code, are supported: you are prompted for each step.

## Security

- Passwords and passphrases are stored in the system keychain through VS Code's
  secret storage, never in settings. A saved password is tied to the
  user, host and port it was entered for.
- Host keys are checked on every connection. A new server must be confirmed
  once; if a server later presents a different key you get a warning and
  nothing is sent until you accept the new key.
- Connections can only be defined in your user settings, so a project you open
  cannot add or redirect one.

Use **SFTP: Forget Saved Password** (or right-click a connection) to remove a
stored password.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `sftpEsy.connections` | `[]` | Saved connections. Edited for you by the Add and Edit commands. |
| `sftpEsy.hostKeyChecking` | `ask` | `ask` confirms each new server. `accept-new` trusts new servers automatically; a changed key still needs confirmation. |
| `sftpEsy.savePasswords` | `true` | Keep passwords and passphrases in the keychain after a successful login. |
| `sftpEsy.connectTimeout` | `20` | Seconds to wait for the server while connecting. |
| `sftpEsy.keepaliveInterval` | `30` | Seconds between keepalive messages. `0` turns them off. |
| `sftpEsy.showHiddenFiles` | `true` | Show dot files in the SFTP view. |

A connection in `settings.json` looks like this:

```json
"sftpEsy.connections": [
  {
    "name": "Production",
    "host": "example.com",
    "port": 22,
    "username": "deploy",
    "authMethod": "privateKey",
    "privateKeyPath": "~/.ssh/id_ed25519",
    "remotePath": "/var/www"
  }
]
```

`authMethod` is `password`, `privateKey` or `agent`. `remotePath` is optional;
without it the view starts in your home folder.

## Good to know

- SFTP has no change notifications. If files change on the server outside VS
  Code, use **Refresh** in the SFTP view. When you save a file that was changed
  on the server in the meantime, VS Code warns you before overwriting it.
- Search across files does not cover remote folders.
- Editor saves write directly into the remote file, as most editors do. If the
  connection drops in the middle of a save, VS Code reports it and keeps your
  unsaved text so you can save again.
- On Linux, saved passwords rely on a system keyring (GNOME Keyring or
  KWallet), as in other VS Code extensions. Ubuntu Desktop includes one.
- On Windows, remote files whose names Windows cannot hold (containing `:` or
  `?`, for example) are skipped when downloading and listed afterwards. Names
  containing a backslash are not shown.
- If something does not work, **SFTP: Show Log** has the details.

## Development

```sh
npm install
npm run build              # bundle to dist/ (press F5 in VS Code to try it)
npm run test:unit          # connection and transfer tests against a local server
npm run test:integration   # runs the extension inside VS Code
npm run package            # produce sftp-esy-<version>.vsix
```

The tests start a local SSH server and use the OpenSSH `sftp-server` binary
that ships with macOS and most Linux distributions; they are skipped where it
is missing. `test:integration` downloads a copy of VS Code on first use; set
`VSCODE_TEST_EXECUTABLE` to the path of an installed VS Code to use that
instead.

Install the packaged extension with **Extensions: Install from VSIX…** in VS
Code, or `code --install-extension sftp-esy-<version>.vsix`.

## License

[MIT](LICENSE)

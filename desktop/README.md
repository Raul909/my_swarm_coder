# Swarm IDE — desktop app

A native window for Swarm IDE, written with PySide6 / Qt Widgets, for macOS and Windows.
It runs the same server as `npm run dev` and speaks the same API, so chat, Claude Code,
the terminal, files, usage and API keys all behave as they do in the browser. The
difference is that nothing needs installing first: the installed app carries the server,
its dependencies, a Node.js runtime and the embedding model.

| View | What it does |
|---|---|
| **Chat** | Simple (one model, fastest answer) or Multi-agent. Streams the answer with its thinking, then shows exact input/output tokens, time to first token, speed and the model used. |
| **Claude Code** | Your own Claude Code working in the project. Every tool call appears as a card with its diff or output, and each turn shows its exact cost. Sessions resume. You can run several Claude accounts and switch between them mid-session without losing the conversation (or turn on auto-switch for when one hits its limit). History lists sessions started in a terminal, too. |
| **Files** | The project tree, plus an editor with line numbers, syntax colouring and auto-indent. Saves go through the server, which keeps every path inside the project. |
| **Usage** | Tokens over time (input vs output), by provider, mode and model, the size distribution of prompts, latency percentiles, Claude subscription windows, and every recent request. |
| **API keys** | Paste, test (free) and save keys for every provider. Signed in, keys go to your account, encrypted with your password, and load whenever you sign in. |
| **Terminal** | A real shell (zsh, bash, PowerShell or cmd) on a PTY, or Claude Code's own interactive interface, in the project folder. |

## Install

Download the latest build from the repository's
[Releases](https://github.com/Raul909/my_swarm_coder/releases/latest) page (test builds
are also kept as the **Build and release** workflow's artifacts):

- **macOS 13 or later, Apple Silicon**: `Swarm-IDE-<version>-macOS-arm64.dmg`. Open it
  and drag **Swarm IDE** to Applications. The app is signed ad hoc, not with an Apple
  Developer ID, so the first launch needs **right-click → Open → Open**, or
  `xattr -dr com.apple.quarantine "/Applications/Swarm IDE.app"`.
- **Windows 10 (1809) or 11, x64**: `Swarm-IDE-<version>-Windows-x64-Setup.exe`. It
  installs for your user only (`%LOCALAPPDATA%\Programs\Swarm IDE`, no administrator
  needed; its first page offers all users instead), adds a Start menu entry, and
  uninstalls from **Settings → Apps**. For a portable copy, take
  `Swarm-IDE-<version>-Windows-x64.zip`, unzip it anywhere and run `Swarm IDE.exe`.
  SmartScreen may ask once (**More info → Run anyway**) because the build is not
  code-signed.

To upgrade, install the new version over the old one; the installer replaces the old
files and leaves your data alone. Each release lists the SHA-256 checksum of every file
in `SHA256SUMS.txt`.

An installed app keeps its state per user, never inside the app itself:

- macOS: `~/Library/Application Support/LaunchPixel/Swarm IDE`
- Windows: `%APPDATA%\LaunchPixel\Swarm IDE`

That folder holds projects, chats, the usage ledger, accounts (encrypted key vaults), a
`.env` for keys saved without an account, and `.swarm/logs/server.log`. The **Help** menu
opens both the folder and the log.

## Run from a checkout

```bash
npm install                      # the server's dependencies (once)
npm run desktop                  # creates desktop/.venv on first run, then opens the app
```

From a checkout, the app shares state and keys with `npm run dev`. To use an existing
server instead of starting one, pass `python3 desktop/dev.py --server http://127.0.0.1:3000`.
`--diagnose` prints where the app finds its server, Node.js, data folder and keychain.

## Accounts and keys

- **Without an account**, a key you save goes into the `.env` file on this computer, the
  same file `npm run dev` reads.
- **With an account** (**Account → Create account**), keys you save are encrypted with a
  key derived from your password (scrypt, then AES-256-GCM) and stored in your account.
  Signing in loads them; signing out unloads them. If this computer already has keys in
  `.env`, creating an account offers to copy them in.
- **Keep me signed in** stores the session token in the macOS Keychain or the Windows
  Credential Manager; the app never writes it to a file.
- Accounts are local to the computer running the server. They do not sync between
  machines.

## Claude accounts

Claude Code signs in per config folder. Each account you add in the **Claude Code** view
gets its own folder (`~/.claude-<name>`) and a sign-in terminal. Pick an account in a
session's header to run the next turn on it: the transcript is carried over to that
account first, so Claude keeps the full context. With **Auto-switch** on, a session that
hits one account's usage limit continues on the next signed-in account by itself.

## Phone access

**Account → Connect a phone…** lets phones on the same network send tasks to this
computer, with the Swarm Dispatch app ([mobile/README.md](../mobile/README.md)) or a
phone's browser.

- Turning it on restarts the server listening on every network interface, on a fixed port
  (3000, or the one used before), so a paired phone keeps working across launches. Off,
  the server listens on this computer only, on a new port each launch. Turning it on or
  off ends open terminals and running Claude Code turns.
- The window shows the address and a QR code for it, and the status bar shows the
  address while phone access is on.
- Phones have to sign in, and accounts are made on this computer: the window offers to
  create one if there is none.
- It checks that the address answers. If not, a firewall is blocking the server; the
  window says where to allow it. macOS asks once whether “node” may accept incoming
  connections: choose **Allow**.

## Keyboard

| | macOS | Windows |
|---|---|---|
| Chat / Claude Code / Files / Usage / Keys | ⌘1 … ⌘5 | Ctrl+1 … Ctrl+5 |
| Toggle terminal | ⌃\` | Ctrl+\` |
| New chat · New Claude session · New terminal | ⌘N · ⇧⌘N · ⌘T | Ctrl+N · Ctrl+Shift+N · Ctrl+T |
| Open folder · Save | ⌘O · ⌘S | Ctrl+O · Ctrl+S |
| Send · newline · stop | Enter · ⇧Enter · Esc | Enter · Shift+Enter · Esc |

While the terminal has focus, Control-key combinations go to the shell (Ctrl+R, Ctrl+N,
…), not to the menus.

## Apple Silicon

- The build is native arm64: Python, Qt and Node all run without Rosetta.
- Background work (indexing, embeddings) runs on the efficiency cores via the server's
  QoS clamps. Low Power Mode, memory pressure and thermal state are reflected in the
  status bar, and local generation pauses in favour of hosted providers when the machine
  is constrained.
- The window stops polling while it is minimised or the dashboard is hidden, so an idle
  app lets the Mac idle.
- The embedding model ships inside the app: indexing works offline from the first run,
  with no 33 MB download.

## Build

```bash
npm run desktop:build            # = python3 desktop/dev.py --build
```

The build stages the server with production dependencies only (and drops other
platforms' native binaries), downloads the newest Node.js LTS from nodejs.org, checks it
against the published SHA-256, bundles the embedding model, and packages everything
with PyInstaller. Output goes to `desktop/dist/`: a `.app` and `.dmg` on macOS; on
Windows a folder, a portable `.zip` and, when [Inno Setup 6](https://jrsoftware.org/isdl.php)
is installed (`winget install JRSoftware.InnoSetup`), the `-Setup.exe` installer
(`packaging/windows/swarm-ide.iss`). Options: `--node <version>`, `--skip-model`,
`--no-package`.

Builds are per-platform: build on a Mac for macOS and on Windows for Windows. CI does
both (`.github/workflows/release.yml`): it runs both tests below around the build, and
on a `vX.Y.Z` tag publishes the GitHub release. See
[Releases and versioning](../docs/development.md#releases-and-versioning).

## Test

```bash
QT_QPA_PLATFORM=offscreen desktop/.venv/bin/python desktop/tests/smoke.py [--server URL] [--chat] [--account]
QT_QPA_PLATFORM=offscreen desktop/.venv/bin/python desktop/tests/packaged.py [--app PATH]
```

`smoke.py` drives the app from source through every view:

- opens a throwaway project;
- edits and saves a file;
- runs a command in a terminal and checks it ran in the project folder;
- loads usage, keys and Claude Code;
- with `--chat`, sends one message;
- with `--account`, creates an account in the server's data, saves a key from the UI,
  signs out and back in, and checks that the key follows the account.

Without `--server` it starts its own server, exactly as the installed app does, and
checks that the server stops with the app. Set `SWARM_DATA_DIR` to keep the test's state
out of your checkout.

`packaged.py` checks a build the way a user gets it. On macOS it mounts the newest
`.dmg` in `desktop/dist/` read-only and runs the app from it; on Windows it installs the
newest `-Setup.exe` silently, runs the installed app, then uninstalls it and checks
nothing is left behind (`--app` tests a `.app` or app folder directly instead). The app
must start its own bundled server and Node.js, render every view and quit cleanly, and
its server must stop with it.

## Known limits

- No Apple notarization and no Windows code signing yet. See *Install* for the one-time
  prompts.
- No automatic updates: new versions are downloaded from Releases.
- Intel Macs are not built by CI. `npm run desktop:build` on an Intel Mac produces an
  x64 build.
- Accounts live with the server on one computer; there is no cloud sync.

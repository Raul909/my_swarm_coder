# Swarm IDE — desktop app

Swarm IDE for macOS and Windows: the same workbench as the browser, in a window of its
own. The window is the operating system's web view (WebKit on macOS, WebView2 on
Windows), so no browser engine is bundled; a small Python shell (pywebview) starts the
server and adds what a browser tab cannot do. Nothing needs installing first: the app
carries the server, its dependencies, a Node.js runtime and the embedding model.

What the desktop app adds to the workbench:

- a native folder chooser for **Open folder**;
- **Account → Connect a Phone…** (phone access, below);
- menus for every page, **Help → Open Data Folder** and **Open Server Log**;
- the server starts and stops with the window, and keeps one address between launches,
  so the page remembers its theme and layout.

## Install

Download the latest build from the repository's
[Releases](https://github.com/Raul909/my_swarm_coder/releases/latest) page (test builds
are also kept as the **Build and release** workflow's artifacts):

- **macOS 13 or later, Apple Silicon**: `Swarm-IDE-<version>-macOS-arm64.dmg`. Open it
  and drag **Swarm IDE** to Applications. The app is signed ad hoc, not with an Apple
  Developer ID, so macOS stops the first launch. Open it once, close the warning, and click
  **System Settings → Privacy & Security → Open Anyway**. On macOS 13 and 14,
  **right-click → Open → Open** does the same, and in a terminal, on any version,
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
`--diagnose` prints where the app finds its server, Node.js and data folder.

## Accounts and keys

- **Without an account**, a key you save goes into the `.env` file on this computer, the
  same file `npm run dev` reads.
- **With an account** (**Settings → Swarm account**), keys you save are encrypted with a
  key derived from your password (scrypt, then AES-256-GCM) and stored in your account.
  Signing in loads them; signing out unloads them. If this computer already has keys in
  `.env`, creating an account offers to copy them in.
- **Keep me signed in** keeps the session in the app's own web storage, in the data folder.
- Accounts are local to the computer running the server. They do not sync between
  machines.

## Claude accounts

Claude Code signs in per config folder. Each account you add under **Settings → Claude
accounts** gets its own folder (`~/.claude-<name>`) and a sign-in terminal. In a
conversation, pick the account in the header: the next Claude Code turn runs on it, with
the transcript carried over first, so Claude keeps the full context. With
**Auto-switch** on, a conversation that hits one account's usage limit continues on the
next signed-in account by itself.

## Phone access

**Account → Connect a Phone…** (or **Settings → Phone**) lets phones on the same network
send tasks to this computer, with the Swarm Dispatch app
([mobile/README.md](../mobile/README.md)) or a phone's browser.

- Turning it on restarts the server listening on every network interface, on the port it
  always uses, so a paired phone keeps working across launches and the window comes back as
  it was. Turning it on or off ends open terminals and running agent turns.
- The page shows the address and a QR code for it, and says when a phone has got through.
- Phones have to sign in, and accounts are made on this computer: the page offers to
  create one if there is none.
- If none gets through, a firewall is usually in the way, and the page says where to allow
  the server. On a Mac it can tell for sure, and says so. The Mac's firewall lets signed
  programs in by default, and the app's Node.js keeps its publisher's signature for that.
  Windows asks the first time: allow **Node.js JavaScript Runtime** for private *and* public
  networks, because Windows counts a new Wi-Fi as public.
- Updating from 1.x: turn phone access on again once; the setting moved with the new
  window.

## Keyboard

| | macOS | Windows |
|---|---|---|
| Chat / Files / Usage · Settings | ⌘1 ⌘2 ⌘3 · ⌘, | Ctrl+1 Ctrl+2 Ctrl+3 · Ctrl+, |
| New conversation · Toggle sidebar | ⌘N · ⌘B | Ctrl+N · Ctrl+B |
| Toggle terminal | ⌃\` | Ctrl+\` |
| Save a file | ⌘S | Ctrl+S |
| Send · newline · stop | Enter · ⇧Enter · Esc | Enter · Shift+Enter · Esc |

## Apple Silicon

- The build is native arm64: Python, WebKit and Node all run without Rosetta.
- The window is macOS's own WebKit, shared with the system, rather than a private copy
  of Chromium.
- Helper processes (code you run, swarm sessions) are clamped to the efficiency cores.
  Reading your code (indexing and embeddings) runs inside the server, limited to as many
  threads as the resource preset allows: Battery saver 1, Balanced 3, Performance 5 on
  a 4P + 6E Mac. Low Power Mode, memory pressure and thermal state are reflected in the
  status bar, and local generation pauses in favour of hosted providers when the machine
  is constrained.
- The embedding model ships inside the app: indexing works offline from the first run.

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
desktop/.venv/bin/python desktop/tests/smoke.py [--server URL]
desktop/.venv/bin/python desktop/tests/packaged.py [--app PATH]
```

Both run the app in its self-test mode: it opens the workbench in the system web view,
visits every page, checks each one drew, that the page can reach the desktop bridge and
that nothing threw. It turns phone access on, checks that the page shows the address and a
QR code and that a phone could get in, but not without signing in, and turns it off again.
Then it quits and writes its results. The workbench itself is tested in depth by
`npm run ui:check`.

`smoke.py` runs the app from source. Without `--server` it starts its own server on a
throwaway data folder, exactly as the installed app does.

`packaged.py` checks a build the way a user gets it. On macOS it mounts the newest
`.dmg` in `desktop/dist/` read-only and runs the app from it; on Windows it installs the
newest `-Setup.exe` silently, runs the installed app, then uninstalls it and checks
nothing is left behind (`--app` tests a `.app` or app folder directly instead). The app
must start its own bundled server and Node.js, pass its self-test and quit cleanly, and
its server must stop with it.

## Known limits

- No Apple notarization and no Windows code signing yet. See *Install* for the one-time
  prompts.
- Windows uses the Microsoft Edge WebView2 Runtime for its window. Windows 11 and
  up-to-date Windows 10 already have it; otherwise install it from
  https://developer.microsoft.com/microsoft-edge/webview2/.
- No automatic updates: new versions are downloaded from Releases.
- Intel Macs are not built by CI. `npm run desktop:build` on an Intel Mac produces an
  x64 build.
- Accounts live with the server on one computer; there is no cloud sync.

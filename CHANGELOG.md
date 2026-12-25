# Changelog

Every release of Swarm IDE, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html): a major version for changes
that break existing setups, a minor version for new features, a patch for fixes.

Add entries under **Unreleased** as you work; `npm version` turns that section into the
next release (see [Releases and versioning](docs/development.md#releases-and-versioning)).

## [Unreleased]

### Added

- The full text of the MIT license, in `LICENSE`. Before, only the README named the license.

## [1.5.0] - 2026-12-26

### Added

- **Extensions from almost anywhere.** **Add…** on the Extensions page takes a repository
  (`owner/repo` or its address), one folder of it, an install command copied from an
  agent's README, the page of a VS Code theme, a folder, or a `.vsix` or `.zip` file. Swarm
  shows what is in it and what it would run, and installs exactly that copy.
- **Skills made for one agent work for all of them.** Any collection of `SKILL.md` files, a
  Claude Code plugin or a Gemini CLI extension can be added, and every agent in Swarm can
  follow its skills.
- **GitHub Copilot CLI and Factory Droid** in the extension catalog.
- **Agents are set up from where you pick them.** Choosing one that is not installed types
  its install command into a terminal for you to run, and picks the agent once it is there.
  One that needs a key or a sign-in takes you to it.
- For extension authors: `argsPlan`, `argsFull`, `argsFolder` and `signIn`
  ([docs](docs/extensions.md#agents)).

### Changed

- **One conversation for every AI.** Auto, Multi-agent and all coding agents answer in the
  same conversation. Change who answers at any message, and it knows what was said before.
  Chats from earlier versions are in the same list and can be continued.
- **Answers do not depend on the page.** Close it, reload it or lose the connection: the
  work goes on, and is there, whole, when you come back.
- **Multi-agent answers with the agents' own work.** Every agent now gets the request, the
  conversation, the matching code of the project, the chosen skills and the finished parts
  it builds on. The answer contains the agents' code as they wrote it, not a retelling. One
  card shows who did what, with which model, for how long, and what the review said.
- **The phone has the computer's conversations.** Ask any agent in any of your project
  folders, and go on on either side. The app can be closed while the computer works. Tasks
  that 1.4.0 listed only on the phone are no longer shown.

### Fixed

- **Pairing a phone: the QR code is back.** With phone access on, Settings → Phone was
  empty in the Mac and Windows apps: no code, no address, and no way to turn it off again.
  The page now also says when a phone has got through, and on a Mac when the firewall keeps
  phones out.
- Phone app: the tabs were under Android's own buttons, Back closed the app, a follow-up did
  not know the earlier messages, an answer was lost when the app was left, and the start
  screen and the lists of choices were white.
- Turning phone access on or off made the desktop app forget the open project, the chosen
  agent and its layout.
- With a file open beside it, the conversation's title bar and the line under the message box
  wrapped and could not be read.
- Opening the terminal or making the window lower hid the end of the answer you were reading.
- With **Plan only**, Qwen Code could change files. Goose failed when a message began with a
  dash.
- Windows: skills had no names.
- The search for VS Code themes also listed icon themes, which cannot be used.
- Deleting a conversation while an agent works in it left the end of the answer on disk.
- Mac: the firewall can let phones in without asking, because the app's Node.js keeps its
  publisher's signature.

### Security

- Tasks sent through the dispatch API are listed only for the account that sent them.

## [1.4.0] - 2026-12-17

### Added

- **A pasted API key stays on your computer.** Sending a message that holds a key used to
  hand it to a model and keep it in the conversation. Swarm now stops the message, says
  what it found, and offers to put the key in the right box under Settings → API keys.
  The phone app and coding agents are covered too, and keys in older conversations are
  blanked out before a conversation is sent on.
- **An easier start.** Without a key, the first message leads straight to the Groq box
  with a link to a free key. An empty conversation suggests questions that work right
  away, with other ones once a project is open. Auto, Multi-agent and "Best model for the
  task" explain themselves when you point at them, and a one-word message gets a short
  explanation and a question back.
- **A folder list to click through** when you open a folder in a browser on Windows or
  Linux, with your drives on Windows. Before, the path had to be typed.

### Changed

- **Projects are read more completely.** The files that say most about a project come
  first, Windows and .NET files are included, files that changed are read again before an
  answer, and Swarm says how many files it read. Opening a folder no longer waits for it.
- **Files and open editors follow the disk.** Files made or changed by a terminal, an
  agent, Git or another editor appear by themselves. Text you have not saved is never
  replaced.
- The first message no longer waits for the search model to download.

### Fixed

- Answers were told that the project was Swarm's own folder, and not which project was open.
- `.env` files and private keys in a project could reach a model through code search. They
  are no longer read, and are removed from existing indexes.
- The same folder could be opened as several projects. Each folder is now one project,
  however its path is written (letter case, links, a trailing slash, quotes, `~`).
- A folder that cannot be read says why, including when macOS privacy settings block it.
- Windows: Claude Code, Codex, Gemini CLI and other agents installed with npm, pnpm or
  Yarn failed to start. OneDrive folders looked empty. Show in File Explorer opened the
  wrong folder for paths with spaces. File names that Windows does not allow are refused.
- Saving a file kept neither its Windows line endings nor its text encoding (UTF-16,
  Windows-1252). A binary or very large file says so instead of opening as garbage.
- `README.md` can be renamed to `readme.md`, and Cancel in the folder dialog means cancel.
- With no internet, a rate limit or a refused key, Swarm says which it is and how long to
  wait, in well under a second, instead of "add an API key". Being offline no longer puts
  your keys on hold, and stopping an answer no longer locks a provider out.
- Unsaved edits, terminals and agent turns survive switching files and conversations, and
  projects, settings and conversations survive a crash while they are being saved.
- A provider that drops the connection mid-answer is noticed, and the next one takes over.
- The phone page works without fonts and icons from the internet.
- `npm install` no longer warns about install scripts.

### Security

- Each project, session and conversation is visible only to the account that owns it.
- The desktop app's server accepts only the app itself, through a one-time launch link.
- Coding agents no longer inherit every environment variable, and installing an extension
  that runs commands shows them and asks first.
- Sign-in attempts are limited, pages send a Content-Security-Policy, and dependencies
  with known problems were updated. See [SECURITY.md](SECURITY.md).

## [1.3.0] - 2026-12-01

### Added

- **Extensions.** A new Extensions page in the sidebar (⌘4 or ⇧⌘X, and View → Extensions
  in the desktop app) to find, install, disable and uninstall add-ons, as in VS Code,
  Antigravity or Sublime Text. An extension adds color themes, coding agents, skills or
  tools, and they appear where the built-in ones do. The catalog that ships with Swarm
  has Dracula, Nord, Monokai, GitHub, One Dark, Tokyo Night, Catppuccin and Gruvbox
  themes, the Aider, Goose and Qwen Code agents, a Starter Skills pack, and Storybook,
  JupyterLab and Prisma Studio tools. Extensions also install from a folder, a Git
  repository or a `.vsix` file. VS Code color themes are converted when they are
  installed, and **VS Code themes** searches Open VSX for more. See
  [docs/extensions.md](docs/extensions.md).
- **Themes and appearance.** Settings → Appearance has a theme gallery (Swarm Dark and
  Light, Solarized Dark and Light, High Contrast, and any installed theme). The theme
  can follow the system's light or dark mode, with one theme for each. It also sets the
  conversation's text size and can reduce motion. The theme colors the editor, code in
  answers and the terminal too. The title-bar button opens a list of themes.
- **Editor & files settings.** Editor font, size, tab size, spaces or tabs, line
  wrapping, line numbers, current-line highlight and auto-save; the terminal's font size
  and cursor; what the file explorer shows. A search box finds any setting. Preferences
  are kept by the server, so the desktop app and a browser use the same ones.
- **Folder details.** With no file open, the Files page shows the open folder: breadcrumbs,
  every entry with its kind, size and date (sortable), totals for everything inside it,
  a breakdown by kind and its largest files. Any file or folder has Properties (location,
  size, lines, created, modified, permissions). The explorer has a box to find a file by
  name, right-click menus, Copy relative path, Show in Finder / File Explorer, Collapse
  all, arrow-key navigation and file icons tinted by language. The editor bar shows the
  language, line count and cursor position.

### Changed

- **The file explorer shows the whole project.** It loads each folder when you open it,
  so folders at any depth can be opened; before, anything deeper than four levels showed
  up empty. Hidden files and folders (`.github`, `.env`, `.claude`) are shown, and
  generated folders (`node_modules`, `dist`, `.venv`) are shown dimmed. `.git` and
  `.DS_Store` are never listed. Settings → Editor & files changes what is shown.

### Fixed

- A long project name no longer pushes the explorer's buttons out of view.

## [1.2.0] - 2026-11-30

### Added

- **Every coding agent in one conversation.** Besides Claude Code, Swarm can run
  OpenCode, Gemini CLI, Codex and any agent you add by command (with `{prompt}`,
  `{cwd}` and `{model}` placeholders), in your project folder, with tool calls and
  usage streamed as they happen. A conversation can move from one agent to another
  without losing context: an agent that can resume its own session does, and any other
  agent is given the conversation so far. Claude Code turns still go through your
  Claude accounts, so account switching and auto-switch keep working. Gemini CLI is
  given your saved Gemini API key, because Google no longer accepts individual Google
  sign-ins for it.
- **Skills.** Swarm finds `SKILL.md` skills where they already live (`~/.claude/skills`,
  a project's `.claude/skills` and `.agents/skills`, folders you add) and lets you
  create your own. Skills you enable are followed by whichever agent runs the turn.
- **A simpler workbench.** A labelled sidebar with four pages (Chat, Files, Usage,
  Settings) replaces the icon-only activity bar, whose icons each changed a different part
  of the screen. There is one conversation screen: the picker in the composer says who
  answers (Auto, Multi-agent, or a coding agent), and switching mid-conversation carries
  the conversation along in either direction. API keys, Claude accounts, coding agents,
  skills, tools, resources and the Swarm account are all under Settings. Agent turns show
  each step as it happens, who answered, and exact tokens and cost where the agent
  reports them.
- **Phone pairing in the workbench.** Settings → Phone (and Account → Connect a Phone… in
  the desktop app) shows the address and QR code and turns phone access on or off.
- **Tools.** Add other apps you use next to your agents, such as Open Design, by name
  and address, optionally with the command that starts them; Swarm starts, stops and
  opens them for you.

### Changed

- **Routing picks the model for the task, not just the fastest provider.** Each request
  is profiled for what kind of work it is (code, reasoning, planning, writing, general)
  and how hard it is, and every model on every healthy provider competes on fit: an easy
  request goes to a fast small model, a hard one to the strongest model in reach.
  Health, observed latency, quota and circuit state still gate the choice and break
  ties. Before, the router chose a provider by health and latency and then took
  whichever model there matched a keyword ("write an email" counted as code), so a
  production-grade request and a one-liner were routed the same way. Measured on this
  machine: "hi" and a one-line function go to Groq's 20B model; a production endpoint
  with auth goes to NVIDIA's Nemotron Ultra 550B (1.15 s to first token). Long
  conversations skip models whose context window they would overflow. The decision log
  (`/api/routing`) says why each model won.
- **Multi-agent runs give each role a model suited to its job.** The planner, critic and
  aggregator get strong planning and reasoning models, coding sub-tasks a strong coder,
  research a fast model; Fast mode uses fast models throughout. Before, every role took
  the first reachable provider in a fixed list.

- **The desktop app is the workbench in the system web view.** It used to be a separate
  Qt Widgets app that re-implemented every screen; now the window is macOS's WebKit or
  Windows' WebView2 showing the same workbench as the browser, with a native folder
  chooser, menus for every page and phone pairing. No browser engine is bundled. The
  Mac disk image went from 134 MB to 123 MB; measured idle on an M5 with the workbench
  open, everything it runs (window, web view helpers and server) uses about 410 MB of
  memory and about 1% of one core. Data stays where 1.x kept it. Phone access needs
  turning on again once after updating. Windows needs the WebView2 Runtime, which
  Windows 11 and up-to-date Windows 10 have.
- **Open a folder from the sidebar.** The folder picker moved from the title bar to the
  top of the sidebar, opens the folder chooser straight away when there is nothing to
  pick from yet, and the placeholder "Conversation · No project" row is gone.

### Fixed

- **Multi-agent runs no longer fall over when one agent fails.** A failing agent used
  to reject the whole pipeline and leave its timer running; now its task is recorded as
  failed, the others carry on, and the answer notes what is missing (or says plainly
  that every agent failed, instead of "aggregating" error messages).
- **Dependent sub-tasks see what they depend on.** A coding task that depends on
  another coding task now receives its output; only research findings were passed on.
- **Sub-tasks start as soon as their inputs are ready**, within the Mac's concurrency
  budget, instead of waiting for a whole batch to finish.
- **Closing the tab stops a multi-agent run**, so it no longer spends tokens on an
  answer nobody will read.
- Failure detection no longer mistakes an answer that mentions "failed:" for an error,
  and the pipeline history is bounded.
- **Resource presets do what they say.** Reading a folder used every core whatever the
  preset: ONNX Runtime ignores thread limits for models loaded from memory, which is how
  the embedding library loads them. The model now loads from a file with the preset's
  limit, measured on an M5: Battery saver 1 core (was 4.7), Balanced 2.9, Performance 4.7.
- **Memory and CPU states no longer flap.** Under Battery saver, free memory wandering
  around its 30% line flipped the state every 5-20 seconds, switching local models and
  background work on and off. Getting better now needs a clear margin held for 20
  seconds; getting worse still applies at once.
- **The machine is described correctly everywhere.** Settings shows the chip, memory and
  the real performance / efficiency split on Apple Silicon (e.g. Apple M5, 16 GB, 4P + 6E),
  and plain cores elsewhere instead of an invented efficiency split. On Windows the
  governor now reads real free memory instead of reporting 100%.
- **Tests no longer touch your settings.** The settings, compression, Mac and governor
  checks ran against the real settings file; one run left a chosen preset relabelled
  "custom", and a Battery saver made the compression check fail. They use throwaway data
  now.
- **A port shared with another app is pointed out.** If another app listens on the same
  port on IPv6, browsers opening `localhost` reach it instead of Swarm; the server says so
  at start-up and prints the `127.0.0.1` address it really uses.
- **Answers keep their stats.** In a project, every finished answer was re-drawn from the
  stored history, which dropped its time to first token and speed.
- On a phone-width window the sidebar is a drawer, also when a window is narrowed.

## [1.1.0] - 2026-10-04

### Added

- **Swarm Dispatch, the phone app** (`mobile/`, Flutter). Pairs with Swarm IDE on your
  computer by QR code or address, remembers recent computers, and shows that computer's
  own phone page, with clear errors when it cannot be reached. Android: an APK on each
  release (64-bit, Android 7+), signed with the project's key so later versions install
  over it. iPhone: built from source with Xcode for now; installing an iOS app needs
  Apple signing.
- **Connect a phone** (desktop app: Account → Connect a phone…). Lets phones on the same
  network reach the app's server on a fixed port, shows the address and a QR code, warns
  when there is no account yet (phones must sign in), and checks whether a firewall is
  blocking the server. Before, the desktop app listened on this computer only, on a new
  port every launch, so no phone could reach it.
- `npm run mobile:check` drives the mobile page the way a phone does (sign-in, both
  send modes, every tab), with throwaway data and nobody's API keys or Claude plan.

### Changed

- The README is now a short overview with diagrams of the architecture and of how a
  request survives failures; the details moved, unchanged, to `docs/`.
- The release workflow is now **Build and release** (`release.yml`). It also builds and
  tests the phone app (Android end to end on an emulator, iOS compiled), and a release
  waits for every job.

### Fixed

- **Mobile dispatch could not send.** Since August every message from a phone failed:
  the page called helper functions an earlier change had deleted, then stayed
  "generating" for good. Sending works again in both modes, and a failed request now
  ends the task with the server's reason instead of spinning.

## [1.0.0] - 2026-10-04

The first release, and the first with desktop apps to download.

### Added

- **Desktop app for macOS and Windows.** A native PySide6 / Qt Widgets app that carries
  its own server, Node.js runtime and embedding model, so nothing else needs installing.
  macOS (Apple Silicon) ships as a `.dmg`; Windows (x64) as an installer and a portable
  `.zip`.
- **Workbench**, in dark and light themes: chat, Claude Code, files and editor, terminal,
  usage and API keys. Every answer shows exact input and output tokens (estimates are
  marked), time to first token, speed, cost and the model that served it.
- **Usage dashboard**: tokens over time; by provider, mode and model; prompt sizes;
  latency percentiles; Claude's 5-hour and 7-day windows; and a row for every request.
- **Claude Code, built in**: tool calls appear as they happen, each turn reports its exact
  cost, and sessions resume. Several Claude accounts, switchable mid-session without
  losing context, with optional auto-switch when one reaches its limit.
- **A real terminal** (a PTY over WebSocket) that also runs Claude Code's own interface.
- **Accounts**: API keys saved while signed in are encrypted with your password (scrypt,
  then AES-256-GCM) and load whenever you sign in.
- **One gateway for every chat call**: failover is scoped to what failed (the model, the
  key or the provider), and model lists come live from each provider.
- Scored multi-strategy routing, lossless-for-code prompt compression, the Apple Silicon
  runtime governor, resource settings and the mobile dispatch PWA.

### Security

- The server listens on `127.0.0.1` only. `npm run dev:lan` opens it to the local
  network, and then every request from another device must sign in.
- Host and Origin checks on every request, terminal WebSockets included.

### Known limitations

- The macOS app is not notarized and the Windows app is not code-signed, so the first
  launch asks once (see [Get started](README.md#get-started)).
- There is no build for Intel Macs.
- Accounts live on one computer; they do not sync.

[Unreleased]: https://github.com/Raul909/my_swarm_coder/compare/v1.5.0...HEAD
[1.5.0]: https://github.com/Raul909/my_swarm_coder/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/Raul909/my_swarm_coder/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/Raul909/my_swarm_coder/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/Raul909/my_swarm_coder/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/Raul909/my_swarm_coder/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/Raul909/my_swarm_coder/releases/tag/v1.0.0

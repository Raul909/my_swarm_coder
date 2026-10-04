# Swarm IDE

An AI coding workbench that runs on your computer and uses every model you have access
to: hosted providers through your API keys, local models through Ollama, and Claude
through your own Claude Code login. It sends each request to the fastest healthy model,
moves on when a key, a model or a provider fails, and shows exactly what every answer
cost. Use it as a desktop app, in your browser, or from your phone.

**[Download](#download)** · [What it does](#what-it-does) · [How it works](#how-it-works) ·
[Your phone](#your-phone) · [Run from source](#run-from-source) · [Docs](#documentation) ·
[Changelog](CHANGELOG.md)

## Download

From the **[latest release](https://github.com/Raul909/my_swarm_coder/releases/latest)**:

| Device | File |
|---|---|
| Mac with Apple Silicon, macOS 13+ | `Swarm-IDE-<version>-macOS-arm64.dmg`: open it, drag Swarm IDE to Applications |
| Windows 10 (1809) or 11, x64 | `Swarm-IDE-<version>-Windows-x64-Setup.exe`, or the portable `.zip` |
| Android phone, 64-bit, Android 7+ | `Swarm-Dispatch-<version>-Android.apk` |
| iPhone | No app download yet: open the phone page in Safari, then Share → Add to Home Screen |

The desktop apps carry their own server, Node.js and embedding model, so there is nothing
else to install. They are not signed by Apple or Microsoft yet, so the first launch asks
once: on a Mac, right-click the app → **Open**; on Windows, **More info → Run anyway**.
`SHA256SUMS.txt` on each release lists every file's checksum.

## What it does

- **Every model you have, in one place.** 16 providers: hosted ones such as Groq, NVIDIA
  NIM, Gemini, OpenRouter, OpenAI, DeepSeek and Mistral; Ollama for local models; and
  Claude through your own Claude Code login. Several keys per provider take turns.
- **Answers that survive failures.** A rate-limited key, a retired model or a provider
  outage each sends the request elsewhere, and only what failed is set aside.
- **Claude Code, built in.** Tool calls stream as they happen, every turn shows its cost,
  and a session can move between several Claude accounts without losing its context.
- **The numbers behind every answer.** Exact input and output tokens, time to first token,
  speed, cost and the model used, plus a dashboard of all of it over time.
- **A workbench, not just a chat.** A real terminal, files and an editor, and chat that
  knows your project's code.
- **Your keys stay yours.** Saved to your account on your computer, encrypted with your
  password.
- **Your phone as a remote.** Pair it once with a QR code, then send tasks to your
  computer from anywhere on your network.
- **Easy on a Mac.** On Apple Silicon, background work runs on the efficiency cores and
  local models give way under memory pressure ([details](docs/apple-silicon.md)).

## How it works

```mermaid
flowchart LR
  subgraph you [You]
    direction LR
    desktop["Desktop app<br/>macOS · Windows"]
    browser["Browser workbench"]
    phone["Phone<br/>Swarm Dispatch"]
  end
  subgraph server ["Swarm IDE server, on your computer"]
    direction LR
    guard["Request guard<br/>this computer, or signed in"]
    gateway["LLM gateway<br/>routing · failover · usage"]
    tools["Claude Code · terminals<br/>files · project index"]
    data[("Accounts with encrypted keys<br/>usage ledger")]
    guard --> gateway
    guard --> tools
    data -.- gateway
  end
  subgraph models [Models]
    direction LR
    hosted["Hosted providers<br/>Groq · NIM · Gemini · OpenRouter · 10 more"]
    ollama["Ollama<br/>local models"]
    cc["Claude<br/>your own login"]
  end
  you --> server --> models
```

Everything runs on your computer. The server answers only this computer unless you turn
on phone access, and then every other device has to sign in. No client talks to a
provider directly: every chat goes through one gateway, which routes it, fails over and
records the usage. When something fails, only that thing is set aside:

```mermaid
sequenceDiagram
  participant You
  participant G as Gateway
  participant A as Provider A
  participant B as Provider B
  You->>G: prompt
  G->>A: model 1, key 1
  A-->>G: 429 rate limited
  Note over G: cool down key 1 only
  G->>A: model 1, key 2
  A-->>G: 404 model retired
  Note over G: lock out model 1 only
  G->>B: next best model
  B-->>G: streamed answer and exact usage
  G-->>You: answer · tokens · time to first token · cost · model
```

The router scores providers live on 12 factors, such as health, latency, quota and cost,
with 8 strategies to choose from. See [routing](docs/routing.md).

## Your phone

1. On your computer, in the desktop app: **Account → Connect a phone…** (from source:
   `npm run dev:lan`). It shows a QR code and an address.
2. On your phone: open **Swarm Dispatch** and scan the code (Android), or open the address
   in Safari (iPhone).
3. Sign in with your Swarm IDE account.

The phone needs to be on the same network, and Swarm IDE needs to stay open. More in
[mobile/README.md](mobile/README.md).

## Run from source

Needs Node.js 24.

```bash
npm install
npm run dev          # http://127.0.0.1:3000, then add API keys under API keys
npm run desktop      # the desktop app instead of a browser tab
npm run dev:lan      # also let phones on your network connect (they sign in)
```

Keys can also go in `.env`; see [configuration](docs/configuration.md).

## Development

### Tests

```bash
npm run check                  # 243 checks: routing, settings, runtime, streaming, accounts…
npm run ui:check               # the workbench in a real browser
npm run mobile:check           # the phone page, driven as a phone
cd mobile && flutter test      # the phone app
```

The desktop and phone apps also have end-to-end tests; CI runs them on macOS, Windows and
an Android emulator. See [testing](docs/testing.md).

### Releases and versioning

Versions follow [semantic versioning](https://semver.org), and every release is described in
[CHANGELOG.md](CHANGELOG.md) and tagged `vX.Y.Z` on `main`. To release:

```bash
# 1. As you work, describe each change under "## [Unreleased]" in CHANGELOG.md.
npm version minor          # 2. or patch / major: tests, bumps everything, commits, tags
git push --follow-tags     # 3. CI builds, tests and publishes the release
```

`package.json` holds the version; `npm version` copies it into the desktop and phone apps
and dates the changelog. The tag runs [Build and release](.github/workflows/release.yml):
it checks the tag matches the version, builds and tests the Mac, Windows and Android apps
(and compiles iOS), then publishes the release with one verified `SHA256SUMS.txt`. A tag
like `v1.2.0-beta.1` becomes a pre-release; running the workflow by hand makes a test build
without releasing anything.

### Repository

| Path | What is there |
|---|---|
| `server.js`, `server/` | The server: gateway, router, accounts, Claude Code, terminals, usage |
| `public/` | The browser workbench, and the phone page in `public/mobile/` |
| `desktop/` | The desktop app (PySide6) and its packaging · [README](desktop/README.md) |
| `mobile/` | Swarm Dispatch, the phone app (Flutter) · [README](mobile/README.md) |
| `scripts/` | The launcher, the checks, and `version.js` |
| `docs/` | The details, below |

## Security

- The server listens on `127.0.0.1` only. Phone access (or `npm run dev:lan`) opens it to
  your network, and then every request from another device must sign in. Accounts can
  only be created on the computer itself.
- Every request is checked for its Host and Origin, which blocks DNS rebinding and
  cross-site requests, terminal WebSockets included.
- The terminal and Claude Code are for this computer; from the network they need a
  signed-in session.
- API keys are only ever shown masked. Keys saved to an account are encrypted with a key
  derived from its password (scrypt, then AES-256-GCM).

## Documentation

- [Routing and prompt compression](docs/routing.md): strategies, failover, cost
- [Apple Silicon](docs/apple-silicon.md): the runtime governor, local models, resource settings
- [Configuration](docs/configuration.md): API keys, accounts, environment variables
- [HTTP API](docs/api.md)
- [Testing](docs/testing.md): what each check proves, and the numbers it measured
- [Desktop app](desktop/README.md) · [Phone app](mobile/README.md) · [Changelog](CHANGELOG.md)
- [Recovering a clone from before 10 Aug 2026](docs/recovering-old-clones.md)

## Credits

The routing design (strategies, three-layer resilience, decision headers and compression
staging) is adapted from [OmniRoute](https://github.com/diegosouzapw/OmniRoute) by Diego
Souza (MIT): a much smaller implementation for 16 providers rather than 290.

## License

MIT

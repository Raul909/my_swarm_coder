# Developing Swarm IDE

For people changing Swarm IDE itself. Using it needs none of this; see the
[README](../README.md).

## Run from source

Needs Node.js 24.

```bash
npm install
npm run dev          # http://127.0.0.1:3000
npm run desktop      # the desktop app instead of a browser tab
npm run dev:lan      # also let phones on your network connect (they sign in)
```

Keys can also go in `.env`; see [configuration](configuration.md).

**Windows: "npm.ps1 cannot be loaded because running scripts is disabled on this system".**
PowerShell blocks npm's script. Allow scripts in this window only, then run the commands
again:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

Or use Command Prompt, or type `npm.cmd` instead of `npm`.

## Tests

```bash
npm run check                  # routing, task routing, multi-agent, agents/skills/tools,
                               # settings, runtime, streaming, accounts…
npm run ui:check               # the workbench in a real browser
npm run mobile:check           # the phone page, driven as a phone
cd mobile && flutter test      # the phone app
```

`ui:check` changes resource settings and resets them, so point it at a server with
throwaway data: `SWARM_DATA_DIR=$(mktemp -d) PORT=3999 npm start`, then
`npm run ui:check`. Set `CHROMIUM_PATH` if your cached Playwright browser is a
different build from the one the installed Playwright expects.

The desktop and phone apps also have end-to-end tests; CI runs them on macOS, Windows and
an Android emulator. See [testing](testing.md).

## Releases and versioning

Versions follow [semantic versioning](https://semver.org), and every release is described
in [CHANGELOG.md](../CHANGELOG.md) and tagged `vX.Y.Z` on `main`. To release:

```bash
# 1. As you work, describe each change under "## [Unreleased]" in CHANGELOG.md.
npm version minor          # 2. or patch / major: tests, bumps everything, commits, tags
git push --follow-tags     # 3. CI builds, tests and publishes the release
```

`package.json` holds the version; `npm version` copies it into the desktop and phone apps
and dates the changelog. The tag runs the **Build and release** workflow: it checks the
tag matches the version, builds and tests the Mac, Windows and Android apps (and compiles
iOS), then publishes the release with one verified `SHA256SUMS.txt`. A tag like
`v1.2.0-beta.1` becomes a pre-release; running the workflow by hand makes a test build
without releasing anything.

## Repository

| Path | What is there |
|---|---|
| `server.js`, `server/` | The server: gateway, router, agents, accounts, terminals, usage |
| `server/extensions/` | Extensions, and the catalog that ships with Swarm · [docs](extensions.md) |
| `public/` | The workbench, and the phone page in `public/mobile/` |
| `desktop/` | The desktop app and its packaging · [README](../desktop/README.md) |
| `mobile/` | Swarm Dispatch, the phone app (Flutter) · [README](../mobile/README.md) |
| `scripts/` | The launcher, the checks, and `version.js` |
| `docs/` | The details |

## More

- [Routing and prompt compression](routing.md)
- [Apple Silicon](apple-silicon.md)
- [Configuration](configuration.md)
- [HTTP API](api.md)
- [Testing](testing.md)
- [Recovering a clone from before 10 Aug 2026](recovering-old-clones.md)

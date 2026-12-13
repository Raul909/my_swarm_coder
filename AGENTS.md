# Swarm IDE: notes for coding agents

A local coding workbench: a Node.js server (`server.js`, `server/`), a browser UI
(`public/`), a desktop wrapper (`desktop/`) and a phone app (`mobile/`). `CLAUDE.md` is a
symlink to this file; edit this one.

## Where to look

| Need | File |
|---|---|
| Run it, run the tests, release | [docs/development.md](docs/development.md), [docs/testing.md](docs/testing.md) |
| Every HTTP route and the terminal WebSocket | [docs/api.md](docs/api.md) |
| Environment variables and settings | [docs/configuration.md](docs/configuration.md) |
| Who may call what, and what is trusted | [SECURITY.md](SECURITY.md) |
| Model routing | [docs/routing.md](docs/routing.md) |

## Rules

1. Read a file before you edit it.
2. Make the smallest change that solves the stated problem. Report anything else you
   notice; do not fix it in the same change.
3. Never open, print or commit a key file (`.env`, `.nim_keys`) or a token. The data
   folder (`.swarm/`, or `SWARM_DATA_DIR`) holds accounts and keys and stays out of git.
4. Do not browse `node_modules/` for documentation.
5. After two failed attempts at the same thing, stop and say what you think is wrong.
6. Run the checks in [docs/development.md](docs/development.md) before you call a change done.
7. No decorative emoji in the UI. No new animation or gradient unless asked.

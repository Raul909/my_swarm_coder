# HTTP API

Part of [Swarm IDE](../README.md). Every endpoint the workbench, the desktop app and the phone page use.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/chat/stream` | `POST` | Provider-routed SSE chat stream |
| `/api/moa/stream` | `POST` | Multi-Agent Mixture of Agents pipeline stream |
| `/api/dispatch` | `POST` | Queue a background coding task from mobile |
| `/api/dispatch/history` | `GET` | List dispatched tasks and execution status |
| `/api/providers/keys` | `POST` | Add a new provider key at runtime |
| `/api/providers/usage` | `GET` | Get detailed multi-account usage analytics |
| `/api/keys/health` | `GET` | Run parallel latency and auth health checks |
| `/api/runtime` | `GET` | Apple Silicon pressure, thermal, QoS and sampler cost |
| `/api/routing` | `GET` | Live provider scores, circuit states, model lockouts, recent decisions |
| `/api/routing/preview` | `POST` | Dry-run the router for a hypothetical request — no call spent |
| `/api/routing/strategy` | `POST` | Change the active routing strategy at runtime |
| `/api/settings` | `GET` | Full schema, current values, sources and presets |
| `/api/settings` | `PUT` | Change values; returns what was applied, clamped or rejected |
| `/api/settings/preset` | `POST` | Apply `battery-saver` / `balanced` / `performance` |
| `/api/settings/reset` | `POST` | Back to machine defaults (whole config or one key) |
| `/api/ollama/residency` | `GET` | Resident models + the command to run Ollama correctly |
| `/api/auth/status` · `/register` · `/login` · `/logout` · `/password` | `GET` / `POST` | Accounts |
| `/api/keys` | `GET` / `POST` | Keys visible to you (masked), add one (to your account when signed in) |
| `/api/keys/:provider/:id` | `DELETE` | Remove a key (and its `.env` line, for a machine key) |
| `/api/keys/test` · `/api/keys/import` | `POST` | Check a key for free · copy this machine's keys into your account |
| `/api/models` | `GET` | Providers you can reach and their live models |
| `/api/usage/summary?range=1h…90d` | `GET` | Totals, time series, per provider/mode/model, latency, prompt sizes |
| `/api/usage/recent` · `/api/usage/live` | `GET` | Recent requests · SSE ping on every recorded call |
| `/api/terminals` | `GET` / `POST` / `DELETE` | Terminal sessions; I/O on `ws://…/ws/terminal/:id` |
| `/api/claude/sessions` | `GET` / `POST` | Claude Code sessions; `POST …/:id/messages` streams a turn |
| `/api/claude/accounts` | `GET` / `POST` / `PATCH` / `DELETE` | Claude accounts (one config folder each) |
| `/api/claude/history` | `GET` | Claude Code sessions for a folder, from every account |
| `/api/agents` | `GET` | Coding agents (Claude Code, OpenCode, Gemini CLI, Codex, your own): installed, ready, models; `?refresh=1` looks again |
| `/api/agents/custom` | `POST` / `DELETE` | Add (name, command, args with `{prompt}`) or remove your own agent |
| `/api/agents/sessions` | `GET` / `POST` / `PATCH` / `DELETE` | Agent conversations; `POST …/:id/messages` streams a turn (`agent` hands over), `…/:id/stop` |
| `/api/skills` | `GET` / `POST` / `DELETE` | `SKILL.md` skills visible to a project; create one; `…/folders` adds or removes a folder |
| `/api/tools` | `GET` / `POST` / `DELETE` | Tools (other apps by address); `…/:id/start` and `…/:id/stop` run their start command |

## Per-request headers

| Header | Direction | Purpose |
|--------|-----------|---------|
| `x-routing-strategy` | request | Override the routing strategy for this call only |
| `x-compression` | request | `off` / `lite` / `balanced` / `aggressive` |
| `X-Swarm-Decision` | response | Strategy, chosen provider/model, score, runners-up |
| `X-Swarm-Compression` | response | Engines applied, chars and approx. tokens saved |

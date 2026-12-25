# HTTP API

Part of [Swarm IDE](../README.md). Every HTTP route and WebSocket endpoint of the server at v1.5.0, taken from `server.js` and `server/routes/*.js`. This page describes what the code does today, including where it does not check its input.

Count the routes with the command in [Counting the routes](#counting-the-routes).

## Basics

The server listens on `127.0.0.1:3000` (`PORT` and `BIND_HOST` change that). Bodies are JSON (`Content-Type: application/json`, 8 MB limit) unless a route says otherwise. Most replies are `{ "success": true, ... }` or `{ "success": false, "error": "text" }`. A few routes use a different shape; each says so.

## Who may call a route

Every request first goes through the guard (`server/auth/guard.js`). The words used below:

| Word | Meaning |
|------|---------|
| public | No sign-in needed from anywhere. Only `GET /api/ping`, `GET /api/auth/status`, `POST /api/auth/login` and `POST /api/auth/register` are public. |
| session or loopback | The default for every other `/api` route. A request from this computer (socket address `127.0.0.1`, `::1` or `::ffff:127.0.0.1`) passes with no sign-in. Any other request needs a session, or it gets `401`. With `SWARM_REQUIRE_LOGIN=1`, requests from this computer need a session too. |
| loopback only | The handler itself refuses a request that is not from this computer (`403`), signed in or not. |
| loopback or session | The handler repeats the default rule. It changes nothing in the default setup. |

A session is a token in the cookie `swarm_sid` (set by login or register) or in the header `Authorization: Bearer <token>`.

## Errors that any route can return

| Status | Body | When |
|--------|------|------|
| 403 | `{ success: false, error: "Host not allowed. ..." }` | The `Host` header is not `localhost`, `127.0.0.1`, `::1`, this computer's name, one of its addresses, or an entry of `SWARM_ALLOWED_HOSTS`. |
| 403 | `{ success: false, error: "Cross-site request blocked." }` | A request that is not `GET`, `HEAD` or `OPTIONS` has an `Origin` header that is `null` or does not match the `Host`. |
| 401 | `{ success: false, code: "AUTH_REQUIRED", error }` | A route that needs a session got none. |
| 400 or 413 | Express's default error page (HTML) | The JSON body is malformed, or larger than 8 MB. There is no custom error handler. |
| 404 | Express's default page (HTML) | No such route. |

These are not repeated below. "Errors: none of its own" means only these can happen.

## Server-sent events

Routes marked SSE reply with `Content-Type: text/event-stream`. Each frame is `data: <one JSON object>` followed by a blank line. Once the stream has started, a failure arrives as a frame, not as an HTTP status.

## Counting the routes

```sh
grep -hE "^\s*(app|router)\.(get|post|put|patch|delete)\(" server.js server/routes/*.js | wc -l
```

That counts every route registered on the Express app. The WebSocket endpoint has one more `###` heading, so `grep -c '^### ' docs/api.md` prints that count plus one. Static files are not counted: `public/` is served at `/`, and eight browser libraries are served under `/vendor/<name>` (`xterm`, `xterm-fit`, `xterm-links`, `xterm-webgl`, `dompurify`, `marked`, `hljs`, `codemirror`) from `node_modules`. They need no sign-in, but the `Host` check applies.

## Health and status

### GET /api/ping

Who: public. Request: none.
Success: `200 { ok: true, version: string, pid: number }`.
Errors: none of its own.

### GET /api/auth/status

Who: public. Request: none.
Success: `200 { success: true, hasUsers: boolean, user: { id, username } | null, loopback: boolean, requireLogin: boolean, canRegister: boolean, otherDeviceAt: number }`. `canRegister` is true only from this computer. `otherDeviceAt`, only in an answer to this computer, is when a request last came from another device (milliseconds since 1970), or 0 when none has since the server started.
Errors: none of its own.

## Accounts

### POST /api/auth/register

Who: public, but loopback only inside the handler (`403 "Create accounts on the computer running Swarm IDE."` otherwise).
Body: `username` string, 3 to 32 letters, numbers, dots, dashes or underscores. `password` string, 8 to 256 characters. `remember` boolean, default `true`.
Success: `200 { success: true, user, token }` and a `Set-Cookie: swarm_sid` header. The new account is signed in.
Errors: `400` bad username or password; `409` username taken.

### POST /api/auth/login

Who: public.
Body: `username` string, `password` string, `remember` boolean, default `false`. Missing fields are not validated; they fail as a wrong login.
Success: `200 { success: true, user, token }` and `Set-Cookie: swarm_sid`.
Errors: `401 "Wrong username or password."`; `429 "Too many attempts - try again in Ns."` after repeated failures from the same address and username.

### POST /api/auth/logout

Who: session or loopback. Body: none.
Success: `200 { success: true }`, and a cookie that clears `swarm_sid`. It succeeds even when no one was signed in.
Errors: none of its own.

### POST /api/auth/password

Who: session or loopback; the handler also needs a session (`401 "Sign in first."`).
Body: `current` string (the current password), `next` string, at least 8 characters.
Success: `200 { success: true }`.
Errors: `400` new password too short; `401` current password wrong; `404` account not found.

## API keys

Keys are returned only masked. A key added while signed in goes to the account's vault, encrypted with the password. Without a session, a key added from this computer is written to the key file (`.env`).

### GET /api/keys

Who: session or loopback. Request: none.
Success: `200 { success: true, signedIn: boolean, canSaveToMachine: boolean, providers: [{ id, name, keyUrl, pasteable }], accounts: { <provider>: [...] } }`.
Errors: none of its own.

### POST /api/keys

Who: session or loopback; saving to the machine is loopback only.
Body: `provider` string, one of the listed providers except `claude` and `ollama`. `key` string, checked for the provider's key shape. `label` string, default empty, not validated. `scope` string: `"account"` saves to the account, any other non-empty value saves to the machine; if omitted, it is the account when signed in and the machine otherwise.
Success: `200 { success: true, saved: "account", id }` or `200 { success: true, saved: "machine", id, envVar }`.
Errors: `400` unknown provider, key does not look like a key, or the registry refused it; `401` account scope without a session; `403` machine scope from another computer; `409` key already saved; other statuses from the account store.

### DELETE /api/keys/:provider/:id

Who: session or loopback; removing a machine key is loopback only, removing an account key needs that account's session.
Request: path `provider` and `id`.
Success: `200 { success: true }`, with `note` string for a machine key that is also set in the shell environment or removed from the key file.
Errors: `403` not your key, or machine key from another computer; `404 "Key not found."`.

### POST /api/keys/import

Who: loopback only, and a session is required.
Body: none.
Success: `200 { success: true, imported: number }`. It copies this computer's keys into the signed-in account's vault; the files stay as they are.
Errors: `401 "Sign in first."`; `403` not from this computer.

### POST /api/keys/test

Who: session or loopback.
Body: `provider` string, and either `key` string or `id` string (an existing key of that provider that is yours or the machine's). Neither is validated beyond what is listed.
Success: `200 { success: boolean, status: number, latencyMs: number, models: number | null, error: string | null }`. The server calls the provider's model-list URL with the key. A network failure is also `200` with `success: false, status: 0`; with no internet the error says so.
Errors: `400` provider cannot be tested, or no key to test.

### POST /api/keys/detect

Who: session or loopback.
Body: `text` string, default empty. The page asks this before it sends a message, so a pasted key is never sent or stored.
Success: `200 { success: true, found: boolean, provider: string | null, name: string | null, key: string | null }`: the first API key in the text, and the provider it belongs to when its format says so. Nothing is stored.
Errors: none of its own.

### GET /api/keys/health

Who: session or loopback. Request: none.
Success: `200 { success: true, count: number, keys: [...], skipped: [{ provider, reason }] }`, one entry per visible key, checked in parallel. A key's `status` is `healthy`, `error`, `cooldown`, or `unchecked` (the provider has no free key check; never counted as healthy). `skipped` lists the providers that were not checked at all (`no key configured`, or `Ollama is not set up`); the Keys page shows both as "not checked".
Errors: `500 { success: false, error }`.

### GET /api/keys/stats

Who: session or loopback. Request: none.
Success: `200 { success: true, keys: [{ id, name, provider, masked, source, mine, status, latencyMs, calls, errors }] }`.
Errors: none of its own.

### GET /api/providers/accounts

Who: session or loopback. Request: none. Legacy; `GET /api/keys` is the newer route.
Success: `200 { success: true, stats: { <provider>: [...] } }`.
Errors: none of its own.

### POST /api/providers/keys

Who: session or loopback. Legacy alias of `POST /api/keys`: same handler, same body, same replies.

### DELETE /api/providers/keys/:id

Who: session or loopback. Legacy.
Request: path `id`; query `provider` string, required (`400 { success: false, error: "Missing provider" }`).
Success and other errors: as `DELETE /api/keys/:provider/:id`.

### GET /api/providers/usage

Who: session or loopback. Request: none.
Success: `200 { success: true, usage: {...} }`, the per-account usage summary.
Errors: none of its own.

## Models, routing and runtime

### GET /api/models

Who: session or loopback. Request: none.
Success: `200 { success: true, providers: [{ id, name, keys, usable, agent, models: [{ id, value, role, ctx, live, locked }] }], catalog }`. Only providers with at least one key (or a running Ollama) are listed. `value` is `provider::model`.
Errors: none of its own.

### POST /api/models/refresh

Who: session or loopback. Body: none.
Success: `200 { success: true, catalog }` after the model lists are fetched again from the providers.
Errors: none of its own.

### GET /api/ollama/models

Who: session or loopback. Request: none.
Success: `200 { success: true, count: number, models: [{ name, value, size, modifiedAt }] }`. It asks Ollama at `127.0.0.1:11434`. If Ollama is off or slow, the reply is still `200` with `count: 0`, `models: []` and a `message` (`"Ollama offline"` or `"Ollama timeout"`).
Errors: none of its own.

### GET /api/ollama/residency

Who: session or loopback. Request: none.
Success: `200 { success: true, reachable, resident, residentGb, installed, advice, governor, recommendedCommand }`.
Errors: none of its own.

### POST /api/ollama/evict

Who: session or loopback.
Body: `model` string, optional, not validated. With it, that model is unloaded; without it, a full eviction pass runs.
Success: `200 { success: boolean, model }` with a model, or `200 { success: true, result }` without.
Errors: none of its own.

### GET /api/providers

Who: session or loopback. Request: none.
Success: `200 { success: true, providers: {...} }`, the router's per-provider status.
Errors: none of its own.

### GET /api/health/switch

Who: session or loopback. Request: none.
Success: `200 { success: true, health: {...} }`, provider health and automatic switching status.
Errors: none of its own.

### GET /api/rate-limiter

Who: session or loopback. Request: none.
Success: `200 { success: true, stats: {...} }`.
Errors: none of its own.

### GET /api/routing

Who: session or loopback. Request: none.
Success: `200 { success: true, routing, catalog, runtime: { pressure, thermal, load, preferRemote } }`.
Errors: none of its own.

### POST /api/routing/preview

Who: session or loopback.
Body: `message` string, default `"write a function"`; `mode` string, default `"build"`; `model` string, default `"auto"`; `strategy` string, optional. None is validated here. No model call is made.
Success: `200 { success: true, provider, model, account, task, decision, header }`.
Errors: `200 { success: false, error: "No eligible provider", routing }` when nothing can serve the request.

### POST /api/routing/strategy

Who: session or loopback.
Body: `strategy` string, one of `auto`, `priority`, `round-robin`, `cost`, `latency`, `lkgp`, `free-first`, `local-first`.
Success: `200 { success: true, strategy }`. The new strategy is the process-wide default until restart.
Errors: `400 { success: false, error: "Unknown strategy. Expected one of: ..." }`.

### GET /api/runtime

Who: session or loopback. Request: none.
Success: `200 { success: true, state, concurrency, advice, sampler, qos, containment, ollama, connections }`, the machine governor's snapshot.
Errors: none of its own.

### GET /api/cache/stats

Who: session or loopback. Request: none.
Success: `200 { success: true, stats: {...} }`, the response cache.
Errors: none of its own.

### GET /api/metrics

Who: session or loopback. Request: none.
Success: `200` with `Content-Type: text/plain; version=0.0.4`, Prometheus text lines such as `swarm_total_requests`, `swarm_tokens_24h` and `swarm_provider_status{provider="..."}`. Not JSON.
Errors: none of its own.

## Chat

### POST /api/chat/stream

Who: session or loopback. Response: SSE.
Body: `message` string, required. `mode` string, default `"simple"`; `plan`, `build`, `swarm` and `simple` have their own prompt, any other value falls back to `simple`. `model` string, default `"auto"`, not validated. `history` array, default `[]`, used only when there is no project chat or session; elements are not validated. `skills` array of skill ids, default `[]`; only the first 20 are used. `strategy` string, optional, overrides the routing strategy.
Headers (optional): `x-project-id` and `x-chat-id` (or `projectId` and `chatId` in the body) select a project chat; `x-session-id` (or query `sessionId`) selects a session; `x-routing-strategy`; `x-compression` (`off`, `lite`, `balanced`, `aggressive`).
Success: `200` SSE. Frames have a `type`: `meta` (provider, model, routing decision), `chunk` (`content`), `reasoning_start`, `reasoning_token` (`content`), `reasoning_end`, `info` (`message`), `done` (`stats`, `provider`, `model`, `partial`). Response headers `X-Swarm-Decision` and `X-Swarm-Compression` carry the routing and compression summary. An identical earlier request is replayed from the cache with `cached: true`.
Errors: `400 { error: "Message is required" }` (no `success` field). `400 { success: false, code: "KEY_IN_MESSAGE", provider, error }` when the text holds an API key; it is not stored or sent. After the stream has opened, a failure is a frame `{ type: "error", error, code }` inside a `200`. `code` says why nobody could answer: `NO_PROVIDER` (no key yet), `KEYS_STOPPED` (every key was refused or used up), `COOLING` (a rate limit; the text says how long), `OFFLINE` (no internet) or `ALL_FAILED`. A client that disconnects cancels the upstream call.

### POST /api/chat/session/clear

Who: session or loopback.
Body: none. Headers (optional): `x-project-id` with `x-chat-id` clears that project chat; `x-session-id` clears that session. The global memory pipeline session is cleared in every case.
Success: `200 { success: true, message }`.
Errors: none of its own.

### POST /api/moa/stream

Who: session or loopback. Response: SSE (Mixture of Agents pipeline).
Body: `message` string, required. `history` array, default `[]`, used only when there is no project chat or session, not validated. `skills` array of skill ids, default `[]`; only the first 20 are used. `model` string, optional; `"auto"` or empty lets the pipeline choose. `provider` string, optional; used when `model` is given, defaults to `nvidia`; `ollama` models are detected by an `ollama/` prefix. `speed` string, default `"quality"`; `"fast"` is the other value the code documents, nothing checks it. Project and chat selection works as in `POST /api/chat/stream`.
Success: `200` SSE. Frames that are about one part of the work carry its `taskId` and `agent`:

| Frame | Says |
|---|---|
| `moa_status` | `stage`, `message`: what is being done now |
| `moa_plan` | `tasks` (`id`, `agent`, `description`, `dependencies`), `thinking` |
| `moa_knowledge` | `count`, `sources` (`scope` `code` or `kb`, `label`, `score`): what the models were given to read |
| `moa_chunk`, `moa_reasoning` | `content`: text, or thinking, of one part |
| `moa_task_restart` | Another model does this part now: drop the text it had |
| `moa_task_done`, `moa_task_failed` | `provider`, `model`, `ms`, `truncated`, `revised`; or `error`, `stopped` |
| `moa_critic_review` | `verdict`, `summary`, `issues` |
| `moa_final_chunk` | `content`: text of the answer |
| `moa_final_restart` | The answer starts again: drop the text it had |
| `moa_notice` | `level`, `stage`, `message` |
| `moa_heartbeat` | Every 2.5 s |
| `moa_done` | `finalResult`, `taskCount`, `stats` (`exact` is true when providers reported every token count) and `run`, the record a conversation keeps: `{ thinking, sources, tasks, ms, stopped }`, each task with its `status`, `provider`, `model`, `ms`, `verdict`, `issues` and `output` |
| `moa_error` | `error`, `code` |

Errors: `400 { error: "Message is required" }` (no `success` field). `400 { success: false, code: "KEY_IN_MESSAGE", provider, error }` when the text holds an API key; it is not stored or sent. Later failures arrive as `moa_error` (`error`, `code` as in `POST /api/chat/stream`) inside a `200`.

### GET /api/moa/stats

Who: session or loopback. Request: none.
Success: `200 { success: true, stats: { pipeline, knowledge, moe } }`.
Errors: none of its own.

## Sessions and memory

### POST /api/session

Who: session or loopback.
Body: `mode` string and `model` string, both optional and not validated.
Success: `200 { success: true, session: { id, createdAt, mode, model } }`.
Errors: none of its own.

### GET /api/session/stats

Who: session or loopback. Request: none.
Success: `200 { success: true, stats: {...} }`.
Errors: none of its own.

### GET /api/session/:id

Who: session or loopback. Request: path `id`.
Success: `200 { success: true, session: { id, createdAt, mode, model, history, lastCachedPlan } }`.
Errors: `404 { success: false, error: "Session not found" }`.

### DELETE /api/session/:id

Who: session or loopback. Request: path `id`.
Success: `200 { success: true }`.
Errors: `400 { success: false, error: "Invalid session id", code: "BAD_ID" }` for an id that is not a safe name (for example one with `/` or `..`); `404 { success: false, error: "Session not found" }` when the session does not exist or belongs to another account.

### GET /api/memory

Who: session or loopback. Request: none.
Success: `200 { success: true, memory: {...} }`, the global memory pipeline state.
Errors: none of its own.

## Usage

A signed-in user sees their own usage and shared machine traffic. A request with no session (from this computer) sees everything.

### GET /api/tokens/stats

Who: session or loopback. Request: none.
Success: `200 { success: true, stats: {...} }`, the legacy totals computed from the usage ledger.
Errors: none of its own.

### GET /api/usage/summary

Who: session or loopback.
Request: query `range` string, default `24h`; `1h` to `90d`. An unknown value is treated as `24h`.
Success: `200 { success: true, ... }`: totals, time series, and breakdowns by provider, mode and model.
Errors: none of its own.

### GET /api/usage/recent

Who: session or loopback.
Request: query `limit` integer, default 100, at most 500; a value that is not a number gives 100.
Success: `200 { success: true, records: [...] }`, newest first.
Errors: none of its own.

### GET /api/usage/live

Who: session or loopback. Response: SSE.
Request: none.
Success: `200` stream; one frame per recorded model call, and a `: ping` comment every 25 s.
Errors: none of its own.

### POST /api/usage/clear

Who: loopback or session (`403 { success: false }` otherwise).
Body: none.
Success: `200 { success: true }`. The handler calls `ledger.clear` with the signed-in user's id, or with nothing when there is no session; what the second case removes was not checked.
Errors: none of its own.

### GET /api/usage/context-windows

Who: session or loopback. Request: none.
Success: `200 { success: true, windows: { "<provider>::<model>": number }, fallback: 32768 }`.
Errors: none of its own.

## Running code and the file system of this computer

### POST /api/execute

Who: loopback, or session with `SWARM_REMOTE_TERMINAL=1` (the terminal rule). Runs code on this computer.
Body: a JSON object. `code` string, required and not blank. `language` string, optional: `python`/`py` or `javascript`/`js`/`node`; anything else gives `result.unsupported`.
Success: `200 { success: true, result }`.
Errors: `403 { success: false, code: "FORBIDDEN", error: "Running code is only available on the computer running Swarm IDE." }` from another computer without the rule above; `400 { error: "code must be a non-empty string" }` and `400 { error: "language must be a string" }` (no `success` field); `400 BAD_BODY` when the body is not an object. A failure while running is `200 { success: false, error }`.

### POST /api/system/pick-folder

Who: session or loopback. Opens a folder dialog on the machine running the server (macOS only).
Body: none.
Success: `200 { success: true, folderPath: string }`, or `200 { success: true, cancelled: true, folderPath: null }` after Cancel.
Errors: `501` with `code: "UNSUPPORTED"` on Windows and Linux, where the page uses `GET /api/system/folders`; `400 { success: false, error }` when the dialog could not be opened.

### GET /api/system/folders

Who: session or loopback.
Request: query `dir` string, default the home folder; `~`, quotes around the path and `file://` addresses are understood. Any folder on the computer can be listed; it is not limited to projects.
Success: `200 { success: true, cwd, home, currentDir, parentDir, folders: [{ name, path }], drives: string[] }`. `drives` lists the drives on Windows and is empty elsewhere. Hidden folders and `node_modules` are left out.
Errors: `{ success: false, error, code }` with `404 NO_DIR`, or `400` and `BAD_PATH`, `NOT_DIR` or `NO_ACCESS`; `500` for anything else.

## Projects

A project is a folder on this computer plus its chats and search index. One folder is one project, however its path is written.

A `project` carries `index: { status, files, total, chunks, error }`. `status` is `pending`, `indexing`, `ready` or `error`. `total` counts the readable files found, `files` the ones read: at most 800, the ones that say most about the project first. Changed files are read again before a search. Files that hold secrets (`.env`, private keys) are never read into the index.
 File paths below are relative to the project folder. The path check compares path text after resolving `..`; it does not resolve symbolic links.

### GET /api/projects

Who: session or loopback. Request: none.
Success: `200 { success: true, projects: [...] }`.
Errors: none of its own.

### POST /api/projects

Who: session or loopback.
Body: `folderPath` string, required, must be an existing folder; `~`, quotes around the path and `file://` addresses are understood, a relative path is refused. `name` string, optional, default the folder's name.
Success: `200 { success: true, project }`. Reading the folder starts at once and goes on after the reply. A folder that is already a project of this user comes back as that project with `existing: true`.
Errors: `400 { success: false, error, code }` with `code` `BAD_PATH`, `NO_DIR`, `NOT_DIR` or `NO_ACCESS`; `500` for anything else.

### GET /api/projects/:id

Who: session or loopback. Request: path `id`.
Success: `200 { success: true, project }`.
Errors: `404 { success: false, error: "Project not found" }`.

### DELETE /api/projects/:id

Who: session or loopback. Request: path `id`.
Success: `200 { success: true }`, also for an unknown id. The folder on disk is not touched.
Errors: none of its own.

### POST /api/projects/:id/reindex

Who: session or loopback. Body: none.
Success: `200 { success: true, project }` at once, with `index.status: "indexing"`. Poll `GET /api/projects/:id` until it is `ready` or `error`.
Errors: `404 { success: false, error: "Project not found" }`.

### GET /api/projects/:id/tree

Who: session or loopback. Request: path `id`.
Success: `200 { success: true, tree }`.
Errors: the handler has no not-found check; what an unknown id returns was not checked.

### GET /api/projects/:id/dir

Who: session or loopback.
Request: path `id`; query `path` string, default the project root.
Success: `200 { success: true, ... }` with the folder's entries (name, kind, size, date, item count, `hidden` and `ignored` flags), from `server/files.js`.
Errors: `404` unknown project or missing folder; `403` path outside the project; `400` path is a file; other failures `500`. Body `{ success: false, error }`.

### GET /api/projects/:id/stat

Who: session or loopback.
Request: path `id`; query `path` string, default the project root.
Success: `200 { success: true, entry }`: location, size, lines, created, modified, permissions.
Errors: as `GET /api/projects/:id/dir` (`404 "Not found."` for a missing path).

### GET /api/projects/:id/summary

Who: session or loopback.
Request: path `id`; query `path` string, default the project root.
Success: `200 { success: true, ... }`: totals for the folder and everything under it (files, folders, bytes, kinds, newest, largest).
Errors: as `GET /api/projects/:id/dir`.

### GET /api/projects/:id/find

Who: session or loopback.
Request: path `id`; query `q` string, default empty. Matches names, or paths when `q` contains a `/`.
Success: `200 { success: true, ... }` with the matches.
Errors: as `GET /api/projects/:id/dir`.

### POST /api/projects/:id/reveal

Who: loopback only (`403 "Only available on the computer running Swarm."`).
Body: `path` string, default the project root. Shows it in Finder, File Explorer or the Linux file manager.
Success: `200 { success: true }`.
Errors: `404` unknown project, or `"Not found."` for a missing or outside path.

### GET /api/projects/:id/file

Who: session or loopback.
Request: path `id`; query `path` string, required. Read as UTF-8, UTF-16 or Windows-1252, whichever the file is.
Success: `200 { success: true, path, content, encoding, mtime }`. `path` is the path every other route uses for this file.
Errors: `400 "File path required"`; `400 IS_DIR`; `403 "Access denied"` outside the project, or no permission to read; `404` unknown project or file; `413 TOO_LARGE` above 5 MB; `415 BINARY` when the file is not text; `500` for any other read failure.

### PUT /api/projects/:id/file

Who: session or loopback.
Body: `path` string, required. `content` string, required (an empty string writes an empty file). `baseMtime` number, optional: the `mtime` the editor loaded. The parent folder must already exist. The file is written through a temp file and a rename.
Success: `200 { success: true, mtime }`, the file's new modification time in whole milliseconds. An existing file is overwritten and keeps its text encoding.
Errors: `400 BAD_FIELD` when `path` is missing or not a string, `"content must be a string"`, or `"baseMtime must be a number"`; `403 "Access denied"`; `404 "Project not found"`, or `"Folder not found"` when the parent folder does not exist; `409 { success: false, error: "The file changed on disk since you opened it", code: "CONFLICT", mtime }` when `baseMtime` is given and the file's current mtime differs; `500 "Could not save the file"`.

### POST /api/projects/:id/file

Who: session or loopback. Creates a file or a folder.
Body: `path` string, required. `isDir` boolean, optional: true makes a folder. `content` string, optional, for a file.
Success: `200 { success: true, path }`. Parent folders are created as needed.
Errors: `400 "File path required"`, or `BAD_NAME` for a name Windows does not allow (on Windows); `403 "Access denied"`; `404` unknown project; `409 "Already exists"`; `500`.

### PATCH /api/projects/:id/file

Who: session or loopback. Renames or moves inside the project.
Body: `path` string and `newPath` string, both required.
Success: `200 { success: true, path }`, the new path. Changing only the letter case works too.
Errors: `400 "path and newPath required"`, or `BAD_NAME` as for `POST`; `403 "Access denied"`; `404` unknown project; `409 "Target already exists"`; `500`.

### DELETE /api/projects/:id/file

Who: session or loopback.
Request: path `id`; query `path` string, required. Files and folders (with everything inside) are removed, and a missing path is not an error.
Success: `200 { success: true }`.
Errors: `400 "File path required"`; `403 "Access denied"` outside the project or for the project root itself; `404` unknown project; `500`.

### GET /api/projects/:id/chats

Who: session or loopback. Request: path `id`.
Success: `200 { success: true, chats: [...] }`.
Errors: `404 "Project not found"`.

### POST /api/projects/:id/chats

Who: session or loopback.
Body: `title` string, optional, not validated here.
Success: `200 { success: true, chat }`.
Errors: `404 "Project not found"`; `400 { success: false, error, code }` for any other failure, for example `CHAT_LIMIT`.

### GET /api/projects/:id/chats/:chatId

Who: session or loopback. Request: path `id`, `chatId`.
Success: `200 { success: true, chat: { id, title, createdAt, updatedAt, history, lastCachedPlan } }`.
Errors: `404 "Chat not found"`.

### PATCH /api/projects/:id/chats/:chatId

Who: session or loopback.
Body: `title` string, not validated here.
Success: `200 { success: true, chat }`.
Errors: `404 "Chat not found"`.

### POST /api/projects/:id/chats/:chatId/clear

Who: session or loopback. Body: none.
Success: `200 { success: true }`, also for an unknown chat.
Errors: none of its own.

### DELETE /api/projects/:id/chats/:chatId

Who: session or loopback. Request: path `id`, `chatId`.
Success: `200 { success: true }`, also for an unknown chat.
Errors: none of its own.

## Settings and preferences

### GET /api/settings

Who: session or loopback. Request: none.
Success: `200 { success: true, ... }`: the schema, current values, sources and presets.
Errors: none of its own.

### PUT /api/settings

Who: session or loopback.
Body: an object of `setting: value` pairs. Each value is checked against that setting's schema by `server/settings.js`; a body that is not an object is treated as empty.
Success: `200 { success: boolean, applied, rejected, restartNeeded, restartRequired: boolean, effective, preset }`. `success` is false when any key was rejected, even if others were applied.
Errors: `400` with the same body when keys were rejected and none were applied.

### POST /api/settings/preset

Who: session or loopback.
Body: `preset` string: `battery-saver`, `balanced` or `performance`.
Success: `200 { success: true, ..., restartRequired: true }`.
Errors: `400 { success: false, error }` for an unknown preset.

### POST /api/settings/reset

Who: session or loopback.
Body: `key` string, optional; without it the whole configuration goes back to machine defaults. An unknown key is not validated here.
Success: `200 { success: true, effective, preset }`.
Errors: none of its own.

### GET /api/preferences

Who: session or loopback. Request: none.
Success: `200 { success: true, preferences, defaults }`: theme, text sizes, editor, terminal and explorer options.
Errors: none of its own.

### PUT /api/preferences

Who: session or loopback.
Body: an object of preference values; handled by `server/preferences.js`, not checked in the route.
Success: `200 { success: true, preferences }`.
Errors: none of its own.

### POST /api/preferences/reset

Who: session or loopback. Body: none.
Success: `200 { success: true, preferences }`.
Errors: none of its own.

## Phone dispatch

One request, one answer, for a script or a shortcut that does not want to follow a stream. The phone page does not use it: what is sent from a phone is a [conversation](#coding-agents-skills-and-tools) like any other. The queue is in memory: the last 100 tasks, lost when the server restarts. Each account sees its own tasks.

### POST /api/dispatch

Who: session or loopback.
Body: `message` string, required. `mode` string, default `"simple"`. `model` string, default `"auto"`. Neither of the last two is validated.
Success: `200 { success: true, task: { id, status: "queued" } }`. The task then runs in the background.
Errors: `400 { success: false, error: "Message required" }`; `400 { success: false, code: "KEY_IN_MESSAGE", provider, error }` when the text holds an API key; it is not stored or sent.

### GET /api/dispatch/history

Who: session or loopback. Request: none.
Success: `200 { success: true, tasks: [{ id, status, mode, provider, model, prompt, createdAt, finishedAt, durationMs, ttftMs, tps, totalTokens, hasReasoning }] }`. `prompt` is cut to 120 characters.
Errors: none of its own.

### GET /api/dispatch/:id

Who: session or loopback. Request: path `id`.
Success: `200 { success: true, task }`, including `status` (`queued`, `running`, `done`, `error`), `result` and `reasoning`; the original `message` is left out.
Errors: `404 { success: false, error: "Task not found" }`.

## Terminals

The terminal runs a shell on the machine. It is allowed from this computer, or from a signed-in session when `SWARM_REMOTE_TERMINAL=1`. Otherwise every terminal route replies `403 "The terminal is only available on the computer running Swarm IDE."`. At most 12 terminals exist at once.

### GET /api/terminals

Who: loopback, or session with `SWARM_REMOTE_TERMINAL=1`. Request: none.
Success: `200 { success: true, backend, terminals: [...] }`.
Errors: none of its own.

### POST /api/terminals

Who: loopback, or session with `SWARM_REMOTE_TERMINAL=1`.
Body: `projectId` string (its folder is the working directory), or `cwd` string. `profile` string: `claude` and `claude-login` are used as given; anything else means `shell`. `cols` and `rows` numbers, optional, not validated here. `resume` string, a Claude Code session id. `fromAccountDir` and `accountDir` strings, Claude account folders. `title` string, optional.
Success: `200 { success: true, terminal }`.
Errors: `404 "Project not found"` the `projectId` is unknown or belongs to another account; `429` more than 12 terminals; `503` the terminal backend (`node-pty`) is missing, or Claude Code is not installed for a `claude` profile; other failures use the error's own status or `500`.

### DELETE /api/terminals/:id

Who: loopback, or session with `SWARM_REMOTE_TERMINAL=1`. Request: path `id`.
Success: `200 { success: boolean }`; false when no terminal was killed (not found; any ownership rule is in `server/terminal/manager.js`).
Errors: none of its own.

### WebSocket /ws/terminal/:id

Who: loopback with no sign-in; another computer only with `SWARM_REMOTE_TERMINAL=1` and a session. With `SWARM_REQUIRE_LOGIN=1` a session is needed from this computer too.
Request: an HTTP upgrade to `ws://127.0.0.1:3000/ws/terminal/<id>`, where `<id>` is the 36-character id from `POST /api/terminals`. Maximum message size 1 MB. The `Origin` header, if present, must match the `Host`. The messages themselves are defined in `server/terminal/manager.js` and are not described here.
Success: the connection upgrades and attaches to the terminal.
Errors: the server writes a plain HTTP reply and closes: `403` host not allowed, cross-site, or terminal only on this computer; `401 "sign in required"`. A URL that does not match the pattern is closed with no reply.

## Claude Code

Claude Code routes run commands on this machine with the user's own login, so they need loopback or a session.

### GET /api/claude/status

Who: session or loopback (no check in the handler beyond the default). Request: none.
Success: `200 { success: true, ... }` with the agent's status.
Errors: none of its own.

### GET /api/claude/accounts

Who: loopback or session. Request: query `fresh=1` checks login status again instead of using a cached one.
Success: `200 { success: true, accounts: [...], defaultDir }`.
Errors: `403 "Sign in to use Claude Code."`.

### POST /api/claude/accounts

Who: loopback only.
Body: `label` string, optional, not validated here.
Success: `200 { success: true, account, next }`; `next` tells you to open a login terminal with profile `claude-login`.
Errors: `403`; other failures use the error's status or `500`.

### PATCH /api/claude/accounts

Who: loopback only.
Body: `dir` string, required, a known account folder. `label` string, optional. `makeDefault` boolean, optional.
Success: `200 { success: true, accounts, defaultDir }`.
Errors: `403 { success: false }`; `404 "Unknown account"`.

### DELETE /api/claude/accounts

Who: loopback only.
Request: `dir` string, in the JSON body or the query; required.
Success: `200 { success: true }`.
Errors: `403 { success: false }`; `400 { success: false }` with no `dir`.

### GET /api/claude/history

Who: loopback or session.
Request: query `projectId` string (its folder is used) or `cwd` string. Returns at most 40 sessions.
Success: `200 { success: true, sessions: [...] }`, from every Claude account, including terminal sessions.
Errors: `403 "Sign in to use Claude Code."`; `404 "Project not found"` the `projectId` is unknown or belongs to another account.

### GET /api/claude/sessions

Who: loopback or session. Request: none.
Success: `200 { success: true, sessions: [...] }`; only the signed-in user's sessions when there is a session.
Errors: `403`.

### POST /api/claude/sessions

Who: loopback or session.
Body: `projectId` string (its folder is the working directory) or `cwd` string. `title`, `model`, `permissionMode`, `effort`, `accountDir`, `autoSwitch`, `resumeSessionId`, `fromAccountDir`: all optional and passed on; this route does not validate them.
Success: `200 { success: true, session }`.
Errors: `403`; `404 "Project not found"` the `projectId` is unknown or belongs to another account; other failures use the error's status or `500`.

### GET /api/claude/sessions/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: true, session, transcript }`.
Errors: `403`; `404 "Session not found"`.

### PATCH /api/claude/sessions/:id

Who: loopback or session.
Body: fields to change; passed to the agent module and not checked in the route.
Success: `200 { success: true, session }`.
Errors: `403`; `404 "Session not found"`; other failures use the error's status or `500`.

### DELETE /api/claude/sessions/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: boolean }`.
Errors: `403`.

### POST /api/claude/sessions/:id/stop

Who: loopback or session. Body: none.
Success: `200 { success: boolean }`.
Errors: `403`; `404 "Session not found"` no such session, or it belongs to another account.

### POST /api/claude/sessions/:id/messages

Who: loopback or session. Response: SSE.
Body: `prompt` string. `maxBudgetUsd` number, optional. Neither is checked in the route.
Success: `200` SSE of the agent's events, a `heartbeat` frame every 15 s, and a final `{ type: "turn_done", session, stopped }`. A dropped connection does not stop the agent; stopping is `POST .../stop`.
Errors: `403` before the stream; `400 { success: false, code: "KEY_IN_MESSAGE", provider, error }` when the text holds an API key; it is not stored or sent, also before it. After it opens, failures are frames `{ type: "agent_error", message, status }`.

## Coding agents, skills and tools

All of these need loopback or a session (`403 "Sign in to use agents, skills and tools."`).

A conversation (`/api/agents/sessions`) is one list of turns, and each turn can go to someone else: `auto` (Swarm chooses a model), `moa` (Multi-agent), or a coding agent by its id. Whoever takes over gets the conversation so far. The computer's page and the phone page both use these routes, so a conversation started on one goes on, or can be watched, on the other. A turn belongs to its conversation, not to the page that started it.

### GET /api/agents

Who: loopback or session.
Request: query `refresh` any value: looks again for agents installed since the server started. Query `quick` any value: answers at once, without the versions and model lists that each program has to be asked for.
Success: `200 { success: true, agents: [...], permissions }`. An agent has `installed`, `ready` (nothing is missing, such as a sign-in), `install`, `signIn` (the command that signs it in), `models` and `defaultModel`.
Errors: `403`; other failures use the error's status or `500`.

### POST /api/agents/custom

Who: loopback or session.
Body: `name` string, required. `command` string, required, one program name or path with no spaces or shell symbols. `args` string or array of strings, default `"{prompt}"`; must contain `{prompt}`. `models` array of strings, optional.
Success: `200 { success: true, agent }`.
Errors: `400` for the cases above; `403`.

### DELETE /api/agents/custom/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: boolean }`; false when no custom agent has that id.
Errors: `403`.

### GET /api/agents/sessions

Who: loopback or session.
Request: query `projectId` string, optional; `none` lists the conversations that are in no folder.
Success: `200 { success: true, sessions: [...] }`, newest first. Among other fields a session has `title`, `agent`, `model`, `permission`, `skills`, `cwd`, `projectId`, `turns`, `updatedAt`, `status` (`running` or `idle`), `running` (`{ turn, agent, startedAt }` or null) and `outcome` of its last turn (`done`, `failed` or `stopped`).
Errors: `403`.

### POST /api/agents/sessions

Who: loopback or session.
Body: `projectId` string or `cwd` string, the folder; a coding agent needs one (`400 "Open a project folder first..."`), `auto` and `moa` do not. `agent` string, `auto`, `moa` or a known agent (`400`), default `opencode`. `model` string, `permission` string (`plan`, `edit` or `full`; default `edit`), `title` string, `skills` array of skill ids, `seed` string, `resumeClaudeSessionId` string, `fromAccountDir` string: optional, passed on. Or `fromChat` string, with the `projectId` it belongs to if any: opens a chat that a version before conversations kept.
Success: `200 { success: true, session }`.
Errors: `400`; `403`; `404 "Project not found"` the `projectId` is unknown or belongs to another account; `404 "Chat not found"`.

### GET /api/agents/sessions/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: true, session, transcript }`. The transcript is the list of events the turns sent, without the ones of a turn that is still running: those come from `GET .../events`.
Errors: `403`; `404 "Conversation not found"`.

### PATCH /api/agents/sessions/:id

Who: loopback or session.
Body: fields to change: `title`, `agent` (must be a known one), `model`, `permission`, `skills`, `projectId` (only for a conversation that is in no folder yet), `claudeAccountDir`, `claudeAutoSwitch`.
Success: `200 { success: true, session }`.
Errors: `400` unknown agent; `403`; `404 "Conversation not found"`; `409` another agent while a turn is running.

### DELETE /api/agents/sessions/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: boolean }`.
Errors: `403`.

### POST /api/agents/sessions/:id/stop

Who: loopback or session. Body: none.
Success: `200 { success: boolean }`.
Errors: `403`; `404 "Conversation not found"` no such conversation, or it belongs to another account.

### POST /api/agents/sessions/:id/messages

Who: loopback or session. Response: SSE.
Body: `prompt` string, required in practice (`400` frame "Type something for the agent to do."). `agent`, `model`, `permission`, `skills`, optional: who answers and how, for this turn and the ones after it. `fast` boolean, optional: Multi-agent without the review.
Success: `200` SSE of events, `heartbeat` every 15 s, then `{ type: "turn_done", session, stopped, error }`. A dropped connection does not stop the turn. The events are `user_prompt` (`turn`, `text`, `agent`, `at`), `handoff` (`from`, `to`: someone else takes over), `route` (`provider`, `model`), `text`, `thinking`, `restart` (another model answers from the start: drop the text of this turn), `tool_use`, `tool_result`, `info`, `usage`, `agent_error`, `stopped` and `turn_end` (who answered, `usage`, times). Multi-agent adds the `moa_*` frames of [`POST /api/moa/stream`](#post-apimoastream), with the answer itself as `text`, and `moa_run` (`run`) at the end.
Errors: `403` before the stream; `400 { success: false, code: "KEY_IN_MESSAGE", provider, error }` when the text holds an API key; it is not stored or sent, also before it. After it opens, failures are frames `{ type: "agent_error", message, status }`; the status can be `404` (no such conversation), `409` (already working), `429` (too many turns at once) or `400` (unknown agent, or the agent needs an API key).

### GET /api/agents/sessions/:id/events

Who: loopback or session. Response: SSE. Request: path `id`.
Joins the turn that is running, from any page: first what it has sent so far, then the rest, as `POST .../messages` streams it. When nothing is running the only frame is `{ type: "idle" }`.
Errors: `403`; `404 "Conversation not found"`.

### GET /api/skills

Who: loopback or session.
Request: query `projectId` string, optional: also lists skills from that project.
Success: `200 { success: true, skills: [...], folders: [...] }`.
Errors: `403`; `404 "Project not found"` the `projectId` is unknown or belongs to another account.

### POST /api/skills

Who: loopback or session. Creates a `SKILL.md` in Swarm's own skills folder.
Body: `name` string, required. `body` string, required, the instructions. `description` string, optional.
Success: `200 { success: true, skill }`.
Errors: `400 "A skill needs a name and instructions."`; `403`; `409` a skill with that name exists.

### POST /api/skills/folders

Who: loopback or session. Adds a folder of skills to watch.
Body: `folder` string, required, an existing folder that holds at least one `SKILL.md`.
Success: `200 { success: true, found }`.
Errors: `400`; `403`.

### DELETE /api/skills/folders

Who: loopback or session.
Body: `folder` string (in the JSON body, not the query).
Success: `200 { success: boolean }`.
Errors: `403`.

### DELETE /api/skills/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: boolean }`.
Errors: `403`.

### GET /api/tools

Who: loopback or session. Request: none.
Success: `200 { success: true, tools: [...], suggestions }`.
Errors: `403`; other failures use the error's status or `500`.

### POST /api/tools

Who: loopback or session. Adds another app to open next to the conversation.
Body: `name` string, required. `url` string, required, an `http` or `https` address. `command` string, optional, one program name or path with no spaces or shell symbols. `args` string or array, optional. `cwd` string, a folder that must exist when `command` is set.
Success: `200 { success: true, tool }`.
Errors: `400`; `403`.

### DELETE /api/tools/:id

Who: loopback or session. Request: path `id`. Stops the tool if it is running.
Success: `200 { success: boolean }`.
Errors: `403`.

### POST /api/tools/:id/start

Who: loopback or session. Body: none. Runs the tool's start command, if it has one.
Success: `200 { success: true, ... }`.
Errors: `400` not running and no start command; `403`; `404 "Unknown tool."`.

### POST /api/tools/:id/stop

Who: loopback or session. Body: none.
Success: `200 { success: boolean }`.
Errors: `403`.

## Extensions

Installing copies files and can run `git`, and extensions can add agents that run programs. All of these need loopback or a session (`403 "Sign in to manage extensions."`). Details of the format: [extensions.md](extensions.md).

### GET /api/extensions

Who: loopback or session. Request: none.
Success: `200 { success: true, extensions: [...], themes: [...] }`.
Errors: `403`; `500`.

### GET /api/extensions/marketplace

Who: loopback or session.
Request: query `q` string, default empty. Searches color themes on Open VSX.
Success: `200 { success: true, results: [...] }`.
Errors: `403`; `502` Open VSX unreachable; other statuses from the extension module.

Every install is confirmed: the page first shows the preview (what the extension would run), and the install request carries `confirm: true` (`?confirm=1` for a `.vsix`). Without it the answer is `400 { success: false, needsConfirm: true, error }` and nothing is installed. A preview is `{ id, name, version, commands: [string], tools: [url], skills: number, themes: number }`; an agent's arguments used only with one permission are shown after its command, as in `(when editing: ...)`.

### POST /api/extensions/inspect

Who: loopback or session. Looks at something without installing it; what it fetched waits to be installed as it is.
Body: `from` string, up to 1,000 characters: a GitHub, GitLab or other Git address (with a branch or a folder inside it), `owner/repo`, an Open VSX or Visual Studio Marketplace page, a theme's `publisher.name`, an install command copied from an agent's own documentation (`/plugin install ...`, `npx skills add ...`, `gemini extensions install ...`), a link to a `.vsix` or `.zip`, or a folder on this computer.
Success: `200 { success: true, token, preview }`. The token goes to `POST /api/extensions/install` and works once, for 15 minutes.
Errors: `400` it is none of these, or nothing in it that Swarm can use (the text says which); `403`; `404` nothing there; `502` the site cannot be reached.

### POST /api/extensions/inspect-file

Who: loopback or session.
Request: the body is a raw `.vsix` or `.zip` file (up to 55 MB); query `name` string, optional, up to 120 characters.
Success and errors: as `POST /api/extensions/inspect`.

### POST /api/extensions/preview

Who: loopback or session.
Body: `folder` string, a folder on this computer, up to 1,000 characters. Nothing is copied or run.
Success: `200 { success: true, preview }`.
Errors: `400` not a path, not an extension, invalid manifest; `403`.

### POST /api/extensions/install

Who: loopback or session.
Body: exactly one of `token` string (from `inspect`: installs exactly what was looked at), `folder` string (a folder on this computer, up to 1,000 characters), `git` string (an `https` repository address, up to 500 characters), or `openvsx` object `{ namespace, name }`; and `confirm: true`.
Success: `200 { success: true, extension }`.
Errors: `400` (not exactly one source, a source of the wrong type or size, `needsConfirm`, not an extension, invalid manifest, git missing or clone failed); `403`; `404` not on Open VSX; `409` the extension is in Swarm's catalog; `410` the token is no longer good: look again; `502` Open VSX unreachable.

### POST /api/extensions/install-vsix

Who: loopback or session.
Request: the body is the raw `.vsix` file (any `Content-Type`, up to 55 MB); query `confirm=1`, required; query `name` string, optional, up to 120 characters, a label for where it came from.
Success: `200 { success: true, extension }`.
Errors: `400` `needsConfirm`, not a `.vsix` file, or over 50 MB; `403`.

### GET /api/extensions/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: true, extension, readme, skills: [{ id, name, description }] }`.
Errors: `403`; `404 "No such extension."`.

### GET /api/extensions/:id/preview

Who: loopback or session. Request: path `id`, a catalog extension. Nothing is installed.
Success: `200 { success: true, preview }`.
Errors: `403`; `404` not in the catalog.

### POST /api/extensions/:id/install

Who: loopback or session. Body: `confirm: true`, required. Installs from Swarm's catalog.
Success: `200 { success: true, extension }`.
Errors: `400` `needsConfirm`; `403`; `404 "No such extension in the catalog."`.

### POST /api/extensions/:id/enable

Who: loopback or session.
Body: `enabled` boolean, optional; anything except `false` enables.
Success: `200 { success: true, extension }`.
Errors: `403`; other failures use the error's status or `500`.

### DELETE /api/extensions/:id

Who: loopback or session. Request: path `id`.
Success: `200 { success: boolean }`.
Errors: `403`; other failures use the error's status or `500`.

## Request and response headers

| Header | Direction | Purpose |
|--------|-----------|---------|
| `x-routing-strategy` | request | Override the routing strategy for this chat call only |
| `x-compression` | request | `off` / `lite` / `balanced` / `aggressive` |
| `x-project-id`, `x-chat-id`, `x-session-id` | request | Pick the conversation for chat, MoA and `session/clear` |
| `X-Swarm-Decision` | response | Strategy, chosen provider and model, score, runners-up |
| `X-Swarm-Compression` | response | Engines applied, characters and approximate tokens saved |

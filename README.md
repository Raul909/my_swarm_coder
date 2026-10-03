# ⚡ Swarm IDE — Multi-Provider Unlimited-Token AI Coder

A high-performance, multi-provider AI coding environment with **unlimited-token key rotation**, **Claude Code built in (several accounts, switchable mid-conversation)**, a **real terminal**, **per-prompt token statistics**, **accounts that carry your API keys**, a **native desktop app** for macOS and Windows, **mobile remote task dispatch**, and **Apple Silicon runtime optimization**.

---

## 📦 Download

Get the desktop app from the **[latest release](https://github.com/Raul909/my_swarm_coder/releases/latest)**.
It carries its own server, Node.js and embedding model, so there is nothing else to install.

| Platform | File | Install |
|---|---|---|
| macOS 13 or later, Apple Silicon | `Swarm-IDE-<version>-macOS-arm64.dmg` | Open it and drag **Swarm IDE** to Applications |
| Windows 10 (1809) or 11, x64 | `Swarm-IDE-<version>-Windows-x64-Setup.exe` | Run it. It installs for your user, no administrator needed |
| Windows, portable | `Swarm-IDE-<version>-Windows-x64.zip` | Unzip anywhere and run `Swarm IDE.exe` |

The apps are not yet signed by Apple or Microsoft, so the first launch asks once:

- **macOS**: right-click the app → **Open** → **Open**, or run
  `xattr -dr com.apple.quarantine "/Applications/Swarm IDE.app"`.
- **Windows**: if SmartScreen says it protected your PC, choose **More info** → **Run anyway**.

To upgrade, install the new version over the old one. Projects, chats, accounts and keys
live outside the app ([where](desktop/README.md#install)), so upgrading or uninstalling
keeps them. Each release has a `SHA256SUMS.txt`; on macOS, check a download with
`shasum -a 256 -c --ignore-missing SHA256SUMS.txt`, on Windows with `Get-FileHash <file>`.

To run from source instead, see [Quick Start](#-quick-start).

---

## 🌟 Key Features

1. **Multi-Account Unlimited-Token Key Rotation**
   - Seamlessly rotates across multiple API keys per provider (`GROQ_API_KEY_1`, `GROQ_API_KEY_2`, etc.)
   - Automatically handles 429 rate-limits by cooling down the specific account and advancing to the next key.
   - Supports **16 providers**: Groq, NVIDIA NIM, Google Gemini, OpenRouter, Hugging Face, Moonshot Kimi, Cohere, OpenAI, DeepSeek, Mistral, Together AI, Fireworks AI, xAI, Perplexity, local Ollama, and Claude Code (your own login).
   - The model list comes from each provider's live `/models` listing, so retired models drop out on their own.

2. **Workbench UI**
   - Activity bar, explorer and tabbed editor, chat and Claude Code side by side, and a
     terminal panel, in dark and light themes.
   - Every answer shows its exact input/output tokens (or a marked estimate), time to first
     token, speed, cost and the model that served it.
   - Model output is rendered as sanitised Markdown (DOMPurify) with highlighted code.

3. **📱 Mobile Remote Dispatch PWA (`/mobile/`)**
   - Installable Progressive Web App (PWA) for iPhone and Android.
   - Dispatch coding tasks from your phone to your laptop running on LAN.
   - Real-time SSE response streaming and background task queue.

4. **🍎 Apple Silicon Runtime Governor**
   - Reads unified memory pressure, swap, compressor state and CPU saturation, and clamps
     work to the efficiency cluster via `taskpolicy(8)` QoS.
   - Suspends local Ollama generation under memory pressure or sustained SoC saturation,
     routing to a hosted provider instead — the cooler *and* faster option.
   - Verifiable: `npm run mac:check` proves the clamps reach the E-cores rather than
     assuming it. See [Apple Silicon optimization](#-apple-silicon-optimization).

5. **🧭 Scored Multi-Strategy Router**
   - 12-factor live scoring over real request outcomes, with 8 selectable strategies
     (`auto`, `cost`, `latency`, `priority`, `round-robin`, `lkgp`, `free-first`, `local-first`).
   - Three-layer resilience: per-provider circuit breakers, per-**model** lockout, and
     per-account cooldown — so one dead model id never takes a whole provider down.
   - Every response explains itself via `X-Swarm-Decision`.

6. **🗜 Prompt Compression**
   - Deduplicates repeated code blocks across turns; 48–85% on repetitive project chats.
   - Only lossless-for-code engines: nothing that could reindent or rewrite your source.

7. **🤖 Claude Code, built in**
   - Your own Claude Code works in the open project: every tool call, diff and command
     streams in as it happens, with the exact cost of each turn. Sessions resume.
   - **Several Claude accounts.** Add accounts and switch the account a session runs on at
     any point; the transcript moves with it, so Claude keeps the full context. With
     auto-switch on, hitting one account's usage limit continues on the next one.
   - Sessions started in a terminal show up in History and can be continued in the panel.

8. **⌨️ A real terminal**
   - A PTY over WebSocket (node-pty + xterm.js, GPU-rendered), not an emulation: zsh/bash,
     vim, and Claude Code's interactive interface all work. Shells survive a page reload.

9. **📊 Usage statistics**
   - Tokens over time (input vs output), by provider, mode and model, prompt-size
     distribution, latency percentiles, Claude subscription windows, and every request,
     failed attempts included. Exact counts come from the providers
     (`stream_options.include_usage`); the rest are marked as estimates.

10. **🔐 Accounts that carry your keys**
    - Create an account and every API key you paste into the app is saved to it, encrypted
      with your password (scrypt → AES-256-GCM), and loaded whenever you sign in.

11. **🖥 Desktop app (macOS + Windows)**
    - A native PySide6 / Qt Widgets app with the server, Node.js and the embedding model
      inside — [download](#-download), open, done. See [desktop/README.md](desktop/README.md).

12. **🎛 Resource Settings**
    - You decide how much of the Mac the IDE may use — memory ceilings, concurrency,
      pressure thresholds, local-model residency — from the UI (`⚙` in the top bar).
    - Presets (`battery-saver` / `balanced` / `performance`) move the whole budget at once.
    - Defaults derive from *your* machine; values are clamped to what it can honour.

---

## ⚠️ Cloned this before 10 Aug 2026?

`node_modules` had been committed early in this repo's life, leaving ~137MB of ONNX models
and dylibs in every clone forever. Purging it meant rewriting all 67 commits, so every SHA
changed and older clones have a history with no common ancestor. **`git clone` fresh, or
run one command:**

```bash
git fetch origin && git show origin/main:scripts/resync.sh | bash
# already on the new history? then just: npm run resync
```

That uses the clone's own git credentials, so it works on a private repo — a
`raw.githubusercontent.com` URL does not, it 404s without a token.

It parks anything local on a `backup/pre-rewrite-*` branch (and stashes uncommitted
edits), re-points you at the rewritten history, and prunes. On a clone with no local work
that is **113M → 708K**, automatic.

<details>
<summary>What <code>git pull</code> does instead, measured</summary>

| Your config | What happens |
|---|---|
| default | Fails safely: *"Need to specify how to reconcile divergent branches"*. Nothing broken, nothing explained. |
| `pull.ff=only` | Fails safely: *"Not possible to fast-forward, aborting"*. |
| `pull.rebase=true` | **Bad.** Replays all 67 old commits onto the new history, conflicts on the second, strands you mid-rebase. |

This cannot be made to fast-forward. For that, the old commits would have to be ancestors
of the new tip — which means putting `node_modules` back and undoing the entire point.
The two goals are mutually exclusive, so the aim is a safe one-command recovery instead.

The script decides whether it can delete your backup branch by **content**, not by a
guess: if the old tip's tree is byte-identical to the new tip's, nothing can be lost.
Otherwise it keeps the branch and lists exactly which commits are yours versus which are
rewrite artifacts.
</details>

---

## 🚀 Quick Start

```bash
npm install
npm run dev          # http://127.0.0.1:3000 — paste API keys in the app (API keys view)
npm run desktop      # or: the native desktop app instead of a browser tab
npm run dev:lan      # phone access over your LAN — every LAN request must sign in
```

- **Workbench**: [http://localhost:3000](http://localhost:3000)
- **Mobile PWA**: `http://<your-lan-ip>:3000/mobile/` (with `npm run dev:lan`)
- **Desktop app**: [download it](#-download), or build it with `npm run desktop:build`
  ([desktop/README.md](desktop/README.md))

Keys can also go in `.env` (copy `.env.example`). The server binds to `127.0.0.1` unless
you ask for the LAN.

---

## 🔑 Multi-Account Setup

Paste keys in the **API keys** view (each can be tested first, free: an authenticated
`/models` listing, no completion quota). Or add them to `.env` with numbered suffixes:

```env
# Groq LPU (Fastest free tier)
GROQ_API_KEY_1=gsk_...
GROQ_API_KEY_2=gsk_...

# Google Gemini
GEMINI_API_KEY_1=AIza...
GEMINI_API_KEY_2=AIza...

# Moonshot Kimi
MOONSHOT_API_KEY_1=sk-...

# Cohere Command
COHERE_API_KEY_1=...

# NVIDIA NIM
NIM_KEY_1=nvapi-...
```

### Your account

Without an account, keys you add are written to `.env` on this computer. **Create
account** (or **Sign in**) and keys you add from then on are stored in your account,
encrypted with a key derived from your password, and loaded into the router whenever you
sign in — so your Gemini, NVIDIA NIM and other keys are just there. Creating an account
on a machine that already has keys offers to copy them in. Signing out unloads them.
Accounts are local to the computer running the server.

---

## 🔐 Security model

- **Loopback by default.** The server listens on `127.0.0.1`. `npm run dev:lan` binds
  `0.0.0.0`, and then every request from another device must be signed in.
- **Host and Origin checks** on every request block DNS-rebinding and cross-site requests,
  including cross-site WebSocket connections to the terminal.
- **The terminal and Claude Code are for this computer.** From the network they need a
  signed-in session; the terminal additionally needs `SWARM_REMOTE_TERMINAL=1`.
- `SWARM_REQUIRE_LOGIN=1` requires sign-in on this computer too.
- Keys are only ever returned masked. Session cookies are `HttpOnly; SameSite=Strict`.

---

## 📡 API Endpoints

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

### Per-request headers

| Header | Direction | Purpose |
|--------|-----------|---------|
| `x-routing-strategy` | request | Override the routing strategy for this call only |
| `x-compression` | request | `off` / `lite` / `balanced` / `aggressive` |
| `X-Swarm-Decision` | response | Strategy, chosen provider/model, score, runners-up |
| `X-Swarm-Compression` | response | Engines applied, chars and approx. tokens saved |

---

## 🧭 Routing

Modelled on [OmniRoute](https://github.com/diegosouzapw/OmniRoute), scaled to this
codebase. Providers are scored live across 12 weighted factors — circuit state, health,
rolling success rate, latency EWMA, model availability, key-pool headroom, daily quota,
rate-limit headroom, role match, cost tier, runtime fit and last-known-good stickiness.

Gates are kept separate from scores. A provider with no keys, an open circuit, every
model locked out, or local generation suspended by the governor is **excluded**, not
merely ranked low — otherwise it can still win by being the least-bad option.

### Strategies

| Strategy | Picks |
|----------|-------|
| `auto` (default) | Highest composite score |
| `priority` | First eligible provider in `ROUTING_PRIORITY` order |
| `round-robin` | Cycles the eligible pool |
| `cost` | Cheapest eligible tier, score as tiebreak |
| `latency` | Lowest observed latency (EWMA over real traffic) |
| `lkgp` | Sticks to the last-known-good path for this task type |
| `free-first` | Best-scoring provider with no marginal cost |
| `local-first` | Ollama when the machine can take it |

OmniRoute's `fusion`, `pipeline` and `context-relay` strategies are **not** implemented —
they need a judge model and a cross-target session store this app doesn't have.

### Three-layer resilience

| Layer | Isolates | Behaviour |
|-------|----------|-----------|
| Circuit breaker | A whole provider | Opens after 4 failures/120s, or instantly on 401/403. Tiered recovery (60s subprocess · 30s API key · 15s local), half-open admits one trial |
| Model lockout | One `provider:model` pair | 404/400 → 30m · 429 → 60s (`Retry-After` wins) · 5xx → 15s. Exponential backoff with jitter, decays on success |
| Account cooldown | One key in a pool | Existing multi-account rotation |

The middle layer is the one that matters most in practice: a 404 on `kimi-k3` used to
mark the entire Moonshot account degraded even though `moonshot-v1-32k` on the same key
worked fine.

### Cost

`server/routing/catalog.js` carries an **ordinal cost tier**, not $/token. Nearly
everything here is a free tier, NIM credits or a Claude subscription, so quoting dollar
figures would be inventing precision — and a wrong price silently steers every
cost-optimized decision. Supply real numbers with `ROUTING_PRICES` if you have them.
Flat-rate providers read as free to the `cost` strategy while staying quota-managed.

---

## 🍎 Apple Silicon Optimization

Everything here was measured on the target machine. The point of this section is that the
optimization is *checkable*, not asserted:

```bash
npm run mac:check
```

```
PASS  taskpolicy clamps accepted — utility / background / maintenance all exec cleanly
PASS  background QoS reaches the efficiency cluster — default 1338ms vs background 5817ms (4.35× slower)
PASS  memory telemetry sampled — 82% free · 8.6GB available · 373MB swap · pressure=normal
PASS  concurrency budget derived — remote=10 local=1 background=3 (power=ac, load=idle)
PASS  sampler stays cheap — 19 forks / 12 ticks = 1.58 per tick → ~4.8/min idle
PASS  wrapped subprocess executes (node) — stdout 42
PASS  kernel containment available — 1536MB ceiling, jetsam band 3, kill on exhaustion
PASS  runaway process is killed at the ceiling — Killed by the kernel memory limit (1536MB)
```

### What makes this machine different, and what follows from it

| Hardware fact (this M5) | What the app does about it |
|---|---|
| **Unified memory** — CPU, GPU and ANE share one 16GB pool | Local model residency is enforced, not advised. There is no separate VRAM to absorb a mistake |
| **4 P-cores + 6 E-cores**, scheduled by QoS class | Background work is clamped to the E-cluster; the request you are watching stays on P-cores |
| **16MB L2** on the performance cluster, **128-byte** cache lines | The vector index is one contiguous `Float32Array` (8.8MB) so it fits in L2 and every line carries 32 useful values |
| **16KB pages**, compressor before swap | Pressure is read from the kernel's own counters, and the compressor is watched rather than `os.freemem()` |
| Jetsam kills by priority band under pressure | Helpers sit *below* the server, so the kernel sacrifices a sandbox rather than your stream |

### QoS is real, not decorative

Background work is clamped with `taskpolicy -c background -b -t 1`, which relocates it to
the efficiency cluster — a measured **4.35× slowdown** on a pure-CPU loop, which is the
*proof* it left the P-cores. A startup probe execs every clamp before the app relies on
it; if any is rejected, wrapping is disabled and commands run bare. Userland cannot raise
QoS, so the `interactive` level honestly wraps nothing rather than pretending to boost.

### Kernel-enforced containment

QoS decides *where* work runs; containment decides how much damage it can do. Model-written
code used to run with no ceiling — measured, an allocation loop reached **4GB** and was
still climbing.

| Workload | Memory ceiling | Jetsam band | On exhaustion |
|---|---|---|---|
| Generated code (`/api/execute`) | 1536MB | 3 | killed |
| Background indexing | 1024MB | 1 | killed |
| Swarm interns | 3072MB | 5 | killed |
| **The server itself** | uncapped, P-cores | default | — |

Ceilings scale down with available memory. Lower jetsam bands die first, so under real
pressure macOS kills a code sandbox before it touches the process serving your request.

### The governor doesn't heat the machine itself

It used to fork five processes every 5s — 60/minute, forever, on battery, with nobody
using the app. Now the hot path is a single `sysctl` carrying free %, kernel pressure
level, swap and compressor state; `vm_stat`, thermal and power-source probes are staged
across ticks; and the cadence backs off from 5s to 20s when no requests are in flight.
**~4.8 forks/minute idle.** It reports its own measured cost at `/api/runtime`.

### A heat signal that works on ARM

`pmset -g therm` almost never reports `CPU_Speed_Limit` on Apple Silicon, so the thermal
gate read `nominal` no matter how hot the package got. Sustained CPU saturation from
`os.loadavg()` (free, no fork) is the signal that actually tracks it, and it drives
local-vs-remote routing, the concurrency budget and the QoS clamps.

| Machine state | Effect |
|---------------|--------|
| Memory pressure critical | Local models **evicted**, generation suspended, background stopped |
| SoC saturated | Generation routed to a hosted provider, background clamped to `maintenance` |
| On battery | Background concurrency reduced |
| Healthy | Foreground work keeps full P-core priority |

### Things I measured and chose *not* to ship

Every one of these was implemented or benchmarked first, then rejected on the number.
Kept here so nobody re-litigates them from intuition:

| Change | Measurement | Verdict |
|---|---|---|
| Raise `UV_THREADPOOL_SIZE` from 4 | 600 parallel reads × 5: **4→53ms, 6→58ms, 8→65ms, 10→67ms**. Separately, DNS under fs contention: 2ms → 3.5–8ms, and raising the pool did not reliably help | Rejected — but the *reason* was wrong the first time. These are page-cached reads, so the work is memcpy, not IO; extra threads only add contention. The genuine issue underneath (DNS sharing the pool) was fixed properly with a DNS cache instead |
| `--max-semi-space-size=32/64` | Re-measured with allocations that **survive** across async ticks and GC instrumentation: **0.7ms total GC, 5 scavenges, 0 major collections** | Rejected — the first benchmark was a tight loop of immediately-dead strings, which proved nothing. The honest version still shows no headroom to win |
| Index-scan SSE parsing instead of `split('\n')` | 20,000 tokens: 6.2ms → 5.3ms (**1.17×**) | Rejected — 0.0003ms/token, against real buffer-management complexity in a stream parser |
| Async/batched chat persistence | Sync whole-file read+write per `appendMessage`: **0.10ms at 18KB, 0.17ms at 145KB** | Rejected — I expected this to be a major event-loop stall. APFS and the page cache absorb it; ~0.7ms per request does not justify restructuring persistence |
| QoS-clamp the server process | — | Rejected — it streams what you are watching |

---

## 🦙 Local Inference (the unlimited-token fallback)

Local models are what keep the IDE working when every cloud key is spent, so they have to
actually run well on 16GB rather than merely exist.

Ollama's defaults fight that: **`OLLAMA_MAX_LOADED_MODELS` defaults to 3**, and every
`OLLAMA_NUM_PARALLEL` slot carries its own KV cache. Three resident models plus caches
does not fit alongside the OS, a browser and Node — what happens instead is sustained
compressor churn and swap.

```bash
curl -s localhost:3000/api/ollama/residency   # what's resident + the command to fix it
curl -sX POST localhost:3000/api/ollama/evict # force an eviction pass
```

The governor **evicts for real** via `keep_alive: 0`, driven by the pressure transition
rather than a poll, so memory is freed as the machine tips rather than after it starts
swapping. It also refuses to load a model that will not fit — checked against real
on-disk size, because a `7b` tag says nothing about quantization and q4 vs f16 is several
gigabytes. If nothing fits, local is skipped and the fallback chain finds a hosted
provider.

---

## 🗜 Prompt Compression

Only engines that cannot change meaning, because this app sends code:

| Engine | Does | Applies to |
|--------|------|-----------|
| `lite` | Trailing whitespace, blank-line runs, base64/data-URI blobs. **Never** touches indentation | Everything |
| `dedup` | Repeated code blocks become a back-reference to the first copy | History only |
| `rtk` | Middle-elides oversized blocks, keeping head and tail | Old history only |

Modes: `off` · `lite` · `balanced` (default) · `aggressive`. The system prompt, the RAG
block and the turn you just typed are never compressed. Measured 48% on a
two-repeat conversation, 85% stacked.

Deliberately **not** implemented: LLMLingua-2 semantic pruning, caveman prose rewriting
and context-as-image. Those trade fidelity for tokens, and a rewrite that drops a
decorator costs more than the tokens it saves.

---

## ✅ Verification

```bash
npm run check              # everything below except ui:check: 243 checks + the version check
npm run settings:check     # clamping, precedence, presets, and that settings reach code (43)
npm run mac:check          # QoS reaches E-cores, containment enforced, sampler cost   (9)
npm run routing:check      # breaker, lockout, scoring, strategies, TTFT budget       (38)
npm run compression:check  # compression safety first, ratios second                  (23)
npm run ollama:check       # eviction, fit checks, debounce, unreachable Ollama       (20)
npm run vector:check       # ranking matches the reference + layout benchmark         (22)
npm run sse:check          # no event lost or reordered + syscall reduction           (14)
npm run pool:check         # DNS cache contract, async callback, one shared agent     (16)
npm run workbench:check    # keys, routing scopes, streaming usage, ledger, accounts,
                           # guard, terminals, Claude sessions and account switching    (58)
npm run version:check      # package.json, the lockfile and the desktop app agree on the version
npm run ui:check           # drives the real app in a browser (needs `npx playwright install chromium`)
```

The desktop app has two end-to-end tests of its own: one drives every view of the app from
source, the other checks a build the way a user gets it (from the `.dmg`, or through the
Windows installer). See [desktop/README.md](desktop/README.md#test).

`mac:check` and `vector:check` run against the real machine and exit non-zero on failure,
so a regression like the one that once made every wrapped subprocess exit 64 is caught
before it ships. The rest are pure logic — no network, no keys, no running Ollama.

Measured on this M5:

| | Before | After |
|---|---|---|
| Governor overhead (idle) | 60 forks/min | **~4.8 forks/min** |
| RAG search, 6000 × 384d | 428ms / 200q, 17.6MB | **227ms, 8.8MB** (1.89×) |
| Query embeds per request | 3 × 3.2ms, serial | **1** (repeats 0.01ms) |
| SSE writes, 2000 tokens | 2002 | **253** (7.9× fewer) |
| Stalled fast provider | 9s before failover | **4s** (scaled to its own EWMA) |
| Cold provider handshake | paid on first request | **pre-warmed at boot** (45–75ms) |
| Socket pools | 2 (chat + MoA, unshared) | **1** |
| Runaway generated code | reached 4GB, climbing | **killed at 1536MB** |
| Repeated-context prompt | — | **48% smaller** (85% stacked) |

---

## 🏷 Releases and versioning

Versions follow [Semantic Versioning](https://semver.org): a major version for changes
that break existing setups, a minor version for new features, a patch for fixes. Every
release is described in [CHANGELOG.md](CHANGELOG.md) and tagged `vX.Y.Z` on `main`.

`package.json` holds the version. `npm run version:check` (part of `npm run check`) fails
if the lockfile or the desktop app says anything else.

To release, from a clean `main`:

```bash
# 1. As you work, describe each change under "## [Unreleased]" in CHANGELOG.md.
npm version minor          # 2. or patch / major: tests, bumps, commits, tags vX.Y.Z
git push --follow-tags     # 3. CI builds, tests and publishes the release
```

`npm version` stops before changing anything if CHANGELOG.md has nothing under
Unreleased or `npm run check` fails. Otherwise it sets the new version in `package.json`,
the lockfile and the desktop app, dates the changelog section, and commits
`chore(release): X.Y.Z` with an annotated `vX.Y.Z` tag.

The tag runs the **Desktop app** workflow
([.github/workflows/desktop.yml](.github/workflows/desktop.yml)):

1. It checks the tag matches the version, before any build starts.
2. On macOS (Apple Silicon) and Windows (x64) runners, it tests the app from source,
   builds it, then tests the build the way a user gets it: run from the mounted `.dmg`,
   or installed with the Windows installer, launched, and uninstalled.
3. It publishes the GitHub release: the `.dmg`, the Windows installer and `.zip`, one
   `SHA256SUMS.txt` verified against them, and the changelog section as the notes.

A tag with a suffix (`v1.2.0-beta.1`) becomes a pre-release. To try a build without
releasing anything, run the workflow by hand (**Actions → Desktop app → Run workflow**,
choosing the platforms); the files are kept as workflow artifacts.

---

## 🎛 Resource Settings

Everything below is adjustable from the **⚙ Resource Settings** panel in the top bar, or
over the API. This is the answer to "how much of my Mac may this have".

```bash
curl -s localhost:3000/api/settings | jq '.preset, .machine'
curl -sX POST localhost:3000/api/settings/preset -d '{"preset":"battery-saver"}' -H 'content-type: application/json'
curl -sX PUT localhost:3000/api/settings -d '{"cpu.maxLocalConcurrency":0}' -H 'content-type: application/json'
```

| Group | Controls |
|---|---|
| **Memory** | Node heap cap · generated-code ceiling · indexing ceiling · swarm-intern ceiling · memory reserved for local models · max indexed chunks |
| **CPU & workers** | Concurrent cloud requests · concurrent local generations · background workers · background QoS level · throttle on battery |
| **Pressure & heat** | Elevated/critical memory thresholds · SoC saturation point · governor cadence (active and idle) |
| **Local models** | Evict under pressure · max resident models |
| **Network** | Stream batching window · DNS cache lifetime · health probe interval |
| **Context** | Compression mode · routing strategy |

Three properties make this trustworthy rather than decorative:

- **Defaults come from your machine.** The heap cap, memory ceilings, worker count and
  resident-model count are all derived from total memory and the real P/E core split —
  not from constants tuned on someone else's hardware.
- **Values are clamped to what the machine can honour.** Asking for a 64GB heap on a 16GB
  Mac clamps to what fits and the UI tells you it did, rather than accepting the number
  and quietly ignoring it.
- **Nothing is stored that nothing reads.** Every setting names its consuming module, and
  the test suite asserts *behaviour* — that changing the exec ceiling changes the actual
  `taskpolicy -m` argument, that pressure thresholds change how a state classifies, and
  so on. The three settings that genuinely need a restart (V8 fixes the heap at process
  start) are badged **restart** instead of pretending to apply.

Precedence is **user setting → environment variable → machine default**, and the panel
badges which one each value came from.

---

## ⚙️ Environment Variables

Anything in Resource Settings can also be set here; the UI wins if both are present.
These are read from the environment the server starts in; `.env` is read for API keys
only.

| Variable | Default | Purpose |
|----------|---------|---------|
| `BIND_HOST` / `PORT` | `127.0.0.1` / `3000` | Where the server listens (`npm run dev:lan` sets `0.0.0.0`) |
| `SWARM_DATA_DIR` | the checkout | Where state, accounts, `.env` and the usage ledger live |
| `SWARM_REQUIRE_LOGIN` | off | `1` requires sign-in on this computer too |
| `SWARM_REMOTE_TERMINAL` | off | `1` allows signed-in LAN devices to open terminals |
| `ROUTING_STRATEGY` | `auto` | Default strategy (see table above) |
| `ROUTING_PRIORITY` | built-in order | Comma-separated provider order for `priority` |
| `ROUTING_PRICES` | — | JSON `{provider:{costPer1kUsd}}` to supply real prices |
| `COMPRESSION_MODE` | `balanced` | `off` / `lite` / `balanced` / `aggressive` |
| `BREAKER_FAILURE_THRESHOLD` | `4` | Failures in the window before a circuit opens |
| `BREAKER_WINDOW_MS` | `120000` | Rolling failure window |
| `MAC_RUNTIME_SAMPLE_MS` | `5000` | Governor cadence while active |
| `MAC_RUNTIME_IDLE_SAMPLE_MS` | `20000` | Governor cadence when idle |
| `OLLAMA_GOVERNOR` | on | `off` disables local-model eviction |
| `SWARM_HEAP_MB` | 2048 on ≤18GB | Node heap cap; the rest of unified memory is left for models |
| `SSE_FRAME_MS` | `16` | Stream batching window |
| `<PROVIDER>_DAILY_CAP` | per-provider | Daily request cap per account |

---

## 🛠 Project Architecture

- `server.js`: Express web server, SSE streaming, dispatch task queue, static routes.
- `server/llm/gateway.js`: One path for every chat call — routing, scoped failover, exact usage.
- `server/llm/stream.js`: OpenAI-compatible streaming with `include_usage` and reasoning split.
- `server/usage/ledger.js`: Append-only usage ledger behind every statistic in the UI.
- `server/auth/`: Accounts with encrypted key vaults, and the request guard.
- `server/terminal/manager.js`: PTY sessions with replay, batching and idle reaping.
- `server/claude/`: Claude Code sessions, the stream-json adapter, and Claude accounts.
- `server/providers/endpoints.js` / `model-catalog.js`: One endpoint table; live model lists.
- `server/providers/provider-registry.js`: Central multi-account round-robin key rotator.
- `server/provider-router.js`: Task classifier; builds scoring context and applies decisions.
- `server/routing/engine.js`: 12-factor scoring and the strategy implementations.
- `server/routing/circuit-breaker.js`: Per-provider circuit with tiered recovery.
- `server/routing/model-lockout.js`: Per-`provider:model` isolation on 404/429.
- `server/routing/catalog.js`: Cost tiers and flat-rate/free classification.
- `server/context/compressor.js`: Prompt compression engines.
- `server/sse-writer.js`: Frame-batched SSE writer.
- `server/net/pool.js`: Shared agents, cached DNS, provider pre-warming.
- `server/settings.js`: Machine-derived resource budget — schema, clamping, presets.
- `server/vector/store.js`: Packed float32 index — contiguous matrix, dot-product top-K.
- `server/runtime/mac-runtime.js`: Apple Silicon governor — pressure, saturation, QoS, containment.
- `server/runtime/ollama-governor.js`: Local model residency — eviction and fit checks.
- `scripts/launch.js`: Sizes the Node runtime to the host before starting the server.
- `server/moa/llm-call.js`: Resilient multi-agent LLM executor with keep-alive connection pooling.
- `scripts/`: Executable verification for the three subsystems above.
- `public/`: The workbench (vanilla ES modules, no build step).
- `desktop/`: The native desktop app (PySide6) and its packaging.
- `public/mobile/`: Standalone mobile PWA dispatch app.
- `scripts/version.js`: One version across `package.json`, the app and the changelog; release notes.
- `.github/workflows/desktop.yml`: Builds, tests and releases the desktop apps.
- `CHANGELOG.md`: What changed in each release.

---

## 🙏 Credits

The routing architecture — combo strategies, three-layer resilience, decision headers and
compression staging — is adapted from
[OmniRoute](https://github.com/diegosouzapw/OmniRoute) by Diego Souza (MIT). This is a
much smaller implementation targeting sixteen providers rather than 290, and it deliberately
omits the parts that need infrastructure this app doesn't have.

---

## 📄 License

MIT

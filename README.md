# ⚡ Swarm IDE — Multi-Provider Unlimited-Token AI Coder

A high-performance, multi-provider AI coding environment with **unlimited-token key rotation**, a **simplified mobile-first UI**, **mobile remote task dispatch**, and **Apple Silicon runtime optimization**.

---

## 🌟 Key Features

1. **Multi-Account Unlimited-Token Key Rotation**
   - Seamlessly rotates across multiple API keys per provider (`GROQ_API_KEY_1`, `GROQ_API_KEY_2`, etc.)
   - Automatically handles 429 rate-limits by cooling down the specific account and advancing to the next key.
   - Supports **9 AI providers**: Groq, Google Gemini, NVIDIA NIM, Moonshot Kimi, Cohere Command, Claude Code (subprocess), HuggingFace, OpenRouter, and local Ollama.

2. **Simplified Mobile-First Desktop & Web UI**
   - Clean, chat-centric 2-column interface (collapsible sidebar + main chat).
   - Responsive breakpoints (desktop, tablet, mobile) with swipe gestures.
   - Code blocks with syntax highlighting and instant one-click copy buttons.
   - Interactive live HTML/CSS render preview panel.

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

---

## 🚀 Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Copy environment template and add your API keys
cp .env.example .env

# 3. Start the server
npm run dev

# For LAN access (mobile phone dispatch):
npm run dev:lan
```

- **Desktop IDE**: [http://localhost:3000](http://localhost:3000)
- **Mobile PWA**: [http://<your-lan-ip>:3000/mobile/](http://<your-lan-ip>:3000/mobile/)

---

## 🔑 Multi-Account Setup

Add multiple API keys to your `.env` file using numbered suffixes:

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

The point of this section is that the optimization is *checkable*:

```bash
npm run mac:check
```

```
PASS  taskpolicy clamps accepted — utility / background / maintenance all exec cleanly
PASS  background QoS reaches the efficiency cluster — default 1344ms vs background 6110ms (4.55× slower)
PASS  memory telemetry sampled — 82% free · 7.0GB available · 373MB swap · pressure=normal
PASS  concurrency budget derived — remote=10 local=1 background=3 (power=ac, load=idle)
PASS  sampler stays cheap — 19 forks / 12 ticks = 1.58 per tick → ~4.8/min idle
PASS  wrapped subprocess executes (node) — stdout 42
```

**QoS is real, not decorative.** Background work is clamped with
`taskpolicy -c background -b -t 1`, which relocates it to the efficiency cluster — a
measured 4.5× slowdown on a pure-CPU loop, which is the *proof* it left the P-cores.
A startup probe execs every clamp before the app relies on it; if any is rejected,
wrapping is disabled and commands run bare. Userland cannot raise QoS, so the
`interactive` level honestly wraps nothing instead of pretending to boost.

**The governor doesn't heat the machine itself.** It used to fork five processes every
5s — 60/minute, forever, on battery, with nobody using the app. Now the hot path is a
single `sysctl` carrying free %, kernel pressure level, swap and compressor state;
`vm_stat`, thermal and power-source probes are staged across ticks; and the cadence
backs off from 5s to 20s when no requests are in flight. ~4.8 forks/minute idle. The
sampler reports its own measured cost at `/api/runtime`.

**Heat signal that works on ARM.** `pmset -g therm` almost never reports
`CPU_Speed_Limit` on Apple Silicon, so the thermal gate read `nominal` no matter how hot
the package got. Sustained CPU saturation from `os.loadavg()` (free, no fork) is the
signal that actually tracks it, and it now drives local-vs-remote routing, the
concurrency budget and the QoS clamps.

| Machine state | Effect |
|---------------|--------|
| Memory pressure critical | Local generation suspended, background work stopped |
| SoC saturated | Generation routed to a hosted provider, background clamped to `maintenance` |
| On battery | Background concurrency reduced |
| Healthy | Foreground work keeps full P-core priority |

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
npm run check              # all three suites
npm run mac:check          # Apple Silicon QoS, telemetry, sampler cost  (7 checks)
npm run routing:check      # circuit breaker, lockout, scoring, strategies (32 checks)
npm run compression:check  # compression safety first, ratios second     (23 checks)
```

`mac:check` runs against the real machine and exits non-zero on failure, so a regression
like the one that once made every wrapped subprocess exit 64 gets caught before it ships.
`routing:check` and `compression:check` are pure logic — no network, no keys.

---

## ⚙️ Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `ROUTING_STRATEGY` | `auto` | Default strategy (see table above) |
| `ROUTING_PRIORITY` | built-in order | Comma-separated provider order for `priority` |
| `ROUTING_PRICES` | — | JSON `{provider:{costPer1kUsd}}` to supply real prices |
| `COMPRESSION_MODE` | `balanced` | `off` / `lite` / `balanced` / `aggressive` |
| `BREAKER_FAILURE_THRESHOLD` | `4` | Failures in the window before a circuit opens |
| `BREAKER_WINDOW_MS` | `120000` | Rolling failure window |
| `MAC_RUNTIME_SAMPLE_MS` | `5000` | Governor cadence while active |
| `MAC_RUNTIME_IDLE_SAMPLE_MS` | `20000` | Governor cadence when idle |
| `<PROVIDER>_DAILY_CAP` | per-provider | Daily request cap per account |

---

## 🛠 Project Architecture

- `server.js`: Express web server, SSE streaming, dispatch task queue, static routes.
- `server/providers/provider-registry.js`: Central multi-account round-robin key rotator.
- `server/provider-router.js`: Task classifier; builds scoring context and applies decisions.
- `server/routing/engine.js`: 12-factor scoring and the strategy implementations.
- `server/routing/circuit-breaker.js`: Per-provider circuit with tiered recovery.
- `server/routing/model-lockout.js`: Per-`provider:model` isolation on 404/429.
- `server/routing/catalog.js`: Cost tiers and flat-rate/free classification.
- `server/context/compressor.js`: Prompt compression engines.
- `server/runtime/mac-runtime.js`: Apple Silicon governor — pressure, saturation, QoS.
- `server/moa/llm-call.js`: Resilient multi-agent LLM executor with keep-alive connection pooling.
- `scripts/`: Executable verification for the three subsystems above.
- `public/`: Simplified desktop IDE interface.
- `public/mobile/`: Standalone mobile PWA dispatch app.

---

## 🙏 Credits

The routing architecture — combo strategies, three-layer resilience, decision headers and
compression staging — is adapted from
[OmniRoute](https://github.com/diegosouzapw/OmniRoute) by Diego Souza (MIT). This is a
much smaller implementation targeting nine providers rather than 290, and it deliberately
omits the parts that need infrastructure this app doesn't have.

---

## 📄 License

MIT

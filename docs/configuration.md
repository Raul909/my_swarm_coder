# Configuration

Part of [Swarm IDE](../README.md). API keys, accounts and environment variables.

## Multi-Account Setup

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

## Environment Variables

Anything in Resource Settings can also be set here; the UI wins if both are present.
These are read from the environment the server starts in; `.env` is read for API keys
only.

| Variable | Default | Purpose |
|----------|---------|---------|
| `BIND_HOST` / `PORT` | `127.0.0.1` / `3000` | Where the server listens (`npm run dev:lan` sets `0.0.0.0`) |
| `SWARM_DATA_DIR` | the checkout | Where state, accounts, `.env` and the usage ledger live |
| `SWARM_REQUIRE_LOGIN` | off | `1` requires sign-in on this computer too |
| `SWARM_REQUIRE_LOCAL_AUTH` | off | `1`: a request from this computer with no session (and no launch-link cookie) answers 401. The desktop app turns it on; it stays off for `npm start` so scripts like `bin/opencode-cli.js` keep working |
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

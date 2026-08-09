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
   - Monitors unified memory pressure (`memory_pressure -Q`), swap usage (`sysctl vm.swapusage`), and thermal throttling (`pmset -g therm`).
   - Automatically throttles local Ollama execution under heavy pressure to prevent swap thrashing, routing queries to remote cloud providers instead.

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
| `/api/runtime` | `GET` | Apple Silicon memory pressure & thermal state |

---

## 🛠 Project Architecture

- `server.js`: Express web server, SSE streaming, dispatch task queue, static routes.
- `server/providers/provider-registry.js`: Central multi-account round-robin key rotator.
- `server/provider-router.js`: Intelligent task classifier and provider router.
- `server/runtime/mac-runtime.js`: Apple Silicon memory governor and thermal monitor.
- `server/moa/llm-call.js`: Resilient multi-agent LLM executor with keep-alive connection pooling.
- `public/`: Simplified desktop IDE interface.
- `public/mobile/`: Standalone mobile PWA dispatch app.

---

## 📄 License

MIT

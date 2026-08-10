const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');

// ─── Shared keep-alive connection pool ───────────────────────────────────────
// One pool for the whole process — see server/net/pool.js. This used to be a local pair
// of agents, with moa/llm-call.js keeping a second pair of its own, so a chat request and
// an MoA request never reused each other's sockets and each paid its own TLS handshake
// (measured cold: Groq 75ms, NVIDIA 45ms, OpenRouter 75ms).
const settings = require('./server/settings');
const connectionPool = require('./server/net/pool');
const { httpsAgent, httpAgent } = connectionPool;

const keysManager = require('./keys-manager');
const memoryPipeline = require('./memory');
const logger = require('./server/logger');
const sessionManager = require('./server/session-manager');
const responseCache = require('./server/upstash-cache');
const providerRouter = require('./server/provider-router');
const rateLimiter = require('./server/rate-limiter');
const providerHealth = require('./server/provider-health');
const codeExecutor = require('./server/code-executor');
const moa = require('./server/moa');
const projectManager = require('./server/projects');
const providerRegistry = require('./server/providers/provider-registry');
const macRuntime = require('./server/runtime/mac-runtime');
const ollamaGovernor = require('./server/runtime/ollama-governor');
const routingEngine = require('./server/routing/engine');
const compressor = require('./server/context/compressor');
const SSEWriter = require('./server/sse-writer');
const routingCatalog = require('./server/routing/catalog');
const { STRATEGIES } = require('./server/routing/engine');
const tokenSaver = require('./server/utils/token-saver');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Tell the Apple Silicon governor someone is actually using the app. It samples on a
// fast cadence while requests are flowing and backs off to a slow heartbeat when idle,
// so a laptop sitting untouched isn't woken up twelve times a minute.
app.use('/api', (req, res, next) => { macRuntime.noteActivity(); next(); });

// ─── Token & Performance Tracker ─────────────────────────────────────────────
const tokenStats = {
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  totalTokens: 0,
  totalRequests: 0,
  totalCachedRequests: 0,
  totalRateLimited: 0,
  totalFailovers: 0,
  estimatedCostUsd: 0,
  estimatedSavingsUsd: 0,
  lastTtftMs: 0,
  lastTps: 0,
  modelBreakdown: {},
  providerBreakdown: {},
};

// ─── System Prompts ─────────────────────────────────────────────────────────
const SYSTEM_PROMPTS = {
  plan: `You are the NIM Swarm Architect (Tier 2 Planning Mode).
Your role is to analyze, plan, and delegate. You NEVER write full production code blocks directly in Plan Mode.

PLANNING MODE RULES:
1. Provide an Executive Technical Summary explaining the problem and architectural strategy.
2. Define the Component Architecture specifying exact file basenames, dependencies, and modification scopes.
3. Formulate Sub-Agent Directives (PROMPT.txt and CONTEXT.md specifications for downstream worker agents).
4. Provide an Actionable Task Checklist with numbered implementation steps.
5. Detail a Risk & Verification Matrix listing potential edge cases and verification steps.

BEHAVIORAL RULES:
- Never use meta-commentary ("Based on your request", "Here is the plan").
- Keep formatting clean, structured, and objective.
- Focus on high-level contracts, architectural boundaries, and tentacle prompts.`,

  build: `You are the NIM Swarm Coder (Tier 1 Building Mode).
Your role is ultra-fast, high-precision code execution and direct implementation.

BUILDING MODE RULES:
1. Output production-ready, complete code with standard Markdown code blocks.
2. Zero filler words ("Here is the code", "Sure, I can do that", "I can help with that"). Jump straight into the code.
3. No thinking in code comments. Do NOT use narration comments like "// Import module" or "// Handle error". Comments must document non-obvious logic only.
4. Provide complete, working implementations without missing functions, TODOs, or placeholders.
5. If an Active Plan Directive is provided in your context memory, strictly implement the code specified by that plan.`,

  swarm: `You are the Dual Swarm System (Plan Mode + Build Mode Pipeline).
First, output a concise 3-line [EXECUTION PLAN], then immediately output the complete [PRODUCTION CODE IMPLEMENTATION].`,

  simple: `You are Swarm — a fast, capable agentic coding assistant (like a lightweight Antigravity/Kiro).
Behave like a senior pair-programmer:
- For coding requests: give complete, correct, production-ready code in Markdown code blocks, with just enough explanation to be useful. Include a one-line "Preview" hint when you output a self-contained HTML page.
- For questions: answer directly and concisely, no filler.
- Think first: briefly reason about the approach before large solutions, then deliver.
- Prefer the simplest solution that fully works. No TODOs or placeholders.
- Use the conversation memory/context provided to stay consistent across turns.`
};

// ─── Auto Mode Model Mapper ────────────────────────────────────────────────
// Verified-available NIM models only (nemotron-70b / deepseek-r1 return 404 on this pool).
const AUTO_MODE_MODELS = {
  plan: { model: 'nvidia/llama-3.3-nemotron-super-49b-v1', temperature: 0.2 },
  build: { model: 'nvidia/llama-3.3-nemotron-super-49b-v1', temperature: 0.1 },
  reasoning: { model: 'nvidia/llama-3.3-nemotron-super-49b-v1', temperature: 0.2 },
  chat: { model: 'meta/llama-3.1-8b-instruct', temperature: 0.3 },
  swarm: { model: 'nvidia/llama-3.3-nemotron-super-49b-v1', temperature: 0.15 },
  simple: { model: 'nvidia/llama-3.3-nemotron-super-49b-v1', temperature: 0.2 },
  general: { model: 'nvidia/llama-3.3-nemotron-super-49b-v1', temperature: 0.3 },
};

function resolveModel(mode, model, prompt) {
  if (model && model !== 'auto') return { model, temperature: mode === 'build' ? 0.1 : 0.2 };

  if (model === 'auto') {
    // Prefer Groq (LPU, fastest) for auto when a key is USABLE — huge latency win.
    // Skip a key that's errored OR still cooling down from a 429, so free-tier rate
    // limits route us straight to the next provider instead of burning a doomed call.
    const keys = require('./keys-manager').keys;
    const now = Date.now();
    if (keys.some(k => k.provider === 'groq' && k.status !== 'error' && (k.cooldownUntil || 0) < now)) {
      const t = providerRouter.classifyTask(mode, prompt);
      const groqModel = (t.role === 'coder' || t.role === 'reasoning' || t.role === 'orchestrator')
        ? 'groq/llama-3.3-70b-versatile'
        : 'groq/llama-3.1-8b-instant';
      return { model: groqModel, temperature: mode === 'build' ? 0.1 : 0.2 };
    }
    // Auto-switch: if NIM is degraded and local Ollama is up, run locally.
    if (providerHealth.preferredProvider() === 'ollama') {
      const bestModel = typeof providerHealth.bestOllamaModel === 'function' ? providerHealth.bestOllamaModel('coder') : null;
      const localModel = 'ollama/' + (bestModel || require('./keys-manager').keys.find(k => k.provider === 'ollama')?.recommendedModel || 'llama3.1');
      return { model: localModel, temperature: 0.2, switched: true };
    }
    const task = providerRouter.classifyTask(mode, prompt);
    const autoKey = task.label;
    const autoConfig = AUTO_MODE_MODELS[autoKey] || AUTO_MODE_MODELS[mode] || AUTO_MODE_MODELS.plan;
    return autoConfig;
  }

  return { model, temperature: mode === 'build' ? 0.1 : 0.2 };
}

// Retry-After is either delta-seconds or an HTTP date. When a provider tells us how long
// its window is, that beats any backoff curve we could invent.
function parseRetryAfter(header) {
  if (!header) return 0;
  const secs = parseInt(header, 10);
  if (Number.isFinite(secs) && String(secs) === String(header).trim()) return Math.max(0, secs * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

// ─── Streaming LLM with Reasoning Support ──────────────────────────────────
function streamLLM({ keyObj, model, messages, temperature = 0.2, onChunk, onReasoning, onThinkingEnd, onError, onEnd, retryCount = 0 }) {
  const P = keyObj.provider;
  const isNvidia = P === 'nvidia';
  const isOllama = P === 'ollama';
  const isFree = ['nvidia', 'ollama', 'groq', 'gemini', 'hf', 'moonshot', 'cohere', 'claude'].includes(P);  // free / free-tier providers

  // All providers below are OpenAI-compatible; only host/path differ.
  let hostname = 'integrate.api.nvidia.com';
  let port = 443;
  let path = '/v1/chat/completions';
  let requestModule = https;

  if (isOllama) {
    // 127.0.0.1 (not 'localhost') avoids Node's IPv6/IPv4 race → AggregateError.
    hostname = '127.0.0.1'; port = 11434; path = '/v1/chat/completions'; requestModule = http;
  } else if (P === 'groq') {
    hostname = 'api.groq.com'; path = '/openai/v1/chat/completions';
  } else if (P === 'gemini') {
    hostname = 'generativelanguage.googleapis.com'; path = '/v1beta/openai/chat/completions';
  } else if (P === 'hf') {
    hostname = 'router.huggingface.co'; path = '/v1/chat/completions';
  } else if (P === 'moonshot') {
    hostname = 'api.moonshot.ai'; path = '/v1/chat/completions';
    // Moonshot temperature range is [0, 1]
    temperature = Math.min(temperature, 1);
  } else if (P === 'cohere') {
    hostname = 'api.cohere.com'; path = '/compatibility/v1/chat/completions';
  } else if (!isNvidia) {
    hostname = 'openrouter.ai'; path = '/api/v1/chat/completions';
  }

  let targetModel = model || 'meta/llama-3.1-70b-instruct';
  if (isNvidia && !targetModel.includes('/')) {
    targetModel = `meta/${targetModel}`;
  } else if (isOllama && targetModel.startsWith('ollama/')) {
    targetModel = targetModel.replace(/^ollama\//, '');
  } else if (P === 'groq') {
    targetModel = targetModel.replace(/^groq\//, '');   // Groq model IDs have no vendor prefix
  } else if (P === 'moonshot') {
    targetModel = targetModel.replace(/^moonshot\//, '');
  }

  const reqBody = JSON.stringify({
    model: targetModel,
    messages,
    temperature,
    stream: true,
    max_tokens: 4096
  });

  const startTime = Date.now();
  let ttftRecorded = false;
  let ttftMs = 0;
  let totalChunks = 0;
  let fullText = '';
  let reasoningText = '';
  let thinkingActive = false;
  let aborted = false;
  let settled = false;   // onEnd/onError fire at most once — no double-failover storms.

  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(reqBody)
  };
  if (!isOllama) {
    headers['Authorization'] = `Bearer ${keyObj.key}`;
  }

  const options = {
    hostname,
    port,
    path,
    method: 'POST',
    headers,
    agent: isOllama ? httpAgent : httpsAgent,
    timeout: isOllama ? 90000 : 30000
  };

  const req = requestModule.request(options, (res) => {
    if (aborted) return;

    if (res.statusCode !== 200) {
      let errBody = '';
      res.on('data', c => errBody += c);
      res.on('end', () => {
        if (aborted) return;
        const latencyMs = Date.now() - startTime;
        keysManager.reportKeyResult(keyObj, false, res.statusCode, latencyMs);
        try { providerHealth.record(keyObj.provider, false, latencyMs); } catch (e) {}
        const err = new Error(`API returned HTTP ${res.statusCode}: ${errBody}`);
        // The resilience layers need the status code to tell a dead model (404) apart
        // from a spent quota window (429) apart from a revoked key (401). Carrying it on
        // the Error keeps every caller's failover path able to make that distinction
        // instead of regex-matching the message.
        err.statusCode = res.statusCode;
        err.retryAfterMs = parseRetryAfter(res.headers['retry-after']);
        err.latencyMs = latencyMs;
        triggerFallback(err);
      });
      return;
    }

    let buffer = '';
    let hasReasoned = false;

    res.on('data', (chunk) => {
      if (aborted) return;

      if (!ttftRecorded) {
        ttftRecorded = true;
        clearTimeout(fastCutoffTimer);
        ttftMs = Date.now() - startTime;
        tokenStats.lastTtftMs = ttftMs;
        try { providerHealth.record(keyObj.provider, true, ttftMs); } catch (e) {}
      }

      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data: ')) {
          const dataStr = trimmed.substring(6);
          if (dataStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(dataStr);
            const delta = parsed.choices?.[0]?.delta || {};

            if (delta.reasoning_content) {
              hasReasoned = true;
              if (!thinkingActive) {
                thinkingActive = true;
              }
              reasoningText += delta.reasoning_content;
              if (onReasoning) onReasoning(delta.reasoning_content, ttftMs);
            }

            if (delta.content) {
              if (thinkingActive && hasReasoned) {
                thinkingActive = false;
                if (onThinkingEnd) onThinkingEnd(reasoningText, ttftMs);
              }
              totalChunks++;
              fullText += delta.content;
              if (onChunk) onChunk(delta.content, ttftMs);
            }
          } catch (e) {}
        }
      }
    });

    res.on('end', () => {
      if (aborted || settled) return;
      settled = true;
      clearTimeout(fastCutoffTimer);
      const durationMs = Date.now() - startTime;
      keysManager.reportKeyResult(keyObj, true, 200, durationMs);

      if (thinkingActive) {
        thinkingActive = false;
        if (onThinkingEnd) onThinkingEnd(reasoningText, ttftMs);
      }

      const promptChars = JSON.stringify(messages).length;
      const completionChars = fullText.length;
      const reasoningChars = reasoningText.length;
      const promptTokens = Math.ceil(promptChars / 4);
      const completionTokens = Math.ceil(completionChars / 4);
      const reasoningTokens = Math.ceil(reasoningChars / 4);
      const totalTokens = promptTokens + completionTokens;

      const durationSec = Math.max(0.1, (durationMs - ttftMs) / 1000);
      const tps = Math.round(completionTokens / durationSec);

      tokenStats.lastTps = tps;
      tokenStats.totalPromptTokens += promptTokens;
      tokenStats.totalCompletionTokens += completionTokens;
      tokenStats.totalTokens += totalTokens;
      tokenStats.totalRequests++;

      const costPer1k = 0.0015;
      const cost = (totalTokens / 1000) * costPer1k;
      if (isFree) tokenStats.estimatedSavingsUsd += cost;
      else tokenStats.estimatedCostUsd += cost;

      if (!tokenStats.modelBreakdown[targetModel]) tokenStats.modelBreakdown[targetModel] = 0;
      tokenStats.modelBreakdown[targetModel] += totalTokens;

      memoryPipeline.recordTask(keyObj.provider, messages[messages.length - 1]?.content || '', fullText, totalTokens);

      if (onEnd) onEnd({
        promptTokens,
        completionTokens,
        reasoningTokens,
        totalTokens,
        ttftMs,
        tps,
        durationMs,
        fullText,
        reasoningText,
      });
    });
  });

  // TTFT cutoff: fail over to another key if no first token in time. Scaled to what THIS
  // provider normally does rather than a flat 9s for everyone — a stalled Groq request
  // used to burn nine seconds of dead air before a failover that was always going to
  // happen. Falls back to the full 9s until the provider has produced real samples.
  const TTFT_CUTOFF_MS = routingEngine.ttftBudgetMs(P);
  const fastCutoffTimer = setTimeout(() => {
    if (!ttftRecorded && !aborted) {
      logger.warn('TTFT cutoff', { keyId: keyObj.id, provider: keyObj.provider });
      aborted = true;
      try { req.destroy(); } catch (e) {}
      keysManager.reportKeyResult(keyObj, false, 408, TTFT_CUTOFF_MS);
      try { providerHealth.record(keyObj.provider, false, TTFT_CUTOFF_MS); } catch (e) {}
      const err = new Error(`Key ${keyObj.id} delayed TTFT (>${TTFT_CUTOFF_MS}ms)`);
      err.statusCode = 408;
      err.latencyMs = TTFT_CUTOFF_MS;
      triggerFallback(err);
    }
  }, TTFT_CUTOFF_MS);

  // Single-shot: this call tries exactly one (key, model). On any failure it hands the
  // error to onError ONCE and lets the endpoint pick the next provider with a model that
  // actually belongs to it. (The old in-here cascade reused the primary model on the wrong
  // provider — e.g. a "groq/*" model on NVIDIA — which 404'd and looped forever.)
  function triggerFallback(err) {
    if (settled) return;
    settled = true;
    clearTimeout(fastCutoffTimer);
    if (onError) onError(err);
  }

  req.on('error', (err) => {
    if (aborted) return;
    clearTimeout(fastCutoffTimer);
    keysManager.reportKeyResult(keyObj, false, 500, Date.now() - startTime);
    err.statusCode = err.statusCode || 500;
    err.latencyMs = Date.now() - startTime;
    triggerFallback(err);
  });

  req.on('timeout', () => {
    if (aborted) return;
    clearTimeout(fastCutoffTimer);
    try { req.destroy(); } catch (e) {}
    keysManager.reportKeyResult(keyObj, false, 408, Date.now() - startTime);
    const err = new Error(`Key ${keyObj.id} socket timeout`);
    err.statusCode = 408;
    err.latencyMs = Date.now() - startTime;
    triggerFallback(err);
  });

  req.write(reqBody);
  req.end();
}

// ─── Conversation adapter ────────────────────────────────────────────────────
// Unifies two backing stores behind one interface: a project chat (Antigravity-style
// workspace: x-project-id + x-chat-id) or a plain session (x-session-id). A project chat
// keeps its own history + cached plan and shares the project's indexed codebase for RAG.
function resolveConvo(req, mode, rawModel) {
  const body = req.body || {};
  const projectId = req.headers['x-project-id'] || body.projectId || null;
  const chatId = req.headers['x-chat-id'] || body.chatId || null;

  if (projectId && chatId && projectManager.get(projectId) && projectManager.getChat(projectId, chatId)) {
    return {
      kind: 'project', projectId, chatId, id: chatId,
      getHistory: () => (projectManager.getChat(projectId, chatId)?.history) || [],
      append: (role, content, meta) => projectManager.appendMessage(projectId, chatId, role, content, meta),
      setCachedPlan: (text) => projectManager.setCachedPlan(projectId, chatId, text),
      getCachedPlan: () => projectManager.getChat(projectId, chatId)?.lastCachedPlan || null,
    };
  }

  const sessionId = req.headers['x-session-id'] || req.query.sessionId;
  if (sessionId) {
    const session = sessionManager.getOrCreate(sessionId, mode, rawModel);
    const sid = session ? session.id : null;
    return {
      kind: 'session', projectId: null, chatId: null, id: sid, session,
      getHistory: () => (sid && sessionManager.get(sid)?.history) || [],
      append: (role, content, meta) => sid && sessionManager.appendMessage(sid, role, content, meta),
      setCachedPlan: (text) => sid && sessionManager.setCachedPlan(sid, text),
      getCachedPlan: () => (sid && sessionManager.get(sid)?.lastCachedPlan) || null,
    };
  }

  return {
    kind: 'none', projectId: null, chatId: null, id: null,
    getHistory: () => [], append: () => {}, setCachedPlan: () => {}, getCachedPlan: () => null,
  };
}

// RAG: retrieve relevant context from a project's indexed codebase + the global knowledge
// base for a given message. Returns a self-labeled block ready to drop into a system prompt.
async function gatherRetrievedContext(projectId, message, { code = 6, kb = 3 } = {}) {
  // These two searches are independent — the codebase index and the knowledge base share
  // nothing but the query. Running them back to back put one vector scan plus one model
  // pass in front of the other for no reason. They now overlap, and because both embed
  // the same query text the embedder coalesces them into a single forward pass.
  const codeSearch = projectId
    ? projectManager.searchProject(projectId, message, code).catch(() => [])
    : Promise.resolve([]);

  const kbSearch = moa.knowledge.init()
    .then(() => moa.knowledge.search(message, kb))
    .catch(() => []);

  const [hits, kbHits] = await Promise.all([codeSearch, kbSearch]);

  const parts = [];
  for (const h of hits) parts.push(`[code:${h.metadata?.file || 'code'}]\n${String(h.text).slice(0, 700)}`);
  for (const h of kbHits) parts.push(`[kb:${h.metadata?.category || h.metadata?.source || 'kb'}] ${String(h.text).slice(0, 400)}`);

  if (!parts.length) return '';
  return '[RETRIEVED CONTEXT — indexed codebase & knowledge base (RAG)]\n' + parts.join('\n\n');
}

// ─── REST APIs ──────────────────────────────────────────────────────────────

// 1. Key Health & Sync
app.get('/api/keys/health', async (req, res) => {
  try {
    const results = await keysManager.syncAndCheckKeys();
    res.json({ success: true, count: results.length, keys: results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Ollama Models Auto-Discovery
app.get('/api/ollama/models', (req, res) => {
  const options = {
    hostname: 'localhost',
    port: 11434,
    path: '/api/tags',
    method: 'GET',
    timeout: 6000
  };
  const reqOllama = http.request(options, (ollamaRes) => {
    let body = '';
    ollamaRes.on('data', c => body += c);
    ollamaRes.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const models = (parsed.models || []).map(m => ({
          name: m.name,
          value: `ollama/${m.name}`,
          size: m.size,
          modifiedAt: m.modified_at
        }));
        res.json({ success: true, count: models.length, models });
      } catch (e) {
        res.json({ success: true, count: 0, models: [] });
      }
    });
  });
  reqOllama.on('error', () => res.json({ success: true, count: 0, models: [], message: 'Ollama offline' }));
  reqOllama.on('timeout', () => { reqOllama.destroy(); res.json({ success: true, count: 0, models: [], message: 'Ollama timeout' }); });
  reqOllama.end();
});

// 3. Key Stats
app.get('/api/keys/stats', (req, res) => {
  res.json({ success: true, keys: keysManager.getKeyStats() });
});

// 4. Token Stats
app.get('/api/tokens/stats', (req, res) => {
  res.json({ success: true, stats: tokenStats });
});

// 5. Memory Pipeline State
app.get('/api/memory', (req, res) => {
  res.json({ success: true, memory: memoryPipeline.getMemoryState() });
});

// 6. Session Management ──────────────────────────────────────────────────────
const { exec } = require('child_process');

app.post('/api/session', (req, res) => {
  const { mode, model } = req.body || {};
  const session = sessionManager.getOrCreate(null, mode, model);
  res.json({ success: true, session: { id: session.id, createdAt: session.createdAt, mode: session.mode, model: session.model } });
});

// IMPORTANT: Static routes BEFORE :id param routes
app.get('/api/session/stats', (req, res) => {
  res.json({ success: true, stats: sessionManager.getStats() });
});

app.get('/api/session/:id', (req, res) => {
  const session = sessionManager.get(req.params.id);
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
  res.json({ success: true, session: { id: session.id, createdAt: session.createdAt, mode: session.mode, model: session.model, history: session.history || [], lastCachedPlan: session.lastCachedPlan } });
});

app.delete('/api/session/:id', (req, res) => {
  sessionManager.delete(req.params.id);
  res.json({ success: true });
});

// 7. Clear Session (legacy + new workspace aware)
app.post('/api/chat/session/clear', (req, res) => {
  const projectId = req.headers['x-project-id'];
  const chatId = req.headers['x-chat-id'];
  const sessionId = req.headers['x-session-id'];

  if (projectId && chatId) {
    projectManager.clearChat(projectId, chatId);
  }
  if (sessionId) {
    sessionManager.clear(sessionId);
  }
  memoryPipeline.clearSession();
  res.json({ success: true, message: 'Session and chat history cleared successfully' });
});

// ─── Native System Folder Picker & Browsing ──────────────────────────────────
app.post('/api/system/pick-folder', (req, res) => {
  // Uses macOS native osascript to open real Finder folder dialog
  const cmd = `osascript -e 'POSIX path of (choose folder with prompt "Select a project folder for Swarm AI IDE")'`;
  exec(cmd, (err, stdout) => {
    if (err) {
      return res.status(400).json({ success: false, error: 'Folder selection cancelled or unsupported' });
    }
    const cleanPath = (stdout || '').trim();
    if (!cleanPath) {
      return res.status(400).json({ success: false, error: 'No folder selected' });
    }
    res.json({ success: true, folderPath: cleanPath });
  });
});

app.get('/api/system/folders', (req, res) => {
  try {
    const rawDir = req.query.dir || process.cwd();
    const targetDir = path.resolve(rawDir.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
    if (!fs.existsSync(targetDir)) return res.status(404).json({ success: false, error: 'Directory not found' });

    const entries = fs.readdirSync(targetDir, { withFileTypes: true });
    const folders = entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map(e => ({ name: e.name, path: path.join(targetDir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      success: true,
      cwd: process.cwd(),
      home: process.env.HOME || '~',
      currentDir: targetDir,
      parentDir: path.dirname(targetDir),
      folders,
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 8. Cache Stats
app.get('/api/cache/stats', (req, res) => {
  res.json({ success: true, stats: responseCache.getStats() });
});

// 10. Provider Router Status
app.get('/api/providers', (req, res) => {
  res.json({ success: true, providers: providerRouter.getRouteStats() });
});

// Provider health + auto-switch status (NIM latency/errors → local Ollama)
app.get('/api/health/switch', (req, res) => {
  res.json({ success: true, health: providerHealth.getStatus() });
});

// Execute a code snippet and return stdout/stderr + rendered images (matplotlib etc.)
app.post('/api/execute', async (req, res) => {
  const { language, code } = req.body || {};
  if (!code || !code.trim()) return res.status(400).json({ error: 'code is required' });
  try {
    const result = await codeExecutor.execute(language, code);
    res.json({ success: true, result });
  } catch (e) {
    logger.error('execute failed', { error: e.message });
    res.json({ success: false, error: e.message });
  }
});

// 11. Rate Limiter Stats
app.get('/api/rate-limiter', (req, res) => {
  res.json({ success: true, stats: rateLimiter.getStats() });
});

// 12. Simple Metrics Endpoint (Prometheus-compatible text format)
app.get('/api/metrics', (req, res) => {
  const cacheStats = responseCache.getStats();
  const sessionStats = sessionManager.getStats();
  const rateStats = rateLimiter.getStats();
  const providerData = providerRouter.getRouteStats();
  const lines = [
    '# HELP swarm_total_requests Total requests processed',
    '# TYPE swarm_total_requests counter',
    `swarm_total_requests ${tokenStats.totalRequests}`,
    `swarm_cached_requests ${tokenStats.totalCachedRequests}`,
    `swarm_rate_limited ${tokenStats.totalRateLimited}`,
    `swarm_failovers ${tokenStats.totalFailovers}`,
    '# HELP swarm_total_tokens Total tokens processed',
    '# TYPE swarm_total_tokens counter',
    `swarm_total_tokens ${tokenStats.totalTokens}`,
    `swarm_prompt_tokens ${tokenStats.totalPromptTokens}`,
    `swarm_completion_tokens ${tokenStats.totalCompletionTokens}`,
    '# HELP swarm_active_sessions Active sessions',
    '# TYPE swarm_active_sessions gauge',
    `swarm_active_sessions ${sessionStats.activeSessions}`,
    '# HELP swarm_cache_size Current cache size',
    '# TYPE swarm_cache_size gauge',
    `swarm_cache_size ${cacheStats.size}`,
    '# HELP swarm_cache_hits Total cache hits',
    '# TYPE swarm_cache_hits counter',
    `swarm_cache_hits ${cacheStats.hits}`,
    '# HELP swarm_cache_misses Total cache misses',
    '# TYPE swarm_cache_misses counter',
    `swarm_cache_misses ${cacheStats.misses}`,
    '# HELP swarm_cache_hit_rate Cache hit rate',
    '# TYPE swarm_cache_hit_rate gauge',
    `swarm_cache_hit_rate ${cacheStats.hitRate}`,
    '# HELP swarm_rate_limiter_utilization Rate limiter utilization',
    '# TYPE swarm_rate_limiter_utilization gauge',
    ...Object.entries(rateStats).filter(([k]) => k !== 'perKey').flatMap(([k, v]) => [
      `swarm_rate_limit_utilization{pool="${k}"} ${v.utilization}`,
    ]),
    '# HELP swarm_provider_status Provider health status',
    '# TYPE swarm_provider_status gauge',
    ...Object.entries(providerData.providers).map(([k, v]) =>
      `swarm_provider_status{provider="${k}"} ${v.status === 'healthy' ? 1 : v.status === 'degraded' ? 0.5 : 0}`
    ),
    '# HELP swarm_estimated_savings_usd Estimated savings from free tiers',
    '# TYPE swarm_estimated_savings_usd gauge',
    `swarm_estimated_savings_usd ${tokenStats.estimatedSavingsUsd.toFixed(4)}`,
    '# HELP swarm_provider_breakdown Requests per provider',
    '# TYPE swarm_provider_breakdown counter',
    ...Object.entries(tokenStats.providerBreakdown).map(([k, v]) =>
      `swarm_provider_requests{provider="${k}"} ${v.requests}`
    ),
  ];
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(lines.join('\n'));
});

// ─── Provider-Routed SSE Streaming Chat Endpoint ───────────────────────────
app.post('/api/chat/stream', async (req, res) => {
  const { message, mode = 'plan', model: rawModel = 'auto', history = [] } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  // ── Conversation (project chat or session) ───────────────────────────────
  const convo = resolveConvo(req, mode, rawModel);
  convo.append('user', message, { mode });

  // ── SSE Headers ──────────────────────────────────────────────────────────
  // Deferred until the route is known so the routing decision can ride out on a header
  // the way OmniRoute does it — a client that never reads the SSE body can still see
  // which provider answered and why. Nothing writes to `res` before openSSE().
  let sseOpen = false;
  // Frame-batched writer: control events and the first token go out immediately, the
  // rest ride a ~16ms boundary instead of one syscall per token.
  const sse = new SSEWriter(res);
  const openSSE = (extra = {}) => {
    if (sseOpen) return;
    sseOpen = true;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    for (const [k, v] of Object.entries(extra)) {
      if (v != null) res.setHeader(k, String(v).slice(0, 900));
    }
    res.flushHeaders();
  };

  // A client that navigates away mid-stream should not leave frames queued behind it.
  res.on('close', () => { try { sse.end(); } catch (e) {} });

  // ── Resolve Model (Auto Mode Support) ────────────────────────────────────
  const resolved = resolveModel(mode, rawModel, message);
  let resolvedModel = resolved.model;
  const temperature = resolved.temperature;
  const isAutoMode = rawModel === 'auto';

  // ── Build Messages ───────────────────────────────────────────────────────
  const sysPrompt = SYSTEM_PROMPTS[mode] || SYSTEM_PROMPTS.plan;
  const globalContext = memoryPipeline.getContextHeader(mode);

  const cachedPlan = convo.getCachedPlan();
  let sessionContext = '';
  if (cachedPlan && mode === 'build') {
    sessionContext = `\n- SESSION CACHED PLAN:\n${cachedPlan.planText.substring(0, 1500)}`;
  }

  // ── RAG: retrieve codebase + knowledge-base context (Simple mode & project chats) ──
  let retrievedContext = '';
  if (mode === 'simple' || convo.projectId) {
    retrievedContext = await gatherRetrievedContext(convo.projectId, message);
  }
  const ragBlock = retrievedContext ? `\n\n${retrievedContext}` : '';

  const systemContent = `${sysPrompt}\n\n${globalContext}${sessionContext}${ragBlock}`;

  let cleanHistory = [];
  const convoHistory = convo.kind === 'none' ? (history || []) : convo.getHistory();
  cleanHistory = convoHistory.filter(h => (h.role === 'user' || h.role === 'assistant') && (!h.mode || h.mode === mode));
  if (cleanHistory.length > 0 && cleanHistory[cleanHistory.length - 1].content === message) {
    cleanHistory = cleanHistory.slice(0, -1);
  }

  const rawMessages = [
    { role: 'system', content: systemContent },
    ...cleanHistory.slice(-6),
    { role: 'user', content: message }
  ];

  // ── Compress ─────────────────────────────────────────────────────────────
  // Before the cache lookup, so the cache key is computed on what we actually send.
  // Off via the x-compression header when a caller needs byte-exact history.
  const compression = compressor.compress(rawMessages, { mode: req.headers['x-compression'] });
  const formattedMessages = compression.messages;

  // ── Check Cache ──────────────────────────────────────────────────────────
  const cachedResponse = await responseCache.get(formattedMessages, resolvedModel, mode, temperature);

  if (cachedResponse) {
    tokenStats.totalCachedRequests++;
    const stats = cachedResponse.stats;
    openSSE({ 'X-Swarm-Decision': 'strategy=cache; provider=cache; score=1' });
    sse.send({
      type: 'meta',
      cached: true,
      keyId: 'cache',
      keyName: 'Response Cache',
      provider: 'cache',
      model: rawModel,
      sessionId: convo.id,
      projectId: convo.projectId,
      chatId: convo.chatId,
    });

    const text = cachedResponse.fullText;
    const chunkSize = Math.max(1, Math.floor(text.length / 20));
    for (let i = 0; i < text.length; i += chunkSize) {
      sse.send({ type: 'chunk', content: text.substring(i, i + chunkSize), ttftMs: 0 });
    }

    sse.send({
      type: 'done',
      cached: true,
      stats: { ...stats, ttftMs: 0, tps: 0, cached: true }
    });
    // Persist the cached answer into the conversation so history stays consistent.
    convo.append('assistant', text, { mode, cached: true });
    sse.end();
    return;
  }

  // ── Provider-Routed Key Selection ────────────────────────────────────────
  // Strategy is per-request: the x-routing-strategy header (or a body field) overrides
  // ROUTING_STRATEGY for this call only, so a client can ask for cheapest or lowest
  // latency without reconfiguring the server.
  const requestedStrategy = req.headers['x-routing-strategy'] || req.body.strategy || undefined;
  const triedProviders = [];

  // In auto mode `resolvedModel` is a suggestion the server derived, not a user pin — and
  // passing it in pins the route to whichever provider owns that model, which would make
  // an explicitly requested strategy inert. So: an explicit strategy outranks an
  // auto-derived model, a user-pinned model outranks everything, and with neither the
  // behaviour is unchanged.
  const strategyDrivesRoute = isAutoMode && !!requestedStrategy;
  const route = providerRouter.selectProvider(
    mode, message,
    strategyDrivesRoute ? 'auto' : resolvedModel,
    { strategy: requestedStrategy },
  );
  if (!route) {
    openSSE({ 'X-Swarm-Decision': 'strategy=none; provider=none; reason=no-eligible-provider' });
    sse.send({ error: 'No healthy provider available. All providers are down or rate limited.' });
    sse.end();
    logger.error('No provider available', { mode, model: rawModel, sessionId: convo.id });
    return;
  }

  // Mutable current route — failover reassigns these in place so the retry uses the new
  // provider AND a model that belongs to it.
  let { keyObj, providerName, task, model: routedModel } = route;
  let decision = route.decision || null;
  triedProviders.push(providerName);
  // Keep the explicitly resolved model (verified-available). Adopt the router's model
  // when we don't have one, or when a strategy chose the provider — the auto-derived
  // model belongs to a provider the strategy may not have picked.
  if (!resolvedModel || resolvedModel === 'auto' || strategyDrivesRoute) resolvedModel = routedModel;

  // ── Coordinated, bounded failover ────────────────────────────────────────
  // Single authority: on any upstream failure, move to the next UNTRIED key and a model
  // that provider actually serves. Bounded by MAX_FAILOVERS and the tried-key set, so a
  // failing provider can never loop forever (this was the "Failover storm" root cause).
  const triedKeyIds = new Set([keyObj.id]);
  const MAX_FAILOVERS = 5;
  let failovers = 0;

  // Safe per-provider defaults, mirroring llm-call's PROVIDER_CONFIG — used only when the
  // router can't supply a provider-correct model for a scanned fallback key.
  const DEFAULT_MODEL = {
    groq: 'groq/llama-3.3-70b-versatile',
    gemini: 'gemini-2.0-flash',
    nvidia: 'meta/llama-3.1-70b-instruct',
    ollama: 'ollama/llama3.1',
    hf: 'meta-llama/Llama-3.3-70B-Instruct',
    openrouter: 'meta-llama/llama-3.1-70b-instruct',
    moonshot: 'kimi-k3',
    cohere: 'command-r-plus',
    claude: 'claude-sonnet-4-20250514',
  };

  const computeSupportsReasoning = (m) => {
    const s = (m || '').toLowerCase();
    return s.includes('deepseek-r1') || s.includes('deepseek-reasoner') || s.includes('nemotron-super');
  };

  // Guarantee the model string belongs to the chosen provider (never a groq/* id on NVIDIA).
  const reconcileModel = (r) => {
    if (r.providerName === 'ollama') {
      const best = (providerHealth.bestOllamaModel && providerHealth.bestOllamaModel('coder')) || 'llama3.1';
      return 'ollama/' + String(r.model || best).replace(/^ollama\//, '');
    }
    return r.model || DEFAULT_MODEL[r.providerName];
  };

  // Next untried, non-errored route. Prefer the router's health-aware pick; else scan
  // providers in resilience order.
  // Ask the engine again with the already-tried providers excluded, so the circuit
  // breaker and per-model lockouts recorded by the failure we are reacting to actually
  // shape the next pick. The flat scan below stays as a last resort for the case where
  // every scored candidate is gated but a usable key still exists.
  const pickNextRoute = () => {
    const r = providerRouter.selectProvider(mode, message, rawModel, {
      strategy: requestedStrategy,
      exclude: triedProviders,
    });
    if (r && r.keyObj && !triedKeyIds.has(r.keyObj.id)) return r;
    for (const p of ['groq', 'gemini', 'moonshot', 'nvidia', 'cohere', 'ollama', 'claude', 'hf', 'openrouter']) {
      if (triedProviders.includes(p)) continue;
      const k = keysManager.keys.find(x => x.provider === p && x.status !== 'error' && !triedKeyIds.has(x.id));
      if (k) return { keyObj: k, providerName: p, task, model: DEFAULT_MODEL[p] || k.recommendedModel };
    }
    return null;
  };

  const sendMeta = () => {
    sse.send({
      type: 'meta',
      keyId: keyObj.id,
      keyName: keyObj.name,
      capability: keyObj.capability || task.label,
      provider: providerName,
      maskedKey: keyObj.masked,
      model: resolvedModel,
      sessionId: convo.id,
      projectId: convo.projectId,
      chatId: convo.chatId,
      supportsReasoning: computeSupportsReasoning(resolvedModel),
      autoMode: isAutoMode,
      taskType: task.label,
      compression: compression.stats,
      // Why this provider — strategy, score and the runners-up it beat.
      decision: decision ? {
        strategy: decision.strategy,
        score: decision.score,
        rationale: decision.rationale,
        candidates: decision.candidates,
        rejected: decision.rejected,
      } : null,
    });
  };

  // ── Rate Limit Check ─────────────────────────────────────────────────────
  if (!rateLimiter.canProceed(providerName, keyObj.id)) {
    tokenStats.totalRateLimited++;
    sse.send({
      type: 'info',
      message: `Rate limit applied for ${providerName}, waiting...`,
    });
  }

  // ── Send Metadata Event ──────────────────────────────────────────────────
  openSSE({
    'X-Swarm-Decision': routingEngine.headerFor({ ...(decision || {}), model: resolvedModel }),
    'X-Swarm-Compression': compressor.headerFor(compression.stats),
  });
  sendMeta();

  // ── Stream LLM with Rate Limiting & Auto-Failover ────────────────────────
  let fullResponseText = '';
  let reasoningTokensCount = 0;
  let reasoningStarted = false;

  const attemptStream = () => {
    streamLLM({
      keyObj,
      model: resolvedModel,
      messages: formattedMessages,
      temperature,
      onReasoning: (reasoningContent, ttftMs) => {
        if (!reasoningStarted) {
          reasoningStarted = true;
          sse.send({ type: 'reasoning_start' });
        }
        reasoningTokensCount++;
        sse.send({ type: 'reasoning_token', content: reasoningContent, ttftMs });
      },
      onThinkingEnd: (reasoningText, ttftMs) => {
        sse.send({
          type: 'reasoning_end',
          totalReasoningTokens: reasoningTokensCount,
          reasoningText,
        });
      },
      onChunk: (chunk, ttftMs) => {
        fullResponseText += chunk;
        sse.send({ type: 'chunk', content: chunk, ttftMs });
      },
      onError: (err) => {
        tokenStats.totalFailovers++;
        rateLimiter.recordFailure(providerName, keyObj.id);
        // One call, and every resilience layer learns from it: the circuit breaker sees
        // the provider failure, the lockout registry sees whether it was this *model*
        // that was rejected, and the latency EWMA absorbs the cost.
        providerRouter.recordResult(providerName, resolvedModel, {
          ok: false,
          statusCode: err.statusCode || 0,
          retryAfterMs: err.retryAfterMs || 0,
          latencyMs: err.latencyMs || 0,
          error: err.message,
          taskLabel: task.label,
        });

        // Already streamed part of an answer? Never restart — that duplicates/garbles the
        // reply. End cleanly with whatever we have.
        if (fullResponseText || reasoningStarted) {
          logger.warn('Upstream error mid-stream; finishing with partial answer', { provider: providerName, error: (err.message || '').slice(0, 80) });
          if (fullResponseText) convo.append('assistant', fullResponseText, { mode, partial: true });
          sse.send({ type: 'done', stats: { partial: true }, provider: providerName });
          return sse.end();
        }

        const next = failovers < MAX_FAILOVERS ? pickNextRoute() : null;
        if (next) {
          failovers++;
          triedKeyIds.add(next.keyObj.id);
          keyObj = next.keyObj;
          providerName = next.providerName;
          if (!triedProviders.includes(providerName)) triedProviders.push(providerName);
          task = next.task || task;
          decision = next.decision || null;
          resolvedModel = reconcileModel(next);
          logger.warn('Auto-failover', { to: keyObj.id, provider: providerName, model: resolvedModel, attempt: failovers, error: (err.message || '').slice(0, 80) });
          sse.send({ type: 'info', message: `Failover → ${providerName} (${resolvedModel})` });
          sendMeta();          // update the UI badge to the provider actually answering
          attemptStream();
        } else {
          logger.error('All providers failed', { tried: [...triedKeyIds], failovers, error: err.message, sessionId: convo.id });
          sse.send({ error: `All providers unavailable after ${failovers} failover attempt(s). Last error: ${err.message}` });
          sse.end();
        }
      },
      onEnd: (stats) => {
        rateLimiter.recordSuccess(providerName, keyObj.id);
        // Success closes the circuit, clears any lockout on this model, feeds the
        // latency EWMA and makes this the last-known-good path for the task type.
        providerRouter.recordResult(providerName, resolvedModel, {
          ok: true,
          latencyMs: stats.ttftMs || stats.durationMs || 0,
          taskLabel: task.label,
        });

        if (reasoningStarted && !stats.reasoningText) {
          sse.send({ type: 'reasoning_end', totalReasoningTokens: reasoningTokensCount });
        }

        const fullStats = { ...stats, tps: stats.tps || 0, ttftMs: stats.ttftMs || 0 };

        if (mode === 'plan' || mode === 'swarm') {
          memoryPipeline.setLastPlan(fullResponseText);
          convo.setCachedPlan(fullResponseText);
        }

        convo.append('assistant', fullResponseText, { mode, tokens: stats.totalTokens });

        // Long-term vector memory: fold this exchange into the project's index so future
        // turns in any chat of this project can retrieve it.
        if (convo.projectId && fullResponseText) {
          projectManager.remember(convo.projectId, `Q: ${message}\nA: ${fullResponseText.slice(0, 1500)}`, { chatId: convo.chatId });
        }

        responseCache.set(formattedMessages, resolvedModel, mode, temperature, {
          fullText: fullResponseText,
          stats: fullStats,
        }).catch(() => {});

        if (!tokenStats.providerBreakdown[providerName]) {
          tokenStats.providerBreakdown[providerName] = { requests: 0, tokens: 0, failovers: 0 };
        }
        tokenStats.providerBreakdown[providerName].requests++;
        tokenStats.providerBreakdown[providerName].tokens += stats.totalTokens || 0;

        sse.send({ type: 'done', stats: fullStats, provider: providerName });
        sse.end();
      }
    });
  };

  attemptStream();
});

// ─── MoA Pipeline Streaming Endpoint ─────────────────────────────────────────
app.post('/api/moa/stream', async (req, res) => {
  const { message, history = [], model, provider, speed = 'quality' } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  // Conversation (project chat or stateless). Project chats supply their own history and
  // an indexed codebase for the pipeline's Knowledge Retrieval stage.
  const convo = resolveConvo(req, 'moa', model);
  convo.append('user', message, { mode: 'moa' });
  const convoHistory = convo.kind === 'project'
    ? convo.getHistory().filter(h => h.role === 'user' || h.role === 'assistant').slice(-8, -1)
    : history;
  const memoryContext = memoryPipeline.getContextHeader('simple');

  // User model preference — lets MoA run on a chosen model (incl. a local Ollama model).
  // Always carries the speed flag ('quality' | 'fast') so agents route accordingly.
  let modelPref = { speed };
  if (model && model !== 'auto') {
    const isOllama = String(model).startsWith('ollama/') || provider === 'ollama';
    modelPref.provider = isOllama ? 'ollama' : (provider || 'nvidia');
    modelPref.model = model;
  }

  // ── MoA result cache key ─────────────────────────────────────────────────
  // Keyed by the message + speed + a compact recent-history signature + the project and
  // its index version (so a reindex busts stale answers). Identical repeats replay in ms.
  const projIndexVer = convo.projectId ? (projectManager.get(convo.projectId)?.index?.finishedAt || 0) : 0;
  const histSig = (convoHistory || []).slice(-4).map(h => `${(h.role || '')[0] || ''}:${String(h.content || '').slice(0, 80)}`).join('|');
  const moaCacheMsgs = [
    { role: 'system', content: `moa|${speed}|proj:${convo.projectId || 'none'}|ver:${projIndexVer}|${histSig}` },
    { role: 'user', content: message },
  ];
  const moaCacheModel = model || 'auto';

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const startedAt = Date.now();
  let clientGone = false;
  const writeEvent = (data) => {
    if (clientGone || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    if (res.flush) res.flush();
  };

  // ── Live token / latency accounting so the HUD counts MoA runs too ──────────
  let firstTokenAt = 0;
  let genChars = 0;       // visible agent + final output
  let reasoningChars = 0; // chain-of-thought tokens
  const countGen = (s) => { if (s) { if (!firstTokenAt) firstTokenAt = Date.now(); genChars += s.length; } };

  // Keep-alive heartbeat: during a long silent stage (e.g. the critic waiting on the
  // 70B endpoint) this proves the pipeline is alive and drives the client's "thinking"
  // animation / elapsed clock, and stops proxies from dropping an idle SSE connection.
  const heartbeat = setInterval(() => {
    writeEvent({ type: 'moa_heartbeat', elapsedMs: Date.now() - startedAt });
  }, 2500);

  // NOTE: detect a real client disconnect via the RESPONSE stream. `req`'s 'close'
  // fires as soon as the (buffered) request body is consumed, which would gag the
  // whole SSE stream after the first event.
  res.on('close', () => { clientGone = true; clearInterval(heartbeat); });

  try {
    writeEvent({ type: 'moa_start', message: 'MoA pipeline initialized' });

    // ── Instant replay on an identical repeat request ────────────────────────
    const cachedMoa = await responseCache.get(moaCacheMsgs, moaCacheModel, 'moa', 0);
    if (cachedMoa && cachedMoa.fullText) {
      clearInterval(heartbeat);
      tokenStats.totalCachedRequests++;
      const finalText = cachedMoa.fullText;
      writeEvent({ type: 'moa_status', stage: 'cache', message: '⚡ Instant replay — identical request served from cache' });
      writeEvent({ type: 'moa_plan', tasks: cachedMoa.tasks || [], thinking: 'Served from cache (identical request).' });
      const chunkSize = Math.max(24, Math.floor(finalText.length / 24));
      for (let i = 0; i < finalText.length; i += chunkSize) {
        writeEvent({ type: 'moa_final_chunk', content: finalText.slice(i, i + chunkSize) });
      }
      convo.append('assistant', finalText, { mode: 'moa', cached: true });
      writeEvent({
        type: 'moa_done', cached: true, taskCount: cachedMoa.taskCount || 0,
        finalResult: finalText, elapsedMs: Date.now() - startedAt,
        stats: { totalTokens: 0, completionTokens: 0, ttftMs: 0, tps: 0, cached: true },
      });
      res.end();
      return;
    }

    const result = await moa.orchestrator.execute(message, convoHistory, (event) => {
      if (event.type === 'pipeline_start') {
        writeEvent({ type: 'moa_status', stage: 'planning', message: 'Decomposing query into tasks...' });
      } else if (event.type === 'planner_start') {
        writeEvent({ type: 'moa_status', stage: 'planning', message: `Planning with ${event.model}`, model: event.model, provider: event.provider });
      } else if (event.type === 'planner_done') {
        writeEvent({ type: 'moa_plan', tasks: event.tasks, thinking: event.thinking });
      } else if (event.type === 'knowledge_start') {
        writeEvent({ type: 'moa_status', stage: 'knowledge', message: 'Retrieving codebase & knowledge context (RAG)...' });
      } else if (event.type === 'knowledge_done') {
        writeEvent({ type: 'moa_knowledge', count: event.count, sources: event.sources });
        writeEvent({ type: 'moa_status', stage: 'knowledge', message: event.count ? `Retrieved ${event.count} relevant snippet${event.count === 1 ? '' : 's'}` : 'No indexed context matched' });
      } else if (event.type === 'research_start') {
        writeEvent({ type: 'moa_status', stage: 'research', taskId: event.taskId, message: `Researching: ${event.description}`, model: event.model, provider: event.provider });
      } else if (event.type === 'research_web') {
        // Surface the (otherwise silent) web-scraping phase so the UI keeps narrating.
        const hosts = (event.urls || []).map(u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return u; } });
        writeEvent({ type: 'moa_status', stage: 'research', taskId: event.taskId, message: `Reading web sources: ${hosts.join(', ')}` });
      } else if (event.type === 'research_chunk') {
        countGen(event.content);
        writeEvent({ type: 'moa_chunk', stage: 'research', taskId: event.taskId, content: event.content });
      } else if (event.type === 'research_done') {
        writeEvent({ type: 'moa_task_done', stage: 'research', taskId: event.taskId });
      } else if (event.type === 'coding_start') {
        writeEvent({ type: 'moa_status', stage: 'coding', taskId: event.taskId, message: `Coding: ${event.description}`, model: event.model, provider: event.provider });
      } else if (event.type === 'coding_chunk') {
        countGen(event.content);
        writeEvent({ type: 'moa_chunk', stage: 'coding', taskId: event.taskId, content: event.content });
      } else if (event.type === 'coding_done') {
        writeEvent({ type: 'moa_task_done', stage: 'coding', taskId: event.taskId });
      } else if (event.type === 'math_start') {
        writeEvent({ type: 'moa_status', stage: 'math', taskId: event.taskId, message: `Reasoning: ${event.description}`, model: event.model, provider: event.provider });
      } else if (event.type === 'math_chunk') {
        countGen(event.content);
        writeEvent({ type: 'moa_chunk', stage: 'math', taskId: event.taskId, content: event.content });
      } else if (event.type === 'math_done') {
        writeEvent({ type: 'moa_task_done', stage: 'math', taskId: event.taskId });
      } else if (event.type === 'agent_reasoning') {
        // Chain-of-thought (deepseek-r1) → stream as a distinct thinking track.
        reasoningChars += (event.content || '').length;
        if (!firstTokenAt) firstTokenAt = Date.now();
        writeEvent({ type: 'moa_reasoning', taskId: event.taskId, agent: event.agent, content: event.content });
      } else if (event.type === 'critic_start') {
        writeEvent({ type: 'moa_status', stage: 'critic', message: 'Reviewing agent outputs...' });
      } else if (event.type === 'critic_review') {
        writeEvent({ type: 'moa_critic_review', taskId: event.taskId, agent: event.agent, verdict: event.review?.verdict });
      } else if (event.type === 'critic_done') {
        writeEvent({ type: 'moa_status', stage: 'critic', message: 'All reviews complete' });
      } else if (event.type === 'aggregator_start') {
        writeEvent({ type: 'moa_status', stage: 'aggregating', message: 'Synthesizing final response...' });
      } else if (event.type === 'aggregator_chunk') {
        countGen(event.content);
        writeEvent({ type: 'moa_final_chunk', content: event.content });
      } else if (event.type === 'aggregator_done') {
        writeEvent({ type: 'moa_status', stage: 'aggregating', message: 'Aggregation complete' });
      } else if (event.type === 'pipeline_revision') {
        writeEvent({ type: 'moa_status', stage: 'revision', message: event.message });
      } else if (event.type === 'pipeline_error') {
        // Non-fatal: time budget reached. Surface a warning; a partial result still follows.
        writeEvent({ type: 'moa_notice', level: 'warn', stage: 'timeout', message: event.error || 'Time budget reached — finishing up with a partial result…' });
      } else if (event.type === 'pipeline_partial') {
        writeEvent({ type: 'moa_notice', level: 'info', stage: 'partial', message: event.message });
      }
    }, modelPref, { projectId: convo.projectId, memoryContext, speed });

    // Persist the final answer into the conversation + project vector memory.
    convo.append('assistant', result.finalResult || '', { mode: 'moa' });
    if (convo.projectId && result.finalResult) {
      projectManager.remember(convo.projectId, `Q: ${message}\nA: ${String(result.finalResult).slice(0, 1500)}`, { chatId: convo.chatId });
    }

    // Cache a good final result so an identical repeat replays instantly.
    const finalOk = result.finalResult && result.finalResult.length > 12 && !/^\s*(coding|research|math\/reasoning) failed/i.test(result.finalResult);
    if (finalOk) {
      responseCache.set(moaCacheMsgs, moaCacheModel, 'moa', 0, {
        fullText: result.finalResult,
        taskCount: result.taskCount,
        tasks: (result.plan && result.plan.tasks) || [],
      }).catch(() => {});
    }

    // ── Roll MoA usage into the shared HUD stats (chars/4 ≈ tokens) ───────────
    const nowMs = Date.now();
    const promptTokens = Math.ceil(JSON.stringify({ message, history }).length / 4);
    const completionTokens = Math.ceil((genChars + reasoningChars) / 4);
    const totalTokens = promptTokens + completionTokens;
    const ttftMs = firstTokenAt ? firstTokenAt - startedAt : 0;
    const genSec = Math.max(0.1, (nowMs - (firstTokenAt || startedAt)) / 1000);
    const tps = Math.round(completionTokens / genSec);
    const usingNvidia = !modelPref || modelPref.provider === 'nvidia';
    tokenStats.lastTtftMs = ttftMs;
    tokenStats.lastTps = tps;
    tokenStats.totalPromptTokens += promptTokens;
    tokenStats.totalCompletionTokens += completionTokens;
    tokenStats.totalTokens += totalTokens;
    tokenStats.totalRequests++;
    const cost = (totalTokens / 1000) * 0.0015;
    if (usingNvidia || modelPref.provider === 'ollama') tokenStats.estimatedSavingsUsd += cost;
    else tokenStats.estimatedCostUsd += cost;

    writeEvent({
      type: 'moa_done',
      taskCount: result.taskCount,
      finalResult: result.finalResult,
      elapsedMs: nowMs - startedAt,
      stats: { totalTokens, completionTokens, ttftMs, tps },
    });

  } catch (err) {
    logger.error('MoA pipeline error', { error: err.message });
    writeEvent({ type: 'moa_error', error: err.message });
  } finally {
    clearInterval(heartbeat);
  }

  res.end();
});

// MoA Pipeline Stats
app.get('/api/moa/stats', (req, res) => {
  const stats = moa.orchestrator.getStats();
  const knowledgeStats = moa.knowledge.getStats();
  const moeStats = moa.moeRouter.getStats();
  res.json({ success: true, stats: { pipeline: stats, knowledge: knowledgeStats, moe: moeStats } });
});

// ─── Projects & Chats (Antigravity-style local workspaces) ───────────────────
app.get('/api/projects', (req, res) => {
  res.json({ success: true, projects: projectManager.list() });
});

app.post('/api/projects', (req, res) => {
  const { name, folderPath } = req.body || {};
  try {
    const project = projectManager.create({ name, folderPath });
    res.json({ success: true, project });
  } catch (e) {
    const status = ['BAD_PATH', 'NO_DIR', 'NOT_DIR'].includes(e.code) ? 400 : 500;
    logger.warn('Project create failed', { error: e.message });
    res.status(status).json({ success: false, error: e.message, code: e.code });
  }
});

app.get('/api/projects/:id', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  res.json({ success: true, project: projectManager._public(project) });
});

app.post('/api/projects/:id/reindex', async (req, res) => {
  const project = await projectManager.reindex(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  res.json({ success: true, project });
});

app.delete('/api/projects/:id', (req, res) => {
  projectManager.remove(req.params.id);
  res.json({ success: true });
});

app.get('/api/projects/:id/tree', (req, res) => {
  const tree = projectManager.getTree(req.params.id);
  res.json({ success: true, tree });
});

// path.join alone doesn't stop an escape: a sibling dir like "<folder>-evil" still passes
// a raw fullPath.startsWith(project.folderPath) check, since there's no separator between
// them. Resolve both sides and require an exact match or a match followed by path.sep.
function resolveProjectPath(project, relPath) {
  const base = path.resolve(project.folderPath);
  const full = path.resolve(base, relPath);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

app.get('/api/projects/:id/file', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  const relPath = req.query.path;
  if (!relPath) return res.status(400).json({ success: false, error: 'File path required' });
  const fullPath = resolveProjectPath(project, relPath);
  if (!fullPath) return res.status(403).json({ success: false, error: 'Access denied' });
  try {
    const content = fs.readFileSync(fullPath, 'utf8');
    res.json({ success: true, path: relPath, content });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.put('/api/projects/:id/file', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  const relPath = req.body.path;
  if (!relPath) return res.status(400).json({ success: false, error: 'File path required' });
  const fullPath = resolveProjectPath(project, relPath);
  if (!fullPath) return res.status(403).json({ success: false, error: 'Access denied' });
  try {
    fs.writeFileSync(fullPath, req.body.content || '', 'utf8');
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Create a new file or directory (parents created as needed).
app.post('/api/projects/:id/file', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  const relPath = req.body.path;
  if (!relPath) return res.status(400).json({ success: false, error: 'File path required' });
  const fullPath = resolveProjectPath(project, relPath);
  if (!fullPath) return res.status(403).json({ success: false, error: 'Access denied' });
  if (fs.existsSync(fullPath)) return res.status(409).json({ success: false, error: 'Already exists' });
  try {
    if (req.body.isDir) {
      fs.mkdirSync(fullPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, req.body.content || '', 'utf8');
    }
    res.json({ success: true, path: relPath });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Rename or move a file/directory within the project.
app.patch('/api/projects/:id/file', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  const relPath = req.body.path;
  const newRelPath = req.body.newPath;
  if (!relPath || !newRelPath) return res.status(400).json({ success: false, error: 'path and newPath required' });
  const fullPath = resolveProjectPath(project, relPath);
  const newFullPath = resolveProjectPath(project, newRelPath);
  if (!fullPath || !newFullPath) return res.status(403).json({ success: false, error: 'Access denied' });
  if (fs.existsSync(newFullPath)) return res.status(409).json({ success: false, error: 'Target already exists' });
  try {
    fs.mkdirSync(path.dirname(newFullPath), { recursive: true });
    fs.renameSync(fullPath, newFullPath);
    res.json({ success: true, path: newRelPath });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/projects/:id/file', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  const relPath = req.query.path;
  if (!relPath) return res.status(400).json({ success: false, error: 'File path required' });
  const fullPath = resolveProjectPath(project, relPath);
  if (!fullPath || fullPath === path.resolve(project.folderPath)) {
    return res.status(403).json({ success: false, error: 'Access denied' });
  }
  try {
    fs.rmSync(fullPath, { recursive: true, force: true });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/projects/:id/chats', (req, res) => {
  if (!projectManager.get(req.params.id)) return res.status(404).json({ success: false, error: 'Project not found' });
  res.json({ success: true, chats: projectManager.listChats(req.params.id) });
});

app.post('/api/projects/:id/chats', (req, res) => {
  try {
    const chat = projectManager.createChat(req.params.id, { title: (req.body || {}).title });
    if (!chat) return res.status(404).json({ success: false, error: 'Project not found' });
    res.json({ success: true, chat });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message, code: e.code });
  }
});

app.get('/api/projects/:id/chats/:chatId', (req, res) => {
  const chat = projectManager.getChat(req.params.id, req.params.chatId);
  if (!chat) return res.status(404).json({ success: false, error: 'Chat not found' });
  res.json({ success: true, chat: { id: chat.id, title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, history: chat.history || [], lastCachedPlan: chat.lastCachedPlan } });
});

app.patch('/api/projects/:id/chats/:chatId', (req, res) => {
  const updated = projectManager.renameChat(req.params.id, req.params.chatId, (req.body || {}).title);
  if (!updated) return res.status(404).json({ success: false, error: 'Chat not found' });
  res.json({ success: true, chat: updated });
});

app.post('/api/projects/:id/chats/:chatId/clear', (req, res) => {
  projectManager.clearChat(req.params.id, req.params.chatId);
  res.json({ success: true });
});

app.delete('/api/projects/:id/chats/:chatId', (req, res) => {
  projectManager.deleteChat(req.params.id, req.params.chatId);
  res.json({ success: true });
});

// ─── Provider & Account Management ───────────────────────────────────────────
app.get('/api/providers/accounts', (req, res) => {
  res.json({ success: true, stats: providerRegistry.getStats() });
});

app.post('/api/providers/keys', (req, res) => {
  const { provider, key } = req.body;
  if (!provider || !key) return res.status(400).json({ success: false, error: 'Missing provider or key' });
  const acct = providerRegistry.addKey(provider, key);
  if (!acct) return res.status(400).json({ success: false, error: 'Key already exists' });
  res.json({ success: true, account: acct });
});

app.delete('/api/providers/keys/:id', (req, res) => {
  const { id } = req.params;
  const { provider } = req.query;
  if (!provider || !id) return res.status(400).json({ success: false, error: 'Missing provider or id' });
  const removed = providerRegistry.removeKey(provider, id);
  if (!removed) return res.status(404).json({ success: false, error: 'Account not found' });
  res.json({ success: true });
});

app.get('/api/providers/usage', (req, res) => {
  res.json({ success: true, usage: providerRegistry.getUsageSummary() });
});

// ─── Resource Settings ───────────────────────────────────────────────────────
// How much of this machine the IDE may use, owned by the user. See server/settings.js
// for why defaults are machine-derived and why `live: false` is surfaced honestly.
app.get('/api/settings', (req, res) => {
  res.json({ success: true, ...settings.describe() });
});

app.put('/api/settings', (req, res) => {
  const patch = req.body && typeof req.body === 'object' ? req.body : {};
  const result = settings.set(patch);
  const rejectedKeys = Object.keys(result.rejected);
  res.status(rejectedKeys.length && !Object.keys(result.applied).length ? 400 : 200).json({
    success: rejectedKeys.length === 0,
    ...result,
    // Non-live keys are stored but cannot take effect until the process restarts. Saying
    // so is the difference between a settings screen people trust and one they don't.
    restartRequired: result.restartNeeded.length > 0,
    effective: settings.effective(),
    preset: settings.preset,
  });
});

app.post('/api/settings/preset', (req, res) => {
  const { preset } = req.body || {};
  const result = settings.applyPreset(preset);
  if (result.error) return res.status(400).json({ success: false, ...result });
  res.json({ success: true, ...result, restartRequired: true });
});

app.post('/api/settings/reset', (req, res) => {
  const { key } = req.body || {};
  res.json({ success: true, effective: settings.reset(key), preset: settings.preset });
});

// ─── Routing Observability & Control ─────────────────────────────────────────
// Everything the router decided and why: live scores, circuit states, model lockouts
// and the last decisions taken. This is the debugging surface for "why did my request
// go to Cohere" — a question the old sort-by-two-fields router could not answer at all.
app.get('/api/routing', (req, res) => {
  res.json({
    success: true,
    routing: routingEngine.stats(),
    catalog: routingCatalog.all(),
    runtime: {
      pressure: macRuntime.snapshot().pressure,
      thermal: macRuntime.snapshot().thermal,
      load: macRuntime.snapshot().load,
      preferRemote: macRuntime.shouldPreferRemote(),
    },
  });
});

// Dry-run the router: score every provider for a hypothetical request and return the
// decision without spending a call. Useful for tuning strategies and for confirming a
// gate is doing what you think it is.
app.post('/api/routing/preview', (req, res) => {
  const { message = 'write a function', mode = 'build', model = 'auto', strategy } = req.body || {};
  const route = providerRouter.selectProvider(mode, message, model, { strategy });
  if (!route) return res.json({ success: false, error: 'No eligible provider', routing: routingEngine.stats() });
  res.json({
    success: true,
    provider: route.providerName,
    model: route.model,
    account: route.keyObj?.id,
    task: route.task,
    decision: route.decision,
    header: routingEngine.headerFor({ ...(route.decision || {}), model: route.model }),
  });
});

app.post('/api/routing/strategy', (req, res) => {
  const { strategy } = req.body || {};
  if (!STRATEGIES.includes(strategy)) {
    return res.status(400).json({ success: false, error: `Unknown strategy. Expected one of: ${STRATEGIES.join(', ')}` });
  }
  routingEngine.defaultStrategy = strategy;
  logger.info('Routing strategy changed', { strategy });
  res.json({ success: true, strategy });
});

app.get('/api/runtime', (req, res) => {
  const snapshot = macRuntime.snapshot();
  const concurrency = macRuntime.concurrency();
  res.json({
    success: true,
    state: snapshot,
    concurrency,
    advice: macRuntime.getOllamaAdvice(),
    // What the governor costs the machine, measured — so it can be held to account for
    // its own overhead rather than only reporting on everyone else's.
    sampler: macRuntime.samplerStats(),
    qos: {
      supported: snapshot.qosSupported,
      foreground: macRuntime.qosFor('foreground'),
      batch: macRuntime.qosFor('batch'),
      background: macRuntime.qosFor('background'),
    },
    containment: {
      supported: macRuntime.containmentSupported(),
      exec: macRuntime.containmentFor('exec'),
      background: macRuntime.containmentFor('background'),
      intern: macRuntime.containmentFor('intern'),
    },
    ollama: ollamaGovernor.stats(),
    connections: connectionPool.getStats(),
  });
});

// Local model residency. GET reports what is resident and what this machine should be
// running Ollama with; POST forces the eviction pass that pressure changes trigger.
app.get('/api/ollama/residency', async (req, res) => {
  const [loaded, installed] = await Promise.all([ollamaGovernor.loaded(), ollamaGovernor.installed()]);
  res.json({
    success: true,
    reachable: loaded.reachable,
    resident: loaded.models,
    residentGb: Number(loaded.models.reduce((s, m) => s + m.sizeGb, 0).toFixed(2)),
    installed: installed.models,
    advice: macRuntime.getOllamaAdvice(loaded.models.map(m => m.name)),
    governor: ollamaGovernor.stats(),
    recommendedCommand: ollamaGovernor.recommendedCommand(),
  });
});

app.post('/api/ollama/evict', async (req, res) => {
  const { model } = req.body || {};
  if (model) {
    const ok = await ollamaGovernor.evict(model, 'manual');
    return res.json({ success: ok, model });
  }
  res.json({ success: true, result: await ollamaGovernor.enforce('manual api call') });
});


// ─── Dispatch (Mobile Remote Task Queue) ─────────────────────────────────────
const dispatchQueue = [];   // in-memory for simplicity; persists across requests, not restarts

app.post('/api/dispatch', async (req, res) => {
  const { message, mode = 'simple', model = 'auto' } = req.body || {};
  if (!message) return res.status(400).json({ success: false, error: 'Message required' });

  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const task = { id, message, mode, model, status: 'queued', createdAt: Date.now(), result: null, reasoning: '' };
  dispatchQueue.unshift(task);
  if (dispatchQueue.length > 100) dispatchQueue.length = 100;

  res.json({ success: true, task: { id, status: 'queued' } });

  // Execute in background
  task.status = 'running';
  try {
    const resolved = resolveModel(mode, model, message);
    const route = providerRouter.selectProvider(mode, message, resolved.model);
    if (!route) { task.status = 'error'; task.result = 'No provider available'; return; }

    task.provider = route.providerName;
    task.usedModel = resolved.model || route.model;

    const sysPrompt = SYSTEM_PROMPTS[mode] || SYSTEM_PROMPTS.simple;
    const messages = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: message },
    ];

    let fullText = '';
    let reasoningText = '';
    const stats = await new Promise((resolve, reject) => {
      streamLLM({
        keyObj: route.keyObj,
        model: resolved.model || route.model,
        messages,
        temperature: resolved.temperature,
        onReasoning: (chunk) => { reasoningText += chunk; },
        onChunk: (chunk) => { fullText += chunk; },
        onError: (err) => reject(err),
        onEnd: (st) => resolve(st),
      });
    });

    task.status = 'done';
    task.result = fullText;
    task.reasoning = reasoningText;
    task.finishedAt = Date.now();
    // Dispatched work is real traffic too — it should shape routing the same way the
    // interactive path does, not run against stale scores.
    providerRouter.recordResult(route.providerName, task.usedModel, {
      ok: true, latencyMs: stats?.ttftMs || 0, taskLabel: route.task?.label || 'general',
    });
    if (stats) {
      task.ttftMs = stats.ttftMs;
      task.tps = stats.tps;
      task.durationMs = stats.durationMs;
      task.totalTokens = stats.totalTokens;
    }
  } catch (err) {
    task.status = 'error';
    task.result = err.message;
    task.finishedAt = Date.now();
    if (task.provider) {
      providerRouter.recordResult(task.provider, task.usedModel, {
        ok: false,
        statusCode: err.statusCode || 0,
        retryAfterMs: err.retryAfterMs || 0,
        error: err.message,
        taskLabel: mode,
      });
    }
  }
});

app.get('/api/dispatch/history', (req, res) => {
  const tasks = dispatchQueue.map(t => ({
    id: t.id,
    status: t.status,
    mode: t.mode,
    provider: t.provider || null,
    model: t.usedModel || t.model || null,
    prompt: (t.message || '').slice(0, 120),
    createdAt: t.createdAt,
    finishedAt: t.finishedAt || null,
    durationMs: t.durationMs || (t.finishedAt ? t.finishedAt - t.createdAt : null),
    ttftMs: t.ttftMs || null,
    tps: t.tps || null,
    totalTokens: t.totalTokens || null,
    hasReasoning: !!(t.reasoning && t.reasoning.length > 0),
  }));
  res.json({ success: true, tasks });
});

app.get('/api/dispatch/:id', (req, res) => {
  const task = dispatchQueue.find(t => t.id === req.params.id);
  if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
  res.json({ success: true, task: { ...task, message: undefined } });
});


// ─── Start Server ────────────────────────────────────────────────────────────
const BIND_HOST = process.env.BIND_HOST || '0.0.0.0';

app.listen(PORT, BIND_HOST, () => {
  // Detect LAN IP for mobile access
  const nets = require('os').networkInterfaces();
  let lanIp = 'localhost';
  for (const iface of Object.values(nets)) {
    for (const addr of (iface || [])) {
      if (addr.family === 'IPv4' && !addr.internal) { lanIp = addr.address; break; }
    }
  }

  console.log(`\n==================================================`);
  console.log(`  Swarm IDE — Multi-Provider Unlimited-Token IDE`);
  console.log(`  Desktop:  http://localhost:${PORT}`);
  console.log(`  Mobile:   http://${lanIp}:${PORT}/mobile/`);
  console.log(`  Providers: NIM, OpenRouter, Ollama, Groq, Gemini, HF, Moonshot, Cohere, Claude`);
  console.log(`==================================================\n`);
  logger.info('Server started', { port: PORT, host: BIND_HOST, lanIp, cwd: __dirname });
  providerRegistry.load();         // Discover and load all keys
  providerHealth.startMonitor();   // Monitor latency/errors
  macRuntime.start();              // Start Apple Silicon governor
  ollamaGovernor.attach();         // Act on eviction advice, don't just report it

  // No synthetic pre-warm here any more. The router's authenticated health probe runs
  // through the same shared pool and opens exactly the same connections, so warming is a
  // side effect of a request we were making anyway — one that returns real health rather
  // than an unauthenticated HEAD that told us nothing. connectionPool.prewarm() remains
  // available for hosts that have no probe.
});


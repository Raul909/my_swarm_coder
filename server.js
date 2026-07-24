const express = require('express');
const cors = require('cors');
const path = require('path');
const https = require('https');
const http = require('http');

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

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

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
    // Auto-switch: if NIM is degraded and local Ollama is up, run locally.
    if (providerHealth.preferredProvider() === 'ollama') {
      const local = providerHealth.ollama;
      const localModel = 'ollama/' + (require('./keys-manager').keys.find(k => k.provider === 'ollama')?.recommendedModel || 'qwen3.5:9b');
      return { model: localModel, temperature: 0.2, switched: true };
    }
    const task = providerRouter.classifyTask(mode, prompt);
    const autoKey = task.label;
    const autoConfig = AUTO_MODE_MODELS[autoKey] || AUTO_MODE_MODELS[mode] || AUTO_MODE_MODELS.plan;
    return autoConfig;
  }

  return { model, temperature: mode === 'build' ? 0.1 : 0.2 };
}

// ─── Streaming LLM with Reasoning Support ──────────────────────────────────
function streamLLM({ keyObj, model, messages, temperature = 0.2, onChunk, onReasoning, onThinkingEnd, onError, onEnd, retryCount = 0 }) {
  const isNvidia = keyObj.provider === 'nvidia';
  const isOllama = keyObj.provider === 'ollama';

  let hostname = 'integrate.api.nvidia.com';
  let port = 443;
  let path = '/v1/chat/completions';
  let requestModule = https;

  if (isOllama) {
    hostname = 'localhost';
    port = 11434;
    path = '/v1/chat/completions';
    requestModule = http;
  } else if (!isNvidia) {
    hostname = 'openrouter.ai';
    port = 443;
    path = '/api/v1/chat/completions';
    requestModule = https;
  }

  let targetModel = model || 'meta/llama-3.1-70b-instruct';
  if (isNvidia && !targetModel.includes('/')) {
    targetModel = `meta/${targetModel}`;
  } else if (isOllama && targetModel.startsWith('ollama/')) {
    targetModel = targetModel.replace(/^ollama\//, '');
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
        triggerFallback(new Error(`API returned HTTP ${res.statusCode}: ${errBody}`));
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
      if (aborted) return;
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
      if (isNvidia) tokenStats.estimatedSavingsUsd += cost;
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

  // TTFT cutoff: fail over to another key if no first token in time. Kept generous
  // enough that strong 49B/70B models under load aren't killed prematurely.
  const TTFT_CUTOFF_MS = 9000;
  const fastCutoffTimer = setTimeout(() => {
    if (!ttftRecorded && !aborted) {
      logger.warn('TTFT cutoff', { keyId: keyObj.id, provider: keyObj.provider });
      aborted = true;
      try { req.destroy(); } catch (e) {}
      keysManager.reportKeyResult(keyObj, false, 408, TTFT_CUTOFF_MS);
      try { providerHealth.record(keyObj.provider, false, TTFT_CUTOFF_MS); } catch (e) {}
      triggerFallback(new Error(`Key ${keyObj.id} delayed TTFT (>${TTFT_CUTOFF_MS}ms)`));
    }
  }, TTFT_CUTOFF_MS);

  function triggerFallback(err) {
    if (retryCount >= 4) {
      if (onError) onError(err);
      return;
    }
    try {
      const fallbackKey = keysManager.selectBestKey('build', messages[messages.length - 1]?.content || '', model);
      logger.warn('Failover', { attempt: retryCount + 1, fallbackKey: fallbackKey.id, error: err.message });
      streamLLM({
        keyObj: fallbackKey,
        model,
        messages,
        temperature,
        onChunk,
        onReasoning,
        onThinkingEnd,
        onError,
        onEnd,
        retryCount: retryCount + 1
      });
    } catch (fallbackErr) {
      if (onError) onError(err);
    }
  }

  req.on('error', (err) => {
    if (aborted) return;
    clearTimeout(fastCutoffTimer);
    keysManager.reportKeyResult(keyObj, false, 500, Date.now() - startTime);
    triggerFallback(err);
  });

  req.on('timeout', () => {
    if (aborted) return;
    clearTimeout(fastCutoffTimer);
    try { req.destroy(); } catch (e) {}
    keysManager.reportKeyResult(keyObj, false, 408, Date.now() - startTime);
    triggerFallback(new Error(`Key ${keyObj.id} socket timeout`));
  });

  req.write(reqBody);
  req.end();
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
  res.json({ success: true, session: { id: session.id, createdAt: session.createdAt, mode: session.mode, model: session.model, history: session.history.slice(-20), lastCachedPlan: session.lastCachedPlan } });
});

app.delete('/api/session/:id', (req, res) => {
  sessionManager.delete(req.params.id);
  res.json({ success: true });
});

// 7. Clear Session (legacy + new)
app.post('/api/chat/session/clear', (req, res) => {
  const sessionId = req.headers['x-session-id'];
  if (sessionId) {
    sessionManager.clear(sessionId);
  } else {
    memoryPipeline.clearSession();
  }
  res.json({ success: true, message: 'Session cache cleared successfully' });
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
  const sessionId = req.headers['x-session-id'] || req.query.sessionId;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  // ── Session Management ──────────────────────────────────────────────────
  let session = null;
  if (sessionId) {
    session = sessionManager.getOrCreate(sessionId, mode, rawModel);
    if (session) {
      sessionManager.appendMessage(session.id, 'user', message, { mode });
    }
  }

  // ── SSE Headers ──────────────────────────────────────────────────────────
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // ── Resolve Model (Auto Mode Support) ────────────────────────────────────
  const resolved = resolveModel(mode, rawModel, message);
  let resolvedModel = resolved.model;
  const temperature = resolved.temperature;
  const isAutoMode = rawModel === 'auto';

  // ── Build Messages ───────────────────────────────────────────────────────
  const sysPrompt = SYSTEM_PROMPTS[mode] || SYSTEM_PROMPTS.plan;
  const globalContext = memoryPipeline.getContextHeader(mode);

  let sessionContext = '';
  if (session && session.lastCachedPlan && mode === 'build') {
    sessionContext = `\n- SESSION CACHED PLAN:\n${session.lastCachedPlan.planText.substring(0, 1500)}`;
  }

  const systemContent = `${sysPrompt}\n\n${globalContext}${sessionContext}`;

  let cleanHistory = [];
  if (session) {
    cleanHistory = session.history.filter(h => h.role !== 'system' && (!h.mode || h.mode === mode));
    if (cleanHistory.length > 0 && cleanHistory[cleanHistory.length - 1].content === message) {
      cleanHistory = cleanHistory.slice(0, -1);
    }
  } else {
    cleanHistory = (history || []).filter(h => h.role === 'user' || h.role === 'assistant');
    if (cleanHistory.length > 0 && cleanHistory[cleanHistory.length - 1].content === message) {
      cleanHistory = cleanHistory.slice(0, -1);
    }
  }

  const formattedMessages = [
    { role: 'system', content: systemContent },
    ...cleanHistory.slice(-6),
    { role: 'user', content: message }
  ];

  // ── Check Cache ──────────────────────────────────────────────────────────
  const cachedResponse = await responseCache.get(formattedMessages, resolvedModel, mode, temperature);

  if (cachedResponse) {
    tokenStats.totalCachedRequests++;
    const stats = cachedResponse.stats;
    res.write(`data: ${JSON.stringify({
      type: 'meta',
      cached: true,
      keyId: 'cache',
      keyName: 'Response Cache',
      provider: 'cache',
      model: rawModel,
      sessionId: session ? session.id : null,
    })}\n\n`);

    const text = cachedResponse.fullText;
    const chunkSize = Math.max(1, Math.floor(text.length / 20));
    for (let i = 0; i < text.length; i += chunkSize) {
      res.write(`data: ${JSON.stringify({ type: 'chunk', content: text.substring(i, i + chunkSize), ttftMs: 0 })}\n\n`);
    }

    res.write(`data: ${JSON.stringify({
      type: 'done',
      cached: true,
      stats: { ...stats, ttftMs: 0, tps: 0, cached: true }
    })}\n\n`);
    if (res.flush) res.flush();
    res.end();
    return;
  }

  // ── Provider-Routed Key Selection ────────────────────────────────────────
  const route = providerRouter.selectProvider(mode, message, resolvedModel);
  if (!route) {
    res.write(`data: ${JSON.stringify({ error: 'No healthy provider available. All providers are down or rate limited.' })}\n\n`);
    res.end();
    logger.error('No provider available', { mode, model: rawModel, sessionId: session?.id });
    return;
  }

  const { keyObj, providerName, task, model: routedModel } = route;
  // Keep the explicitly resolved model (verified-available). Only adopt the router's
  // model if we somehow don't have one.
  if (!resolvedModel || resolvedModel === 'auto') resolvedModel = routedModel;
  const rl = resolvedModel.toLowerCase();
  const supportsReasoning = rl.includes('deepseek-r1') || rl.includes('deepseek-reasoner') || rl.includes('nemotron-super');

  // ── Rate Limit Check ─────────────────────────────────────────────────────
  if (!rateLimiter.canProceed(providerName, keyObj.id)) {
    tokenStats.totalRateLimited++;
    res.write(`data: ${JSON.stringify({
      type: 'info',
      message: `Rate limit applied for ${providerName}, waiting...`,
    })}\n\n`);
    if (res.flush) res.flush();
  }

  // ── Send Metadata Event ──────────────────────────────────────────────────
  res.write(`data: ${JSON.stringify({
    type: 'meta',
    keyId: keyObj.id,
    keyName: keyObj.name,
    capability: keyObj.capability || task.label,
    provider: providerName,
    maskedKey: keyObj.masked,
    model: resolvedModel,
    sessionId: session ? session.id : null,
    supportsReasoning,
    autoMode: isAutoMode,
    taskType: task.label,
  })}\n\n`);
  if (res.flush) res.flush();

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
          res.write(`data: ${JSON.stringify({ type: 'reasoning_start' })}\n\n`);
        }
        reasoningTokensCount++;
        res.write(`data: ${JSON.stringify({ type: 'reasoning_token', content: reasoningContent, ttftMs })}\n\n`);
        if (res.flush) res.flush();
      },
      onThinkingEnd: (reasoningText, ttftMs) => {
        res.write(`data: ${JSON.stringify({
          type: 'reasoning_end',
          totalReasoningTokens: reasoningTokensCount,
          reasoningText,
        })}\n\n`);
        if (res.flush) res.flush();
      },
      onChunk: (chunk, ttftMs) => {
        fullResponseText += chunk;
        res.write(`data: ${JSON.stringify({ type: 'chunk', content: chunk, ttftMs })}\n\n`);
        if (res.flush) res.flush();
      },
      onError: (err) => {
        tokenStats.totalFailovers++;
        rateLimiter.recordFailure(providerName, keyObj.id);
        providerRouter.recordFailure(providerName);

        const fallbackRoute = providerRouter.selectProvider(mode, message, rawModel);
        if (fallbackRoute && fallbackRoute.keyObj && fallbackRoute.keyObj.id !== keyObj?.id) {
          logger.warn('Auto-failover', { from: keyObj?.id, to: fallbackRoute.keyObj.id, provider: fallbackRoute.providerName, error: err.message });
          const fb = fallbackRoute;
          res.write(`data: ${JSON.stringify({ type: 'info', message: `Failover: ${fallbackRoute.providerName} ${fallbackRoute.keyObj.id}` })}\n\n`);
          if (res.flush) res.flush();
          Object.assign(route, fallbackRoute);
          attemptStream();
        } else {
          logger.error('Stream error (no fallback)', { error: err.message, sessionId: session?.id });
          res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
          res.end();
        }
      },
      onEnd: (stats) => {
        rateLimiter.recordSuccess(providerName, keyObj.id);

        if (reasoningStarted && !stats.reasoningText) {
          res.write(`data: ${JSON.stringify({ type: 'reasoning_end', totalReasoningTokens: reasoningTokensCount })}\n\n`);
        }

        const fullStats = { ...stats, tps: stats.tps || 0, ttftMs: stats.ttftMs || 0 };

        if (mode === 'plan' || mode === 'swarm') {
          memoryPipeline.setLastPlan(fullResponseText);
          if (session) sessionManager.setCachedPlan(session.id, fullResponseText);
        }

        if (session) {
          sessionManager.appendMessage(session.id, 'assistant', fullResponseText, { mode, tokens: stats.totalTokens });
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

        res.write(`data: ${JSON.stringify({ type: 'done', stats: fullStats, provider: providerName })}\n\n`);
        if (res.flush) res.flush();
        res.end();
      }
    });
  };

  attemptStream();
});

// ─── MoA Pipeline Streaming Endpoint ─────────────────────────────────────────
app.post('/api/moa/stream', async (req, res) => {
  const { message, history = [], model, provider } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  // User model preference — lets MoA run on a chosen model (incl. a local Ollama model).
  let modelPref = null;
  if (model && model !== 'auto') {
    const isOllama = String(model).startsWith('ollama/') || provider === 'ollama';
    modelPref = { provider: isOllama ? 'ollama' : (provider || 'nvidia'), model };
  }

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

    const result = await moa.orchestrator.execute(message, history, (event) => {
      if (event.type === 'pipeline_start') {
        writeEvent({ type: 'moa_status', stage: 'planning', message: 'Decomposing query into tasks...' });
      } else if (event.type === 'planner_start') {
        writeEvent({ type: 'moa_status', stage: 'planning', message: `Planning with ${event.model}`, model: event.model, provider: event.provider });
      } else if (event.type === 'planner_done') {
        writeEvent({ type: 'moa_plan', tasks: event.tasks, thinking: event.thinking });
      } else if (event.type === 'research_start') {
        writeEvent({ type: 'moa_status', stage: 'research', taskId: event.taskId, message: `Researching: ${event.description}`, model: event.model, provider: event.provider });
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
    }, modelPref);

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

// ─── Start Server ────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n==================================================`);
  console.log(`  NIM & OpenRouter Swarm Server Listening`);
  console.log(`  URL: http://localhost:${PORT}`);
  console.log(`  Sessions enabled | Cache active | Thinking trace`);
  console.log(`==================================================\n`);
  logger.info('Server started', { port: PORT, cwd: __dirname });
  providerHealth.startMonitor();   // begin NIM latency/error monitoring + auto-switch
});

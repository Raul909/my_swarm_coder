const http = require('http');
const https = require('https');
const logger = require('../logger');

// Keep-alive pools shared across ALL MoA agent calls. The pipeline fires 4+
// sequential HTTPS requests (planner→coder→critic→aggregator); reusing warm
// TCP/TLS connections drops a full handshake (~100-300ms to Groq/NIM) off each.
const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 128, scheduling: 'lifo' });
const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 128, scheduling: 'lifo' });

const PROVIDER_CONFIG = {
  nvidia:    { hostname: 'integrate.api.nvidia.com',   port: 443,   path: '/v1/chat/completions',            timeout: 45000, model: 'meta/llama-3.1-70b-instruct' },
  // 127.0.0.1 (not 'localhost') avoids Node's IPv6/IPv4 race that surfaces as AggregateError.
  ollama:    { hostname: '127.0.0.1',                   port: 11434, path: '/v1/chat/completions',            timeout: 90000, model: 'qwen3.5:9b' },
  // Premium free-tier providers, all OpenAI-compatible. Groq (LPU) is by far the fastest.
  groq:      { hostname: 'api.groq.com',                port: 443,   path: '/openai/v1/chat/completions',      timeout: 30000, model: 'llama-3.3-70b-versatile' },
  gemini:    { hostname: 'generativelanguage.googleapis.com', port: 443, path: '/v1beta/openai/chat/completions', timeout: 35000, model: 'gemini-2.0-flash' },
  hf:        { hostname: 'router.huggingface.co',       port: 443,   path: '/v1/chat/completions',             timeout: 45000, model: 'meta-llama/Llama-3.3-70B-Instruct' },
  openrouter:{ hostname: 'openrouter.ai',               port: 443,   path: '/api/v1/chat/completions',        timeout: 30000, model: 'meta/llama-3.1-70b-instruct' },
  // New providers
  moonshot:  { hostname: 'api.moonshot.ai',             port: 443,   path: '/v1/chat/completions',            timeout: 45000, model: 'kimi-k3' },
  cohere:    { hostname: 'api.cohere.com',              port: 443,   path: '/compatibility/v1/chat/completions', timeout: 45000, model: 'command-r-plus' },
  claude:    { hostname: 'subprocess',                  port: 0,     path: '',                                timeout: 120000, model: 'claude-sonnet-4-20250514', subprocess: true },
};

// Errors worth a second attempt (transient network / upstream capacity), not auth/4xx.
const RETRYABLE = /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|HTTP 5\d\d|HTTP 429/i;

// Per-request budgets for free-tier providers, so a big MoA prompt never trips a 413
// (payload too large) or blows the token-per-minute allowance. chars ≈ tokens * 4.
const PROVIDER_LIMITS = {
  groq:   { inputChars: 14000, maxTokens: 3000 },
  gemini: { inputChars: 60000, maxTokens: 4096 },
  hf:     { inputChars: 16000, maxTokens: 2048 },
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Trim the longest non-system messages until the request fits the budget. Keeps the
// system prompt and the most-recent instruction intact; truncates bulky context first.
function clampMessages(messages, budgetChars) {
  let total = messages.reduce((n, m) => n + ((m.content || '').length), 0);
  if (total <= budgetChars) return messages;
  const out = messages.map(m => ({ ...m }));
  const MIN = 300;
  let guard = 0;
  while (total > budgetChars && guard++ < 50) {
    let idx = -1, max = 0;
    for (let i = 0; i < out.length; i++) {
      const len = (out[i].content || '').length;
      if (out[i].role !== 'system' && len > max) { max = len; idx = i; }
    }
    if (idx === -1 || max <= MIN) break;
    const over = total - budgetChars;
    const cut = Math.min(over + 200, max - MIN);
    out[idx].content = out[idx].content.slice(0, max - cut) + '\n…[truncated to fit free-tier request size]';
    total = out.reduce((n, m) => n + ((m.content || '').length), 0);
  }
  return out;
}

/**
 * Call an LLM with layered resilience:
 *   1. try the requested model, then any `fallbackModels`, on the primary provider
 *   2. retry transient failures up to `retries` times with linear backoff
 *   3. fall through to other providers (nvidia → ollama → openrouter)
 * Honors an AbortSignal so the orchestrator can cancel in-flight work on timeout,
 * and a per-call `timeoutMs` so short tasks (e.g. the critic) fail fast instead of
 * hanging on the 70B endpoint's full budget.
 */
async function callLLM({
  provider, model, messages,
  temperature = 0.2, maxTokens = 2048,
  onChunk, onDone, onReasoning,
  fallbackModels = [], retries = 1, timeoutMs, signal,
  responseFormat = null,
}) {
  const keysManager = require('../../keys-manager');
  const rateLimiter = require('../rate-limiter');
  const providerHealth = require('../provider-health');

  if (signal?.aborted) throw new Error('Aborted');

  const errors = [];
  const tried = new Set();
  const providerOrder = [];
  if (provider) providerOrder.push(provider);
  // Fallback chain: prefer fast premium providers, then NIM, then new providers, then local, then the rest.
  for (const p of ['groq', 'gemini', 'moonshot', 'nvidia', 'cohere', 'ollama', 'claude', 'hf', 'openrouter']) providerOrder.push(p);

  for (const p of providerOrder) {
    if (tried.has(p)) continue;
    tried.add(p);

    const cfg = PROVIDER_CONFIG[p];
    if (!cfg) continue;

    const providerRegistry = require('../providers/provider-registry');
    const keyObj = providerRegistry.nextKey(p) || keysManager.keys.find(k => k.provider === p && k.status !== 'error');
    if (!keyObj) { errors.push(`${p}: no key`); continue; }

    // Claude Code uses a subprocess adapter, not HTTP
    if (cfg.subprocess) {
      try {
        const { callClaude } = require('../providers/claude-code-adapter');
        const result = await callClaude({ messages, onChunk, onDone, onReasoning, maxTokens, timeoutMs, signal });
        return result;
      } catch (err) {
        errors.push(`${p}: ${(err.message || '').substring(0, 60)}`);
        logger.warn('Claude subprocess failed', { error: (err.message || '').substring(0, 80) });
        continue;
      }
    }

    // Build the model list to try for this provider.
    let candidateModels;
    if (p === 'ollama') {
      // Resolve to models actually installed locally (best coder → best general → default).
      const names = providerHealth.ollama.names || [];
      const wanted = (p === provider && model) ? String(model).replace(/^ollama\//, '') : null;
      const primary = (wanted && names.includes(wanted)) ? wanted
        : (providerHealth.bestOllamaModel('coder') || cfg.model);
      candidateModels = [...new Set([primary, providerHealth.bestOllamaModel('general'), cfg.model].filter(Boolean))];

      // Loading a model that does not fit is the single most expensive mistake available
      // on a 16GB Mac: Ollama will take it anyway, and the machine spends the next
      // several minutes in the compressor. Check real on-disk sizes against the current
      // budget and drop the ones that cannot fit; if none can, skip local entirely and
      // let the fallback chain find a hosted provider.
      try {
        const ollamaGovernor = require('../runtime/ollama-governor');
        const verdicts = await Promise.all(candidateModels.map(m => ollamaGovernor.canServe(m)));
        const affordable = candidateModels.filter((_, i) => verdicts[i].ok);
        if (affordable.length === 0) {
          const why = verdicts[0]?.reason || 'no local model fits the current memory budget';
          errors.push(`ollama: ${why}`);
          logger.warn('Skipping local inference — no model fits', { candidates: candidateModels.join(', '), reason: why });
          continue;
        }
        candidateModels = affordable;
      } catch (e) {
        // Governor unavailable — fall through with the unfiltered list rather than
        // blocking local inference, which is the fallback of last resort.
      }
    } else if (p === provider) {
      // On the primary provider, walk [requested model, ...fallbacks].
      candidateModels = [...new Set([model, ...fallbackModels].filter(Boolean))];
    } else {
      candidateModels = [cfg.model];
    }

    for (const useModel of candidateModels) {
      const httpMod = p === 'ollama' ? require('http') : require('https');

      for (let attempt = 0; attempt <= retries; attempt++) {
        if (signal?.aborted) throw new Error('Aborted');
        const metrics = {};
        const t0 = Date.now();
        try {
          if (!rateLimiter.canProceed(p, keyObj.id)) {
            await rateLimiter.waitAndRetry(p, keyObj.id, async () => true, 1);
          }
          const out = await _doSingleCall(
            p, keyObj, useModel, messages, temperature, maxTokens,
            onChunk, onDone, cfg, httpMod, rateLimiter, timeoutMs, signal, onReasoning, metrics, responseFormat
          );
          try { providerHealth.record(p, true, metrics.ttft || (Date.now() - t0)); } catch (e) {}
          return out;
        } catch (err) {
          const msg = (err && err.message) || String(err);
          if (msg === 'Aborted') throw err;
          try { providerHealth.record(p, false, metrics.ttft || (Date.now() - t0)); } catch (e) {}

          errors.push(`${p}/${useModel}#${attempt}: ${msg.substring(0, 60)}`);
          try { rateLimiter.recordFailure(p, keyObj.id); } catch (e) {}
          logger.warn('LLM call failed', { provider: p, model: useModel, attempt, error: msg.substring(0, 80) });

          // A 429 means THIS provider's rate window is exhausted — retrying the same
          // model just burns backoff time. Fall through immediately to the next provider
          // (a separate rate-limit bucket). Only genuinely transient network faults retry.
          const is429 = /HTTP 429|\b429\b/.test(msg);
          if (attempt < retries && RETRYABLE.test(msg) && !is429) {
            await sleep(350 * (attempt + 1));
            continue;              // retry same model
          }
          break;                   // give up on this model → next model / provider
        }
      }
    }
  }

  throw new Error(`All failed: ${errors.join('; ')}`);
}

function _doSingleCall(provider, keyObj, model, messages, temperature, maxTokens, onChunk, onDone, cfg, httpMod, rateLimiter, timeoutMs, signal, onReasoning, metrics = {}, responseFormat = null) {
  // Groq model IDs carry no vendor prefix; strip a UI-supplied "groq/".
  if (provider === 'groq' && typeof model === 'string') model = model.replace(/^groq\//, '');
  // Moonshot model IDs: strip "moonshot/" prefix if present
  if (provider === 'moonshot' && typeof model === 'string') model = model.replace(/^moonshot\//, '');
  // Moonshot temperature range is [0, 1] — clamp to avoid API error
  if (provider === 'moonshot') temperature = Math.max(0, Math.min(1, temperature));
  // Keep free-tier requests within size limits so they don't 413 / blow the token budget.
  const lim = PROVIDER_LIMITS[provider];
  if (lim) {
    messages = clampMessages(messages, lim.inputChars);
    maxTokens = Math.min(maxTokens, lim.maxTokens);
  }
  const startAt = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const markTtft = () => { if (metrics.ttft == null) metrics.ttft = Date.now() - startAt; };
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch (e) {} }
      fn(arg);
    };

    if (signal?.aborted) return reject(new Error('Aborted'));

    // Native JSON mode (planner/critic) removes the regex-extraction failure class and
  // trims retry latency. Only sent to providers that reliably honor it; on the NIM/Ollama
  // fallback we omit it and rely on the agents' existing JSON-repair parsing.
  const bodyObj = { model, messages, temperature, max_tokens: maxTokens, stream: !!onChunk };
  if (responseFormat && ['groq', 'gemini', 'openrouter', 'moonshot', 'cohere'].includes(provider)) {
    bodyObj.response_format = typeof responseFormat === 'string' ? { type: responseFormat } : responseFormat;
  }
  const reqBody = JSON.stringify(bodyObj);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reqBody) };
    if (provider !== 'ollama') headers['Authorization'] = `Bearer ${keyObj.key}`;
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'http://localhost:3000';
      headers['X-Title'] = 'Swarm AI MoA';
    }

    const req = httpMod.request({
      hostname: cfg.hostname, port: cfg.port, path: cfg.path,
      method: 'POST', headers, timeout: timeoutMs || cfg.timeout,
      agent: provider === 'ollama' ? httpAgent : httpsAgent,
    }, res => {
      if (settled) return;
      if (res.statusCode !== 200) {
        res.resume();               // drain so the socket can be reused
        return done(reject, new Error(`HTTP ${res.statusCode}`));
      }

      const markDone = () => { try { rateLimiter.recordSuccess(provider, keyObj.id); } catch (e) {} };

      if (onChunk) {
        let buf = '', full = '';
        // Split reasoning models' <think>…</think> chain-of-thought out of the
        // visible answer and route it to onReasoning. `carry` holds a possible
        // partial tag straddling two SSE chunks.
        let inThink = false, carry = '';
        const TAGS = ['<think>', '</think>'];
        const maybePartialTag = (s) => TAGS.some(tag => { for (let i = 1; i < tag.length; i++) if (s.endsWith(tag.slice(0, i))) return true; return false; });
        const routeContent = (text) => {
          let s = carry + text; carry = '';
          // Hold back a trailing partial tag so we don't split it.
          if (maybePartialTag(s)) { const keep = Math.min(8, s.length); carry = s.slice(-keep); s = s.slice(0, -keep); }
          while (s.length) {
            if (!inThink) {
              const i = s.indexOf('<think>');
              if (i === -1) { full += s; onChunk(s); break; }
              const before = s.slice(0, i); if (before) { full += before; onChunk(before); }
              inThink = true; s = s.slice(i + 7);
            } else {
              const j = s.indexOf('</think>');
              if (j === -1) { if (onReasoning) onReasoning(s); break; }
              const think = s.slice(0, j); if (think && onReasoning) onReasoning(think);
              inThink = false; s = s.slice(j + 8);
            }
          }
        };
        res.on('data', chunk => {
          if (settled) return;
          markTtft();
          buf += chunk.toString();
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('data: ')) continue;
            const d = t.substring(6);
            if (d === '[DONE]') continue;
            try {
              const parsed = JSON.parse(d);
              const delta = parsed.choices?.[0]?.delta || {};
              // Some providers expose a dedicated reasoning field.
              const r = delta.reasoning_content || delta.reasoning || '';
              if (r && onReasoning) onReasoning(r);
              const c = delta.content || '';
              if (c) routeContent(c);
            } catch (e) {}
          }
        });
        res.on('end', () => {
          markDone();
          if (onDone) onDone(full);
          done(resolve, full);
        });
      } else {
        let body = '';
        res.on('data', c => { markTtft(); body += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const text = parsed.choices?.[0]?.message?.content || '';
            markDone();
            if (onDone) onDone(text);
            done(resolve, text);
          } catch (e) {
            done(reject, new Error(`Parse: ${e.message}`));
          }
        });
      }
    });

    // Cooperative cancellation: the orchestrator aborts on pipeline timeout.
    let onAbort = null;
    if (signal) {
      onAbort = () => { try { req.destroy(); } catch (e) {} done(reject, new Error('Aborted')); };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', e => {
      try { rateLimiter.recordFailure(provider, keyObj.id); } catch (e2) {}
      done(reject, e);
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} done(reject, new Error('Timeout')); });
    req.write(reqBody);
    req.end();
  });
}

module.exports = { callLLM };

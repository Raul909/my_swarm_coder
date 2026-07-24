const logger = require('../logger');

const PROVIDER_CONFIG = {
  nvidia:    { hostname: 'integrate.api.nvidia.com',   port: 443,   path: '/v1/chat/completions',            timeout: 45000, model: 'meta/llama-3.1-70b-instruct' },
  ollama:    { hostname: 'localhost',                   port: 11434, path: '/v1/chat/completions',            timeout: 90000, model: 'gemma4:12b' },
  openrouter:{ hostname: 'openrouter.ai',               port: 443,   path: '/api/v1/chat/completions',        timeout: 30000, model: 'meta/llama-3.1-70b-instruct' },
};

// Errors worth a second attempt (transient network / upstream capacity), not auth/4xx.
const RETRYABLE = /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|HTTP 5\d\d|HTTP 429/i;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
}) {
  const keysManager = require('../../keys-manager');
  const rateLimiter = require('../rate-limiter');

  if (signal?.aborted) throw new Error('Aborted');

  const errors = [];
  const tried = new Set();
  const providerOrder = [];
  if (provider) providerOrder.push(provider);
  for (const p of ['nvidia', 'ollama', 'openrouter']) providerOrder.push(p);

  for (const p of providerOrder) {
    if (tried.has(p)) continue;
    tried.add(p);

    const cfg = PROVIDER_CONFIG[p];
    if (!cfg) continue;

    const keyObj = keysManager.keys.find(k => k.provider === p && k.status !== 'error');
    if (!keyObj) { errors.push(`${p}: no key`); continue; }

    // On the primary provider, walk [requested model, ...fallbacks]; elsewhere use the default.
    const candidateModels = p === provider
      ? [...new Set([model, ...fallbackModels].filter(Boolean))]
      : [cfg.model];

    for (const useModel of candidateModels) {
      const httpMod = p === 'ollama' ? require('http') : require('https');

      for (let attempt = 0; attempt <= retries; attempt++) {
        if (signal?.aborted) throw new Error('Aborted');
        try {
          if (!rateLimiter.canProceed(p, keyObj.id)) {
            await rateLimiter.waitAndRetry(p, keyObj.id, async () => true, 1);
          }
          return await _doSingleCall(
            p, keyObj, useModel, messages, temperature, maxTokens,
            onChunk, onDone, cfg, httpMod, rateLimiter, timeoutMs, signal, onReasoning
          );
        } catch (err) {
          const msg = (err && err.message) || String(err);
          if (msg === 'Aborted') throw err;

          errors.push(`${p}/${useModel}#${attempt}: ${msg.substring(0, 60)}`);
          try { rateLimiter.recordFailure(p, keyObj.id); } catch (e) {}
          logger.warn('LLM call failed', { provider: p, model: useModel, attempt, error: msg.substring(0, 80) });

          if (attempt < retries && RETRYABLE.test(msg)) {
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

function _doSingleCall(provider, keyObj, model, messages, temperature, maxTokens, onChunk, onDone, cfg, httpMod, rateLimiter, timeoutMs, signal, onReasoning) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch (e) {} }
      fn(arg);
    };

    if (signal?.aborted) return reject(new Error('Aborted'));

    const reqBody = JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, stream: !!onChunk });
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reqBody) };
    if (provider !== 'ollama') headers['Authorization'] = `Bearer ${keyObj.key}`;
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'http://localhost:3000';
      headers['X-Title'] = 'Swarm AI MoA';
    }

    const req = httpMod.request({
      hostname: cfg.hostname, port: cfg.port, path: cfg.path,
      method: 'POST', headers, timeout: timeoutMs || cfg.timeout,
    }, res => {
      if (settled) return;
      if (res.statusCode !== 200) {
        res.resume();               // drain so the socket can be reused
        return done(reject, new Error(`HTTP ${res.statusCode}`));
      }

      const markDone = () => { try { rateLimiter.recordSuccess(provider, keyObj.id); } catch (e) {} };

      if (onChunk) {
        let buf = '', full = '';
        res.on('data', chunk => {
          if (settled) return;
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
              // Chain-of-thought tokens (deepseek-r1 etc.) → real "think out loud".
              const r = delta.reasoning_content || delta.reasoning || '';
              if (r && onReasoning) onReasoning(r);
              const c = delta.content || '';
              if (c) { full += c; onChunk(c); }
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
        res.on('data', c => body += c);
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

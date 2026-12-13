const http = require('http');
const https = require('https');
const logger = require('../logger');

// Keep-alive pool shared across ALL MoA agent calls AND the streaming chat path. The
// pipeline fires 4+ sequential HTTPS requests (planner→coder→critic→aggregator); reusing
// warm TCP/TLS connections drops a full handshake off each. This used to be a second,
// private pair of agents, which meant the pipeline could not reuse a socket the chat
// endpoint had already warmed — and vice versa.
const { httpsAgent, httpAgent } = require('../net/pool');
const endpoints = require('../providers/endpoints');
const modelCatalog = require('../providers/model-catalog');
const registry = require('../providers/provider-registry');
const { ThinkSplitter, normalizeUsage, estimateTokens, _usageOptOut: usageOptOut } = require('../llm/stream');

// Errors worth a second attempt (transient network / upstream capacity), not auth/4xx.
const RETRYABLE = /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|HTTP 5\d\d/i;

// Per-request budgets for free-tier providers, so a big MoA prompt never trips a 413
// (payload too large) or blows the token-per-minute allowance. chars ≈ tokens * 4.
const PROVIDER_LIMITS = {
  groq: { inputChars: 14000, maxTokens: 3000 },
  gemini: { inputChars: 60000, maxTokens: 4096 },
  hf: { inputChars: 16000, maxTokens: 2048 },
};

// Fallback chain after the requested provider: fast premium first, local and the Claude
// Code subprocess last.
const FALLBACK_ORDER = ['groq', 'gemini', 'nvidia', 'deepseek', 'moonshot', 'mistral', 'cohere', 'openai',
  'openrouter', 'together', 'fireworks', 'xai', 'hf', 'ollama', 'claude'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Trim the longest non-system messages until the request fits the budget. Keeps the
// system prompt and the most-recent instruction intact; truncates bulky context first.
function clampMessages(messages, budgetChars) {
  let total = messages.reduce((n, m) => n + ((m.content || '').length), 0);
  if (total <= budgetChars) return messages;
  const out = messages.map((m) => ({ ...m }));
  const MIN = 300;
  let guard = 0;
  while (total > budgetChars && guard++ < 50) {
    let idx = -1; let max = 0;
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

function statusOf(msg) {
  const m = /HTTP (\d{3})/.exec(msg || '');
  return m ? parseInt(m[1], 10) : 0;
}

/** Feed every resilience layer and the usage ledger from one outcome. */
function account(p, keyObj, model, { ok, status = 0, latencyMs = 0, usage = null, error = '' }) {
  const router = require('../provider-router');
  const ledger = require('../usage/ledger');
  const context = require('../context');
  const { ModelLockout } = require('../routing/model-lockout');
  registry.report(p, keyObj.id, ok, ok ? 200 : status, latencyMs, usage ? usage.promptTokens + usage.completionTokens : 0);
  const scope = ModelLockout.isModelScoped(status) ? 'model'
    : (status === 429 || status === 401 || status === 403) && registry.usableCount(p) > 0 ? 'account' : '';
  router.recordResult(p, model, { ok, statusCode: status, latencyMs, error, taskLabel: 'moa', scope });
  ledger.record({
    kind: 'moa', provider: p, model, mode: 'moa', owner: context.owner(), ok, status: ok ? undefined : status,
    error: ok ? undefined : error, exact: !!(usage && usage.exact), promptTokens: usage ? usage.promptTokens : 0,
    completionTokens: usage ? usage.completionTokens : 0, reasoningTokens: usage ? usage.reasoningTokens : 0,
    cachedTokens: usage ? usage.cachedTokens : 0, ttftMs: latencyMs, account: keyObj.id,
  });
}

/**
 * Call an LLM with layered resilience:
 *   1. try the requested model, then any `fallbackModels`, on the primary provider
 *   2. retry transient failures up to `retries` times with linear backoff
 *   3. fall through to other providers in FALLBACK_ORDER
 * Honors an AbortSignal so the orchestrator can cancel in-flight work on timeout,
 * and a per-call `timeoutMs` so short tasks (e.g. the critic) fail fast.
 */
async function callLLM({
  provider, model, messages,
  temperature = 0.2, maxTokens = 2048,
  onChunk, onDone, onReasoning,
  fallbackModels = [], retries = 1, timeoutMs, signal,
  responseFormat = null,
}) {
  const rateLimiter = require('../rate-limiter');
  const lockout = require('../routing/model-lockout');
  const breaker = require('../routing/circuit-breaker');

  if (signal?.aborted) throw new Error('Aborted');

  const errors = [];
  const tried = new Set();
  const providerOrder = [provider, ...FALLBACK_ORDER].filter(Boolean);

  for (const p of providerOrder) {
    if (tried.has(p)) continue;
    tried.add(p);
    const ep = endpoints.get(p);
    if (!ep) continue;
    if (p !== provider && breaker.state(p) === 'open') { errors.push(`${p}: circuit open`); continue; }

    const keyObj = registry.nextKey(p);
    if (!keyObj) { errors.push(`${p}: no key`); continue; }

    // Claude Code runs as a subprocess, not HTTP.
    if (ep.subprocess) {
      if (p !== provider && !registry.usableCount('claude')) continue;
      try {
        const { claudeChat } = require('../providers/claude-code-adapter');
        const t0 = Date.now();
        const out = await claudeChat({ account: keyObj, model: p === provider && model ? model : 'sonnet', messages, signal, onToken: onChunk, onReasoning });
        account(p, keyObj, out.model || 'sonnet', { ok: true, latencyMs: out.ttftMs || Date.now() - t0, usage: out.usage });
        if (onDone) onDone(out.text);
        return out.text;
      } catch (err) {
        if (err.name === 'AbortError' || err.message === 'Aborted') throw new Error('Aborted');
        errors.push(`${p}: ${(err.message || '').substring(0, 60)}`);
        account(p, keyObj, model || 'sonnet', { ok: false, status: err.statusCode || 502, error: err.message });
        continue;
      }
    }

    // Models to try on this provider: the requested one plus fallbacks on the primary,
    // the catalog's best otherwise — never one that is locked out.
    const live = modelCatalog.ids(p);
    let candidateModels = p === provider
      ? [...new Set([model, ...fallbackModels, ...live.slice(0, 2)].filter(Boolean))]
      : live.slice(0, 2);
    if (p === 'ollama') {
      const wanted = p === provider && model ? String(model).replace(/^ollama\//, '') : null;
      candidateModels = [...new Set([wanted, ...live].filter((m) => m && live.includes(m)))];
      // Loading a model that does not fit is the single most expensive mistake available
      // on a 16GB Mac. Check real on-disk sizes against the current budget first.
      try {
        const ollamaGovernor = require('../runtime/ollama-governor');
        const verdicts = await Promise.all(candidateModels.map((m) => ollamaGovernor.canServe(m)));
        const affordable = candidateModels.filter((_, i) => verdicts[i].ok);
        if (!affordable.length) {
          errors.push(`ollama: ${(verdicts[0] && verdicts[0].reason) || 'no local model fits the current memory budget'}`);
          continue;
        }
        candidateModels = affordable;
      } catch (e) { /* governor unavailable — local is the fallback of last resort */ }
    }
    candidateModels = candidateModels.filter((m) => !lockout.isLocked(p, m));
    if (!candidateModels.length) { errors.push(`${p}: every model locked out`); continue; }

    let keyRejected = false;
    for (const useModel of candidateModels) {
      if (keyRejected) break;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (signal?.aborted) throw new Error('Aborted');
        const metrics = {};
        const t0 = Date.now();
        try {
          if (!rateLimiter.canProceed(p, keyObj.id)) {
            await rateLimiter.waitAndRetry(p, keyObj.id, async () => true, 1);
          }
          const out = await _doSingleCall(p, ep, keyObj, useModel, messages, temperature, maxTokens,
            onChunk, onDone, timeoutMs, signal, onReasoning, metrics, responseFormat);
          try { rateLimiter.recordSuccess(p, keyObj.id); } catch (e) { /* stats only */ }
          account(p, keyObj, useModel, { ok: true, latencyMs: metrics.ttft || (Date.now() - t0), usage: metrics.usage });
          return out;
        } catch (err) {
          const msg = (err && err.message) || String(err);
          if (msg === 'Aborted') throw err;
          if (err && err.code === 'LOCAL_RATE_LIMIT') {
            // Our own limiter refused; the provider never saw the request, so the key pays nothing.
            errors.push(`${p}: local rate limit`);
            keyRejected = true;
            break;
          }
          const status = statusOf(msg) || (/timeout/i.test(msg) ? 408 : 502);
          errors.push(`${p}/${useModel}#${attempt}: ${msg.substring(0, 60)}`);
          try { rateLimiter.recordFailure(p, keyObj.id); } catch (e) { /* stats only */ }
          account(p, keyObj, useModel, { ok: false, status, latencyMs: Date.now() - t0, error: msg });
          logger.warn('LLM call failed', { provider: p, model: useModel, attempt, error: msg.substring(0, 80) });

          // The key itself was refused: the next model or attempt on it would be refused too.
          if (status === 401 || status === 403) { keyRejected = true; break; }
          // A 429 means THIS provider's window is spent; a 4xx means this model or request
          // will not work. Neither improves by retrying the same call.
          const clientError = status >= 400 && status < 500 && status !== 408;
          if (attempt < retries && RETRYABLE.test(msg) && status !== 429 && !clientError) {
            await sleep(350 * (attempt + 1));
            continue;
          }
          break;
        }
      }
    }
  }

  throw new Error(`All failed: ${errors.join('; ')}`);
}

function _doSingleCall(provider, ep, keyObj, model, messages, temperature, maxTokens, onChunk, onDone, timeoutMs, signal, onReasoning, metrics = {}, responseFormat = null, noUsageOpt = false) {
  const wireModel = endpoints.wireModel(provider, model);
  if (ep.maxTemperature != null) temperature = Math.max(0, Math.min(ep.maxTemperature, temperature));
  const lim = PROVIDER_LIMITS[provider];
  if (lim) {
    messages = clampMessages(messages, lim.inputChars);
    maxTokens = Math.min(maxTokens, lim.maxTokens);
  }
  const startAt = Date.now();
  const isHttp = ep.protocol === 'http';
  const httpMod = isHttp ? http : https;

  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    let totalTimer = null;
    const markTtft = () => { if (metrics.ttft == null) metrics.ttft = Date.now() - startAt; };
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ } }
      fn(arg);
    };
    if (signal?.aborted) return reject(new Error('Aborted'));

    const streaming = !!onChunk;
    const bodyObj = { model: wireModel, messages, temperature, max_tokens: maxTokens, stream: streaming };
    if (streaming && ep.usage && !usageOptOut.has(provider) && !noUsageOpt) bodyObj.stream_options = { include_usage: true };
    // Native JSON mode (planner/critic) where the provider honours it reliably.
    if (responseFormat && ['groq', 'gemini', 'openrouter', 'moonshot', 'cohere', 'openai', 'deepseek', 'mistral'].includes(provider)) {
      bodyObj.response_format = typeof responseFormat === 'string' ? { type: responseFormat } : responseFormat;
    }
    const reqBody = JSON.stringify(bodyObj);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reqBody), ...(ep.headers || {}) };
    if (ep.auth !== 'none') headers.Authorization = `Bearer ${keyObj.key}`;

    const req = httpMod.request({
      hostname: ep.host, port: ep.port || (isHttp ? 80 : 443), path: ep.path,
      method: 'POST', headers, timeout: timeoutMs || (ep.local ? 90000 : 45000),
      agent: isHttp ? httpAgent : httpsAgent,
    }, (res) => {
      if (settled) return;
      // The socket can die after the headers: without these, `end` never fires and the call
      // hangs for good. Whatever ends the body early is a failed attempt.
      res.on('aborted', () => done(reject, new Error('Stream aborted by the provider')));
      res.on('error', (e) => done(reject, new Error(`Stream error: ${e.message}`)));
      res.on('close', () => { if (!res.complete) done(reject, new Error('Stream closed before the end')); });
      if (res.statusCode !== 200) {
        let errBody = '';
        res.on('data', (c) => { if (errBody.length < 2048) errBody += c; });
        res.on('end', () => {
          if (bodyObj.stream_options && res.statusCode === 400 && /stream_options|include_usage/i.test(errBody)) {
            usageOptOut.add(provider);
            settled = true;
            clearTimeout(totalTimer);
            _doSingleCall(provider, ep, keyObj, model, messages, temperature, maxTokens, onChunk, onDone, timeoutMs, signal, onReasoning, metrics, responseFormat, true).then(resolve, reject);
            return;
          }
          done(reject, new Error(`HTTP ${res.statusCode} ${errBody.slice(0, 160)}`));
        });
        return;
      }

      if (streaming) {
        let buf = ''; let full = '';
        const splitter = new ThinkSplitter(
          (t) => { full += t; onChunk(t); },
          (t) => { if (onReasoning) onReasoning(t); },
        );
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (settled) return;
          markTtft();
          buf += chunk;
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('data:')) continue;
            const d = t.slice(5).trim();
            if (!d || d === '[DONE]') continue;
            try {
              const parsed = JSON.parse(d);
              const choice = parsed.choices?.[0];
              const delta = choice?.delta || {};
              const r = delta.reasoning_content || delta.reasoning || '';
              if (r && onReasoning) onReasoning(r);
              if (delta.content) splitter.push(delta.content);
              const u = parsed.usage || parsed.x_groq?.usage || choice?.usage;
              if (u) metrics.usage = normalizeUsage(u);
            } catch (e) { /* partial frame */ }
          }
        });
        res.on('end', () => {
          splitter.flush();
          if (!metrics.usage) {
            metrics.usage = { promptTokens: estimateTokens(JSON.stringify(messages)), completionTokens: estimateTokens(full), reasoningTokens: 0, cachedTokens: 0, exact: false };
          }
          if (onDone) onDone(full);
          done(resolve, full);
        });
      } else {
        let body = '';
        res.on('data', (c) => { markTtft(); body += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const text = parsed.choices?.[0]?.message?.content || '';
            metrics.usage = normalizeUsage(parsed.usage) || {
              promptTokens: estimateTokens(JSON.stringify(messages)), completionTokens: estimateTokens(text), reasoningTokens: 0, cachedTokens: 0, exact: false,
            };
            if (onDone) onDone(text);
            done(resolve, text);
          } catch (e) {
            done(reject, new Error(`Parse: ${e.message}`));
          }
        });
      }
    });

    if (signal) {
      onAbort = () => { try { req.destroy(); } catch (e) { /* ignore */ } done(reject, new Error('Aborted')); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (e) => done(reject, e));
    req.on('timeout', () => { try { req.destroy(); } catch (e) { /* ignore */ } done(reject, new Error('Timeout')); });
    // `timeout` above is a socket-idle limit; a provider that trickles a byte now and then
    // never trips it. This bounds the whole call.
    totalTimer = setTimeout(() => {
      try { req.destroy(); } catch (e) { /* ignore */ }
      done(reject, new Error('Timeout: no complete answer within the total time limit'));
    }, (timeoutMs || (ep.local ? 90000 : 45000)) * 4);
    req.write(reqBody);
    req.end();
  });
}

module.exports = { callLLM, clampMessages };

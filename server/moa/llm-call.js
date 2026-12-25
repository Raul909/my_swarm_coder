const logger = require('../logger');

// One transport for everything: llm/stream.js (also used by the chat gateway). This file keeps
// only what is specific to the multi-agent pipeline: its model ladder, retries and budgets.
const endpoints = require('../providers/endpoints');
const modelCatalog = require('../providers/model-catalog');
const registry = require('../providers/provider-registry');
const { streamChat } = require('../llm/stream');
const { offlineError, unavailableError } = require('../providers/availability');
const { fit } = require('./prompt');

// Worth a second attempt: timeouts and server / network trouble. Never auth, 429 or other 4xx.
const isRetryable = (status) => status === 408 || status >= 500;

// Per-request budgets for free-tier providers, so a big MoA prompt never trips a 413
// (payload too large) or blows the token-per-minute allowance. chars ≈ tokens * 4.
const PROVIDER_LIMITS = {
  groq: { inputChars: 14000, maxTokens: 3000 },
  gemini: { inputChars: 60000, maxTokens: 4096 },
  hf: { inputChars: 16000, maxTokens: 2048 },
  // Not a quota: Ollama's default context window is small, and it silently drops the start
  // of a request that does not fit.
  ollama: { inputChars: 12000, maxTokens: 8192 },
};
const DEFAULT_INPUT_CHARS = 60000;   // everywhere else: plenty for one task, and still quick to read

// How providers say "I stopped because I reached the length limit, not because I was done".
const CUT_OFF = /^(length|max_tokens|max_output_tokens)$/i;
const MAX_CONTINUATIONS = 2;

// Fallback chain after the requested provider: fast premium first, local and the Claude
// Code subprocess last.
const FALLBACK_ORDER = ['groq', 'gemini', 'nvidia', 'deepseek', 'moonshot', 'mistral', 'cohere', 'openai',
  'openrouter', 'together', 'fireworks', 'xai', 'hf', 'ollama', 'claude'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How many characters a request to this model may hold. */
function roomFor(provider, model, maxTokens) {
  if (PROVIDER_LIMITS[provider]) return PROVIDER_LIMITS[provider].inputChars;
  const m = modelCatalog.models(provider).find((x) => x.id === model);
  const window = m && m.ctx ? (m.ctx - maxTokens) * 3 : Infinity;   // code runs at about 3 characters a token
  return Math.max(4000, Math.min(DEFAULT_INPUT_CHARS, window));
}

// Shorten the longest non-system messages until the request fits the budget. The middle goes:
// what a message ends with is usually the instruction.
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
    out[idx].content = fit(out[idx].content, max - cut);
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
 *
 *   messages    the messages, or a function (room) => messages that fits them to the number of
 *               characters the provider in question takes; it is asked again for each provider
 *   onRestart   an attempt failed after part of its answer was passed to onChunk: that part
 *               does not count, the answer starts again
 *   info        filled in with what answered: { provider, model, finishReason, truncated }
 *   tally       adds up what a run uses: { calls, promptTokens, completionTokens, exact }; exact
 *               as long as every provider reported its count
 */
async function callLLM({
  provider, model, messages,
  temperature = 0.2, maxTokens = 2048,
  onChunk, onDone, onReasoning, onRestart,
  fallbackModels = [], retries = 1, timeoutMs, signal,
  responseFormat = null, info = {}, tally = null,
}) {
  const rateLimiter = require('../rate-limiter');
  const lockout = require('../routing/model-lockout');
  const breaker = require('../routing/circuit-breaker');

  if (signal?.aborted) throw new Error('Aborted');

  const errors = [];
  let asked = 0;            // calls that were made, and how many of them found no internet
  let offline = 0;
  const tried = new Set();
  const providerOrder = [provider, ...FALLBACK_ORDER].filter(Boolean);
  let shown = false;        // part of an answer has been passed on
  const chunk = onChunk && ((c) => { shown = true; onChunk(c); });
  const failed = () => { if (shown && onRestart) onRestart(); shown = false; };
  const answered = (by, usage) => {
    Object.assign(info, by, { truncated: CUT_OFF.test(by.finishReason || '') });
    if (tally && usage) {
      tally.calls++;
      tally.promptTokens += usage.promptTokens || 0;
      tally.completionTokens += usage.completionTokens || 0;
      tally.exact = tally.exact && !!usage.exact;
    }
  };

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
      asked++;
      try {
        const { claudeChat } = require('../providers/claude-code-adapter');
        const t0 = Date.now();
        const sent = typeof messages === 'function' ? messages(DEFAULT_INPUT_CHARS) : messages;
        const out = await claudeChat({ account: keyObj, model: p === provider && model ? model : 'sonnet', messages: sent, signal, onToken: chunk, onReasoning });
        account(p, keyObj, out.model || 'sonnet', { ok: true, latencyMs: out.ttftMs || Date.now() - t0, usage: out.usage });
        answered({ provider: p, model: out.model || 'sonnet', finishReason: null }, out.usage);
        if (onDone) onDone(out.text);
        return out.text;
      } catch (err) {
        if (err.name === 'AbortError' || err.message === 'Aborted') throw new Error('Aborted');
        failed();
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
        asked++;
        try {
          if (!rateLimiter.canProceed(p, keyObj.id)) {
            await rateLimiter.waitAndRetry(p, keyObj.id, async () => true, 1);
          }
          const out = await _doSingleCall(p, ep, keyObj, useModel, messages, temperature, maxTokens,
            chunk, onDone, timeoutMs, signal, onReasoning, metrics, responseFormat);
          try { rateLimiter.recordSuccess(p, keyObj.id); } catch (e) { /* stats only */ }
          account(p, keyObj, useModel, { ok: true, latencyMs: metrics.ttft || (Date.now() - t0), usage: metrics.usage });
          answered({ provider: p, model: useModel, finishReason: metrics.finishReason }, metrics.usage);
          return out;
        } catch (err) {
          const msg = (err && err.message) || String(err);
          if (msg === 'Aborted' || (err && err.name === 'AbortError')) throw new Error('Aborted');
          failed();
          if (err && err.code === 'LOCAL_RATE_LIMIT') {
            // Our own limiter refused; the provider never saw the request, so the key pays nothing.
            errors.push(`${p}: local rate limit`);
            keyRejected = true;
            break;
          }
          if (err && err.offline) {
            // No internet: not the key's fault, and the next model would not get out either.
            offline++;
            errors.push(`${p}: could not be reached`);
            keyRejected = true;
            break;
          }
          const status = (err && err.statusCode) || statusOf(msg) || (/timeout/i.test(msg) ? 408 : 502);
          errors.push(`${p}/${useModel}#${attempt}: ${msg.substring(0, 60)}`);
          try { rateLimiter.recordFailure(p, keyObj.id); } catch (e) { /* stats only */ }
          account(p, keyObj, useModel, { ok: false, status, latencyMs: Date.now() - t0, error: msg });
          logger.warn('LLM call failed', { provider: p, model: useModel, attempt, error: msg.substring(0, 80) });

          // The key itself was refused: the next model or attempt on it would be refused too.
          if (status === 401 || status === 403) { keyRejected = true; break; }
          // A 429 means THIS provider's window is spent; a 4xx means this model or request
          // will not work. Neither improves by retrying the same call.
          if (attempt < retries && isRetryable(status) && !(err && err.empty)) {
            await sleep(350 * (attempt + 1));
            continue;
          }
          break;
        }
      }
    }
  }

  if (!asked) throw unavailableError();
  if (offline === asked) throw offlineError();
  throw new Error(`All failed: ${errors.join('; ')}`);
}

/** One attempt on one account and model, through the shared transport. Resolves the full text. */
async function _doSingleCall(provider, ep, keyObj, model, messages, temperature, maxTokens, onChunk, onDone, timeoutMs, signal, onReasoning, metrics = {}, responseFormat = null) {
  const lim = PROVIDER_LIMITS[provider];
  if (lim) maxTokens = Math.min(maxTokens, lim.maxTokens);
  if (typeof messages === 'function') messages = messages(roomFor(provider, model, maxTokens));
  if (lim) messages = clampMessages(messages, lim.inputChars);
  const limitMs = timeoutMs || (ep.local ? 90000 : 45000);
  const res = await streamChat({
    provider, account: keyObj, model, messages, temperature, maxTokens, signal, responseFormat,
    // Agents wait longer for a first token than the chat path does; `timeoutMs` bounds each
    // wait, and the whole call is bounded at a multiple of it.
    ttftBudgetMs: limitMs, idleTimeoutMs: limitMs, totalTimeoutMs: limitMs * 4,
    onToken: onChunk, onReasoning,
  });
  metrics.ttft = res.ttftMs;
  metrics.usage = res.usage;
  metrics.finishReason = res.finishReason;
  // Nothing but reasoning, or nothing at all: the next model may do better.
  if (!String(res.text || '').trim()) throw Object.assign(new Error('The model returned an empty answer'), { statusCode: 502, empty: true });
  if (onDone) onDone(res.text);
  return res.text;
}

const CONTINUE = 'Your answer was cut off at the length limit. Continue from exactly where it stopped. Do not repeat anything, do not start again and add no introduction.';

/** Does this text end inside a code block? */
const inCode = (text) => (text.match(/^\s*```/gm) || []).length % 2 === 1;

/** Drop what the continuation of a cut-off text repeats: a new code fence, or the last words. */
function trimJoin(text, next) {
  let out = inCode(text) ? next.replace(/^\s*```[^\n]*\n/, '') : next;
  for (let n = Math.min(400, text.length, out.length); n >= 12; n--) {
    if (text.endsWith(out.slice(0, n))) { out = out.slice(n); break; }
  }
  return out;
}

/**
 * callLLM, and when the answer stops at the model's length limit, ask the same model for the
 * rest. Free tiers cap one answer at a few hundred lines, which would cut a longer file in half.
 * `messages` has to be a function here. `info.truncated` stays true when it is still not finished.
 */
async function callToEnd(opts) {
  const info = opts.info || {};
  const show = opts.onChunk || (() => {});
  let text = await callLLM({ ...opts, info });
  for (let i = 0; i < MAX_CONTINUATIONS && info.truncated; i++) {
    const soFar = text;
    let added = '';       // what this continuation really adds
    let held = '';        // its first lines wait until it is clear what they repeat
    let open = false;
    const add = (t) => { if (t) { added += t; show(t); } };
    const release = () => { open = true; add(trimJoin(soFar, held)); };
    try {
      await callLLM({
        ...opts, info, provider: info.provider, model: info.model, fallbackModels: [], onDone: undefined,
        messages: (room) => [
          ...opts.messages(Math.floor(room * 0.6)),
          { role: 'assistant', content: soFar.slice(-Math.floor(room * 0.3)) },
          { role: 'user', content: CONTINUE },
        ],
        onChunk: (c) => {
          if (open) { add(c); return; }
          held += c;
          if (held.length > 400) release();
        },
        onRestart: () => {
          if (opts.onRestart) opts.onRestart();
          show(soFar);
          added = ''; held = ''; open = false;
        },
      });
      if (!open) release();
      text = soFar + added;
    } catch (e) {
      if (e.message === 'Aborted') throw e;
      logger.warn('Could not continue a cut-off answer', { error: e.message });
      break;
    }
  }
  // Still cut off inside a code block: close it, or everything that follows reads as code.
  if (info.truncated && inCode(text)) { text += '\n```'; show('\n```'); }
  return text;
}

module.exports = { callLLM, callToEnd, clampMessages, trimJoin };

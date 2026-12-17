'use strict';

// ─── Completion gateway ──────────────────────────────────────────────────────
// Route → stream → account → fail over, in one place. The chat endpoint, the mobile
// dispatch queue and anything else that needs "an answer from whichever provider can
// give one" call complete(); none of them talk to providers directly any more.
//
// Failover is scoped by what actually failed, because the right next step differs:
//   model    (400 naming the model, 404, 410) → same provider, next model
//   account  (401/403/429 with sibling keys)  → same provider and model, next key
//   provider (5xx, timeouts, refused)         → next provider by score
// Bounded by MAX_FAILOVERS and by what has been tried, so it can never loop.

const router = require('../provider-router');
const registry = require('../providers/provider-registry');
const { offlineError, unavailableError } = require('../providers/availability');
const engine = require('../routing/engine');
const breaker = require('../routing/circuit-breaker');
const { ModelLockout } = require('../routing/model-lockout');
const rateLimiter = require('../rate-limiter');
const ledger = require('../usage/ledger');
const context = require('../context');
const { streamChat } = require('./stream');
const logger = require('../logger');

const MAX_FAILOVERS = 5;

function scopeOf(err, provider) {
  const s = err.statusCode || 0;
  if (ModelLockout.isModelScoped(s)) return 'model';
  if ((s === 401 || s === 403 || s === 429) && registry.usableCount(provider) > 0) return 'account';
  return 'provider';
}

/**
 * Get one completion.
 *   messages   full OpenAI-format message list to send
 *   message    the user's latest text (used to classify the task)
 *   model      'auto' or a chosen model ("groq::openai/gpt-oss-120b")
 *   onEvent    { type: 'route' | 'token' | 'reasoning' | 'info', ... }
 * Resolves { text, reasoning, usage, ttftMs, durationMs, tps, provider, model, decision,
 * failovers, partial }. Rejects with err.code = 'NO_PROVIDER', 'KEYS_STOPPED', 'COOLING' or
 * 'OFFLINE' when nothing can serve (providers/availability.js), 'ALL_FAILED' otherwise, or an
 * AbortError when `signal` fires.
 */
async function complete({
  mode = 'simple', message = '', messages, model = 'auto', strategy, temperature = 0.2,
  maxTokens = 4096, signal, onEvent = () => {}, kind = 'chat', chatId, compressionSaved = 0,
}) {
  // Rough size of what will be sent, so routing skips models whose context window it
  // would overflow (chars/4 is close enough for a gate with 10% headroom).
  const promptTokens = Math.ceil((messages || []).reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length), 0) / 4);
  const fit = { promptTokens, maxTokens };
  let route = router.selectProvider(mode, message, model, { strategy, ...fit });
  if (!route) {
    throw unavailableError();
  }
  const task = route.task;
  const tried = { providers: new Set(), models: new Set(), keys: new Set() };
  let failovers = 0;
  let lastErr = null;
  let onlyOffline = true;

  for (;;) {
    // Spend from the provider's token bucket (this is what the router's rate-headroom
    // factor reads). An empty bucket means a 429 is likely: take another provider if one
    // is eligible, otherwise go ahead rather than fail a request we might still win.
    if (!rateLimiter.canProceed(route.providerName, route.keyObj.id) && failovers < MAX_FAILOVERS) {
      const alt = router.selectProvider(mode, message, 'auto', { strategy, ...fit, exclude: [...tried.providers, route.providerName], excludeModels: [...tried.models] });
      if (alt) {
        onEvent({ type: 'info', message: `${route.providerName} is near its rate limit — using ${alt.providerName} · ${alt.model}` });
        route = alt;
      }
    }
    const provider = route.providerName;
    const acct = route.keyObj;
    tried.models.add(`${provider}:${route.model}`);
    tried.keys.add(acct.id);
    onEvent({
      type: 'route', provider, model: route.model, account: acct.id, masked: acct.masked,
      decision: route.decision || null, failover: failovers > 0, task: task.label,
    });

    let text = '';
    let streamed = false;
    try {
      const res = await streamChat({
        provider, account: acct, model: route.model, messages, temperature, maxTokens, signal,
        ttftBudgetMs: engine.ttftBudgetMs(provider, provider === 'claude' ? { floorMs: 30000, ceilingMs: 60000 } : undefined),
        onToken: (t) => { streamed = true; text += t; onEvent({ type: 'token', text: t }); },
        // Reasoning alone is not an answer: if the stream dies after only thinking, fail over.
        onReasoning: (t) => { onEvent({ type: 'reasoning', text: t }); },
      });
      registry.report(provider, acct.id, true, 200, res.ttftMs, res.usage.totalTokens);
      router.recordResult(provider, route.model, { ok: true, latencyMs: res.ttftMs, taskLabel: task.label });
      rateLimiter.recordSuccess(provider, acct.id);
      ledger.record({
        kind, provider, model: route.model, mode, owner: context.owner(), ok: true,
        exact: res.usage.exact, promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens,
        reasoningTokens: res.usage.reasoningTokens, cachedTokens: res.usage.cachedTokens,
        cacheWriteTokens: res.usage.cacheWriteTokens, costUsd: res.costUsd,
        ttftMs: res.ttftMs, durationMs: res.durationMs, tps: res.tps, account: acct.id, chatId,
        compressionSavedTokens: compressionSaved, failover: failovers > 0,
      });
      return { ...res, provider, model: route.model, decision: route.decision || null, failovers, task };
    } catch (err) {
      if (err.name === 'AbortError') {
        breaker.release(provider);
        if (text) ledger.record({ kind, provider, model: route.model, mode, owner: context.owner(), ok: true, partial: true, exact: false, completionTokens: Math.ceil(text.length / 4), chatId });
        throw err;
      }
      lastErr = err;
      const status = err.statusCode || 0;
      const scope = scopeOf(err, provider);
      if (err.offline) breaker.release(provider);
      else {
        onlyOffline = false;
        registry.report(provider, acct.id, false, status, err.latencyMs || 0, 0, err.retryAfterMs || 0);
        router.recordResult(provider, route.model, {
          ok: false, statusCode: status, retryAfterMs: err.retryAfterMs || 0, latencyMs: err.latencyMs || 0,
          error: err.message, taskLabel: task.label, scope,
        });
        rateLimiter.recordFailure(provider, acct.id);
      }
      ledger.record({
        kind, provider, model: route.model, mode, owner: context.owner(), ok: false, status,
        error: err.message, ttftMs: err.latencyMs || 0, account: acct.id, chatId, failover: failovers > 0,
      });

      // Already showed part of an answer: never restart (that duplicates or garbles the
      // reply). Hand back what arrived, marked partial.
      if (streamed) {
        logger.warn('Upstream failed mid-stream; returning partial answer', { provider, error: err.message.slice(0, 120) });
        return { text, reasoning: '', usage: { promptTokens: 0, completionTokens: Math.ceil(text.length / 4), totalTokens: 0, exact: false }, partial: true, provider, model: route.model, failovers, task, error: err.message };
      }

      if (++failovers > MAX_FAILOVERS) break;
      let next = null;
      if (scope === 'account') {
        const k = registry.nextKey(provider);
        if (k && !tried.keys.has(k.id)) next = { ...route, keyObj: k, decision: { ...(route.decision || {}), strategy: 'failover', rationale: 'next key on the same provider' } };
      }
      if (!next && scope === 'model') next = router.routeOnProvider(provider, task, { ...fit, excludeModels: [...tried.models] });
      if (!next) {
        tried.providers.add(provider);
        next = router.selectProvider(mode, message, 'auto', {
          strategy, ...fit, exclude: [...tried.providers], excludeModels: [...tried.models],
        });
      }
      if (!next) break;
      const why = err.offline ? 'could not be reached' : status ? `HTTP ${status}` : (err.message || 'error').slice(0, 60);
      logger.warn('Failover', { from: `${provider}:${route.model}`, to: `${next.providerName}:${next.model}`, why, attempt: failovers });
      onEvent({ type: 'info', message: `${provider} · ${route.model} failed (${why}) — trying ${next.providerName} · ${next.model}` });
      route = next;
    }
  }

  if (lastErr && onlyOffline) throw Object.assign(offlineError(), { cause: lastErr });
  // A refused key or a spent limit is better said in words than as the provider's raw answer.
  if (lastErr && [401, 403, 429].includes(lastErr.statusCode)) {
    const why = unavailableError();
    if (why.code !== 'NO_PROVIDER') throw Object.assign(why, { cause: lastErr });
  }
  const err = new Error(`All providers failed after ${failovers} attempt(s). Last error: ${lastErr ? lastErr.message.slice(0, 300) : 'unknown'}`);
  err.code = 'ALL_FAILED';
  err.cause = lastErr;
  throw err;
}

module.exports = { complete, scopeOf, MAX_FAILOVERS };

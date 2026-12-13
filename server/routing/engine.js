'use strict';

// ─── Routing engine ──────────────────────────────────────────────────────────
// Modelled on OmniRoute's combo router: candidates are scored live across a fixed set
// of weighted factors, and a selectable strategy decides what to do with those scores.
//
// What this replaces: the previous router sorted providers by "does any model match the
// task role" and then by the latency of the last health check. That is two factors, one
// of which is a probe result rather than real traffic, and it has no memory — a provider
// that just failed four requests still sorted first if its /models probe was quick.
//
// The factors, and why each one is here:
//   circuit         is the provider tripped?          — hard gate, dominant weight
//   health          last health-check verdict
//   successRate     rolling outcome of REAL requests, not probes
//   latency         EWMA of observed latency, decayed toward recent behaviour
//   modelAvail      fraction of this provider's catalog not locked out
//   keyAvail        usable accounts / total accounts (multi-key rotation headroom)
//   quotaHeadroom   daily budget left across the key pool
//   rateHeadroom    token-bucket fill, so we stop before tripping a 429
//   roleMatch       does it serve a model for this task's role
//   cost            free tiers preferred when everything else is equal
//   runtimeFit      Apple Silicon governor's verdict — local work when the Mac can take it
//   stickiness      small bonus for the last-known-good path (session affinity)
//
// Strategies are the OmniRoute vocabulary, minus the ones that need infrastructure this
// app does not have (fusion/pipeline/context-relay need a judge and a session store).

const logger = require('../logger');
const breaker = require('./circuit-breaker');
const lockout = require('./model-lockout');
const { ModelLockout } = require('./model-lockout');
const catalog = require('./catalog');
const settings = require('../settings');

const WEIGHTS = {
  circuit: 0.16,
  health: 0.12,
  successRate: 0.12,
  latency: 0.12,
  modelAvail: 0.10,
  keyAvail: 0.08,
  quotaHeadroom: 0.08,
  rateHeadroom: 0.06,
  roleMatch: 0.06,
  cost: 0.05,
  runtimeFit: 0.03,
  stickiness: 0.02,
};

const STRATEGIES = ['auto', 'priority', 'round-robin', 'cost', 'latency', 'lkgp', 'free-first', 'local-first'];

// Order used by the `priority` strategy and as the tiebreak floor elsewhere: fastest and
// cheapest first, local and metered last.
const DEFAULT_PRIORITY = ['groq', 'gemini', 'moonshot', 'nvidia', 'cohere', 'claude', 'hf', 'ollama', 'openrouter'];

const LATENCY_HALF_POINT_MS = 1500;   // latency that scores 0.5
const SUCCESS_WINDOW = 20;
const EWMA_ALPHA = 0.3;
// A 408 (no first token in time, or idle) says one model was too slow, not that the provider
// is down: a 550B reasoning model next to a fast 20B one on the same key. Each model gets
// this many timeouts inside the window before it alone is locked out.
const MODEL_TIMEOUT_BUDGET = 2;
const MODEL_TIMEOUT_WINDOW_MS = 120000;

const clamp01 = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);

class RoutingEngine {
  constructor() {
    // provider → { ewmaLatency, outcomes: boolean[], lastSuccessAt, lastFailureAt, calls }
    this._stats = new Map();
    // task label → { provider, model, at } — last known good path
    this._lkgp = new Map();
    this._rrCursor = 0;
    this._timeouts = new Map();   // "provider:model" → timestamps of recent 408s
    this._decisions = [];   // recent decisions, for /api/routing
    this.MAX_DECISION_LOG = 50;

    this.priority = (process.env.ROUTING_PRIORITY || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!this.priority.length) this.priority = DEFAULT_PRIORITY;

    this._strategyOverride = null;   // set by POST /api/routing/strategy for this process
  }

  // Live from settings unless something explicitly overrode it at runtime.
  get defaultStrategy() {
    if (this._strategyOverride && STRATEGIES.includes(this._strategyOverride)) return this._strategyOverride;
    const s = settings.get('context.routingStrategy');
    return STRATEGIES.includes(s) ? s : 'auto';
  }

  set defaultStrategy(v) {
    this._strategyOverride = v;
  }

  _stat(provider) {
    let s = this._stats.get(provider);
    if (!s) {
      s = { ewmaLatency: 0, outcomes: [], lastSuccessAt: 0, lastFailureAt: 0, calls: 0 };
      this._stats.set(provider, s);
    }
    return s;
  }

  successRate(provider) {
    const s = this._stat(provider);
    if (!s.outcomes.length) return 1;   // optimistic: an untried provider deserves a turn
    return s.outcomes.filter(Boolean).length / s.outcomes.length;
  }

  latencyMs(provider, fallback = 0) {
    const s = this._stat(provider);
    return s.ewmaLatency || fallback;
  }

  /**
   * How long to wait for a provider's FIRST token before giving up and failing over.
   *
   * This was a flat 9s for everyone, which is the wrong shape twice over. Groq answers in
   * ~500ms, so a stalled Groq request burned 9 seconds before the failover that was
   * always going to happen — and 9s of dead air is the single worst latency the user can
   * experience. Meanwhile a genuinely slow provider needs every bit of that budget.
   *
   * Scaling the budget to the provider's own observed behaviour fixes both: a provider
   * gets 4x its own average, which is a wide margin over normal variance, floored so a
   * fast provider is never cut off by a single unlucky request and capped at the old
   * value so nothing waits longer than it used to.
   *
   * Until a provider has produced real samples it keeps the full conservative budget.
   */
  ttftBudgetMs(provider, { floorMs = 4000, ceilingMs = 9000, multiple = 4 } = {}) {
    const ewma = this._stat(provider).ewmaLatency;
    if (!ewma) return ceilingMs;
    return Math.round(Math.max(floorMs, Math.min(ceilingMs, ewma * multiple)));
  }

  /**
   * Score one candidate. `ctx` carries everything the factors need, gathered once per
   * selection by the caller so N candidates do not each re-derive the same state.
   * Returns { total, factors, eligible, reason }.
   */
  score(provider, ctx) {
    const {
      task = {}, providerMeta = {}, models = [],
      keyStats = {}, quota = {}, rateHeadroom = 1, runtime = {},
      relaxed = false,
    } = ctx;

    const factors = {};
    let ineligible = null;

    // ── Hard gates. A gated candidate scores 0 and is excluded outright; scoring it
    //    down instead would still let it win when everything else is also unhealthy.
    if (!keyStats.total) ineligible = 'no keys configured';
    else if (!keyStats.usable) ineligible = 'all accounts in cooldown or disabled';
    else if (breaker.state(provider) === 'open') ineligible = 'circuit open';
    else if (!lockout.hasUsableModel(provider, models)) ineligible = 'all models locked out';
    else if (provider === 'ollama' && runtime.localBlocked) ineligible = runtime.localReason || 'local generation unavailable';
    // `degraded` means the health probe could not complete — an offline Ollama refuses
    // the connection in about a millisecond, which would otherwise read as the fastest
    // provider in the pool. Gate it out normally; the relaxed pass (nothing else is
    // eligible) demotes this to a penalty so a key that exists is never unreachable.
    else if (providerMeta.status === 'down') ineligible = 'provider health down';
    else if (providerMeta.status === 'degraded' && !relaxed) ineligible = 'provider health degraded';

    factors.circuit = breaker.healthFactor(provider);
    factors.health = providerMeta.status === 'healthy' ? 1
      : providerMeta.status === 'unknown' ? 0.7
      : providerMeta.status === 'degraded' ? 0.35 : 0;
    factors.successRate = this.successRate(provider);

    // Prefer the EWMA of real traffic; fall back to the health probe until we have some.
    const lat = this.latencyMs(provider, providerMeta.latencyMs || 0);
    factors.latency = lat > 0 ? 1 / (1 + lat / LATENCY_HALF_POINT_MS) : 0.8;

    factors.modelAvail = lockout.availability(provider, models);
    factors.keyAvail = keyStats.total ? clamp01(keyStats.usable / keyStats.total) : 0;

    // Infinity remaining (no cap configured) is full headroom, not a NaN.
    factors.quotaHeadroom = !Number.isFinite(quota.remaining) ? 1
      : quota.totalCap > 0 ? clamp01(quota.remaining / quota.totalCap) : 1;

    factors.rateHeadroom = clamp01(rateHeadroom);
    factors.roleMatch = providerMeta.rolesServed && task.role
      ? (providerMeta.rolesServed.includes(task.role) ? 1 : 0.4)
      : 0.6;
    factors.cost = catalog.costScore(provider);

    // Local generation is the hottest thing this app can do. When the governor says the
    // Mac is under pressure, penalise it hard rather than banning it — a degraded local
    // path still beats having nowhere to go.
    factors.runtimeFit = provider === 'ollama'
      ? (runtime.preferRemote ? 0.15 : 1)
      : (runtime.preferRemote ? 1 : 0.9);

    const sticky = this._lkgp.get(task.label || 'general');
    factors.stickiness = sticky && sticky.provider === provider ? 1 : 0;

    let total = 0;
    for (const [name, weight] of Object.entries(WEIGHTS)) total += weight * clamp01(factors[name]);

    return {
      provider,
      total: ineligible ? 0 : Number(total.toFixed(4)),
      factors,
      eligible: !ineligible,
      reason: ineligible,
    };
  }

  /**
   * Pick a provider from pre-scored candidates according to `strategy`.
   * Every strategy narrows the field its own way and then falls back to the highest
   * score, so a strategy can never return something the gates rejected.
   */
  select(scored, strategy, ctx = {}) {
    const eligible = scored.filter(s => s.eligible);
    if (!eligible.length) return null;

    const byScore = [...eligible].sort((a, b) => b.total - a.total);
    const strat = STRATEGIES.includes(strategy) ? strategy : this.defaultStrategy;
    let chosen = byScore[0];
    let rationale = 'highest composite score';

    switch (strat) {
      case 'priority': {
        for (const p of this.priority) {
          const hit = eligible.find(s => s.provider === p);
          if (hit) { chosen = hit; rationale = `first eligible in priority order (${this.priority.join(' → ')})`; break; }
        }
        break;
      }
      case 'round-robin': {
        const ordered = [...eligible].sort((a, b) => a.provider.localeCompare(b.provider));
        chosen = ordered[this._rrCursor % ordered.length];
        this._rrCursor = (this._rrCursor + 1) % ordered.length;
        rationale = `round-robin slot ${this._rrCursor}/${ordered.length}`;
        break;
      }
      case 'cost': {
        chosen = [...eligible].sort((a, b) => {
          const d = catalog.costTier(a.provider) - catalog.costTier(b.provider);
          return d !== 0 ? d : b.total - a.total;
        })[0];
        rationale = `cheapest eligible tier (${catalog.describe(chosen.provider).tier})`;
        break;
      }
      case 'latency': {
        chosen = [...eligible].sort((a, b) => {
          const d = (b.factors.latency || 0) - (a.factors.latency || 0);
          return d !== 0 ? d : b.total - a.total;
        })[0];
        const ewma = Math.round(this.latencyMs(chosen.provider));
        rationale = ewma > 0
          ? `lowest observed latency (~${ewma}ms EWMA over real traffic)`
          : 'lowest latency — no traffic yet, ranked on health-probe timings';
        break;
      }
      case 'lkgp': {
        const sticky = this._lkgp.get(ctx.task?.label || 'general');
        const hit = sticky && eligible.find(s => s.provider === sticky.provider);
        if (hit) { chosen = hit; rationale = 'sticky to last-known-good path'; }
        else rationale = 'no usable last-known-good path — fell back to score';
        break;
      }
      case 'free-first': {
        const free = byScore.filter(s => catalog.isEffectivelyFree(s.provider));
        if (free.length) { chosen = free[0]; rationale = 'best-scoring provider with no marginal cost'; }
        else rationale = 'nothing free is eligible — fell back to score';
        break;
      }
      case 'local-first': {
        const local = eligible.find(s => s.provider === 'ollama');
        if (local) { chosen = local; rationale = 'local model available and the machine can take it'; }
        else rationale = 'local unavailable — fell back to score';
        break;
      }
      default:
        break;
    }

    return {
      provider: chosen.provider,
      strategy: strat,
      score: chosen.total,
      rationale,
      factors: chosen.factors,
      candidates: byScore.map(s => ({ provider: s.provider, score: s.total })),
      rejected: scored.filter(s => !s.eligible).map(s => ({ provider: s.provider, reason: s.reason })),
    };
  }

  /**
   * Feed a real call outcome back in. This is what makes the scores mean anything —
   * every layer (breaker, lockout, EWMA, sticky path) updates from one place, so there
   * is no way to record a failure in one and forget the other.
   */
  recordResult(provider, model, { ok, statusCode = 0, latencyMs = 0, retryAfterMs = 0, error = '', taskLabel = 'general', scope = '' } = {}) {
    const s = this._stat(provider);
    s.calls++;
    s.outcomes.push(!!ok);
    if (s.outcomes.length > SUCCESS_WINDOW) s.outcomes.shift();

    if (latencyMs > 0) {
      s.ewmaLatency = s.ewmaLatency ? (EWMA_ALPHA * latencyMs + (1 - EWMA_ALPHA) * s.ewmaLatency) : latencyMs;
    }

    if (ok) {
      s.lastSuccessAt = Date.now();
      breaker.recordSuccess(provider);
      if (model) { lockout.recordSuccess(provider, model); this._timeouts.delete(`${provider}:${model}`); }
      this._lkgp.set(taskLabel, { provider, model, at: Date.now() });
    } else {
      s.lastFailureAt = Date.now();
      // Scope decides who pays. A dead or rejected model is the model's problem (lockout
      // only); a rate-limited or revoked key is that account's problem (the registry
      // cools it down, and the caller says so with scope 'account' while sibling keys
      // remain). Only what is left is evidence against the provider itself — four 404s
      // on one retired model used to open the circuit for every model NVIDIA serves.
      const modelScoped = ModelLockout.isModelScoped(statusCode);
      const timedOut = statusCode === 408;
      if (!modelScoped && !timedOut && scope !== 'account') breaker.recordFailure(provider, statusCode, error);
      if (timedOut && model) this._noteModelTimeout(provider, model, error);
      if (model && (modelScoped || (statusCode === 429 && scope !== 'account'))) {
        lockout.lock(provider, model, { statusCode, retryAfterMs, reason: error });
      }
      const sticky = this._lkgp.get(taskLabel);
      if (sticky && sticky.provider === provider) this._lkgp.delete(taskLabel);
    }
  }

  /** Spend one unit of the model's timeout budget; lock only that model when it is gone. */
  _noteModelTimeout(provider, model, error) {
    const key = `${provider}:${model}`;
    const now = Date.now();
    const recent = (this._timeouts.get(key) || []).filter((t) => now - t < MODEL_TIMEOUT_WINDOW_MS);
    recent.push(now);
    this._timeouts.set(key, recent);
    if (recent.length >= MODEL_TIMEOUT_BUDGET) {
      this._timeouts.delete(key);
      lockout.lock(provider, model, { statusCode: 408, reason: error || 'timed out' });
    }
  }

  noteDecision(decision) {
    this._decisions.unshift({ ...decision, at: Date.now() });
    if (this._decisions.length > this.MAX_DECISION_LOG) this._decisions.length = this.MAX_DECISION_LOG;
  }

  /** Compact header value: strategy, winner, score, and who else was in the running. */
  headerFor(decision) {
    if (!decision) return 'none';
    const runners = (decision.candidates || []).slice(0, 3)
      .map(c => `${c.provider}=${c.score}`).join(' ');
    return `strategy=${decision.strategy}; provider=${decision.provider}; model=${decision.model || '?'}; score=${decision.score}; candidates=${runners}`;
  }

  stats() {
    const providers = {};
    for (const [provider, s] of this._stats.entries()) {
      providers[provider] = {
        calls: s.calls,
        successRate: Number(this.successRate(provider).toFixed(3)),
        ewmaLatencyMs: Math.round(s.ewmaLatency),
        lastSuccessAt: s.lastSuccessAt || null,
        lastFailureAt: s.lastFailureAt || null,
        costTier: catalog.describe(provider).tier,
      };
    }
    return {
      strategy: this.defaultStrategy,
      strategies: STRATEGIES,
      priority: this.priority,
      weights: WEIGHTS,
      providers,
      lastKnownGood: Object.fromEntries([...this._lkgp.entries()]),
      circuits: breaker.stats(),
      lockouts: lockout.stats(),
      recentDecisions: this._decisions.slice(0, 15),
    };
  }

  reset() {
    this._stats.clear();
    this._lkgp.clear();
    this._decisions.length = 0;
    this._timeouts.clear();
    breaker.reset();
    lockout.reset();
  }
}

module.exports = new RoutingEngine();
module.exports.RoutingEngine = RoutingEngine;
module.exports.STRATEGIES = STRATEGIES;
module.exports.WEIGHTS = WEIGHTS;

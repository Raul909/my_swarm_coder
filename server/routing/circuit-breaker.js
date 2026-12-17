'use strict';

// ─── Per-provider circuit breaker ────────────────────────────────────────────
// Layer one of the resilience stack. Where model-lockout isolates a bad model id,
// this isolates a provider that is failing wholesale — auth revoked, region down,
// upstream 5xx — and stops the router from spending a request to rediscover that
// every time.
//
// Standard three states:
//   closed     normal. Failures accumulate against a rolling window.
//   open       stop routing here. Opens after FAILURE_THRESHOLD failures inside
//              WINDOW_MS, or immediately on an auth failure (401/403), which is not
//              going to fix itself.
//   half-open  after the recovery delay, let exactly ONE request through. If it works
//              the circuit closes; if it fails the delay grows and we re-open.
//
// Recovery delay is tiered by how expensive a wasted probe is, following OmniRoute's
// split: a subprocess/OAuth provider costs a process spawn, an API key costs a round
// trip, and a local model costs nothing but memory.

const logger = require('../logger');

const RECOVERY_MS = {
  subprocess: 60000,   // Claude Code CLI — spawning to find out is expensive
  apikey: 30000,       // hosted HTTP providers
  local: 15000,        // Ollama — cheap to re-probe, and recovers fast
};

// Which tier each provider falls into. Anything unlisted is treated as an API key.
const PROVIDER_CLASS = {
  claude: 'subprocess',
  ollama: 'local',
};

const STATES = { CLOSED: 'closed', OPEN: 'open', HALF_OPEN: 'half-open' };

class CircuitBreaker {
  constructor() {
    this._circuits = new Map();

    this.FAILURE_THRESHOLD = parseInt(process.env.BREAKER_FAILURE_THRESHOLD, 10) || 4;
    this.WINDOW_MS = parseInt(process.env.BREAKER_WINDOW_MS, 10) || 120000;
    this.MAX_RECOVERY_MS = 10 * 60000;
  }

  _circuit(provider) {
    let c = this._circuits.get(provider);
    if (!c) {
      c = {
        state: STATES.CLOSED,
        failures: [],          // timestamps inside the rolling window
        openedAt: 0,
        retryAt: 0,
        consecutiveOpens: 0,
        halfOpenInFlight: false,
        totalCalls: 0,
        totalFailures: 0,
        lastError: null,
      };
      this._circuits.set(provider, c);
    }
    return c;
  }

  _recoveryMs(provider, consecutiveOpens) {
    const base = RECOVERY_MS[PROVIDER_CLASS[provider] || 'apikey'];
    // Each successive trip doubles the wait — a provider that keeps failing its trial
    // gets probed less and less often instead of every 30s forever.
    return Math.min(this.MAX_RECOVERY_MS, base * Math.pow(2, Math.max(0, consecutiveOpens - 1)));
  }

  /**
   * May we route to this provider right now? Transitions open → half-open when the
   * recovery delay has elapsed, and admits exactly one trial request.
   */
  canAttempt(provider) {
    const c = this._circuit(provider);
    if (c.state === STATES.CLOSED) return true;

    if (c.state === STATES.OPEN) {
      if (Date.now() < c.retryAt) return false;
      c.state = STATES.HALF_OPEN;
      c.halfOpenInFlight = false;
      logger.info('Circuit half-open, admitting trial request', { provider });
    }

    // Half-open: one probe at a time, everyone else keeps away.
    if (c.halfOpenInFlight) return false;
    c.halfOpenInFlight = true;
    return true;
  }

  /** Cheap read that does not consume the half-open slot — for scoring, not gating. */
  state(provider) {
    const c = this._circuit(provider);
    if (c.state === STATES.OPEN && Date.now() >= c.retryAt) return STATES.HALF_OPEN;
    return c.state;
  }

  /** The trial request ended without a verdict (stopped by the user, or no internet): let another one try. */
  release(provider) {
    this._circuit(provider).halfOpenInFlight = false;
  }

  recordSuccess(provider) {
    const c = this._circuit(provider);
    c.totalCalls++;
    c.failures = [];
    c.halfOpenInFlight = false;
    if (c.state !== STATES.CLOSED) {
      logger.info('Circuit closed', { provider, afterState: c.state });
    }
    c.state = STATES.CLOSED;
    c.consecutiveOpens = 0;
    c.openedAt = 0;
    c.retryAt = 0;
  }

  recordFailure(provider, statusCode = 0, error = '') {
    const c = this._circuit(provider);
    const now = Date.now();
    c.totalCalls++;
    c.totalFailures++;
    c.lastError = error ? String(error).slice(0, 160) : `HTTP ${statusCode || '?'}`;
    c.halfOpenInFlight = false;

    // An auth failure is not a blip — the key is wrong or revoked. Trip immediately
    // rather than burning four requests to learn the same thing.
    const authFailure = statusCode === 401 || statusCode === 403;

    c.failures.push(now);
    c.failures = c.failures.filter(t => now - t < this.WINDOW_MS);

    const tripped = authFailure
      || c.state === STATES.HALF_OPEN
      || c.failures.length >= this.FAILURE_THRESHOLD;

    if (tripped) this._open(provider, c, authFailure);
    return c.state;
  }

  _open(provider, c, authFailure) {
    c.consecutiveOpens++;
    const delay = authFailure
      ? Math.max(this._recoveryMs(provider, c.consecutiveOpens), 120000)
      : this._recoveryMs(provider, c.consecutiveOpens);
    c.state = STATES.OPEN;
    c.openedAt = Date.now();
    c.retryAt = Date.now() + delay;
    c.failures = [];
    logger.warn('Circuit opened', {
      provider,
      reason: authFailure ? 'auth failure' : `${this.FAILURE_THRESHOLD} failures in window`,
      retryInSec: Math.round(delay / 1000),
      trip: c.consecutiveOpens,
    });
  }

  /** 1 closed · 0.35 half-open · 0 open — the health factor used by the scorer. */
  healthFactor(provider) {
    switch (this.state(provider)) {
      case STATES.CLOSED: return 1;
      case STATES.HALF_OPEN: return 0.35;
      default: return 0;
    }
  }

  stats() {
    const out = {};
    for (const [provider, c] of this._circuits.entries()) {
      out[provider] = {
        state: this.state(provider),
        failuresInWindow: c.failures.length,
        consecutiveOpens: c.consecutiveOpens,
        retryInSec: c.retryAt > Date.now() ? Math.round((c.retryAt - Date.now()) / 1000) : 0,
        totalCalls: c.totalCalls,
        totalFailures: c.totalFailures,
        failRate: c.totalCalls ? Number((c.totalFailures / c.totalCalls).toFixed(3)) : 0,
        lastError: c.lastError,
        tier: PROVIDER_CLASS[provider] || 'apikey',
      };
    }
    return out;
  }

  reset(provider) {
    if (provider) this._circuits.delete(provider);
    else this._circuits.clear();
  }
}

module.exports = new CircuitBreaker();
module.exports.CircuitBreaker = CircuitBreaker;
module.exports.STATES = STATES;

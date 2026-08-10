'use strict';

// ─── Per-model lockout ───────────────────────────────────────────────────────
// The third layer of the resilience stack, borrowed from OmniRoute's model-lockout
// idea. The failure this exists to prevent: one bad model id takes down a whole
// provider. Today a 404 on `kimi-k3` marks Moonshot degraded and the router stops
// using the account entirely, even though `moonshot-v1-32k` on the same key is fine.
//
// So the unit of isolation is the (provider, model) pair, not the provider:
//   404/400  the account does not serve this model at all — lock it out for a long
//            time, because nothing about the next minute will change that
//   429      this model's quota window is spent — short lock, and Retry-After wins
//            when the upstream bothered to send one
//   5xx/net  transient upstream trouble — brief lock so the next attempt lands
//            somewhere else, then let it back in
//
// Repeat offences back off exponentially and decay on success, so a model that fails
// once and recovers is not punished for the rest of the process lifetime.

const logger = require('../logger');

const KINDS = {
  unavailable: { baseMs: 30 * 60000, maxMs: 6 * 3600000, growth: 2 },
  ratelimited: { baseMs: 60000, maxMs: 15 * 60000, growth: 2 },
  transient: { baseMs: 15000, maxMs: 5 * 60000, growth: 2 },
};

// Spread retries so a pool of keys freed by the same upstream outage does not stampede
// back in lockstep the instant the window closes.
const jitter = (ms) => Math.round(ms * (0.85 + Math.random() * 0.3));

class ModelLockout {
  constructor() {
    // "provider:model" → { until, kind, strikes, reason, lastAt }
    this._locks = new Map();
  }

  static classify(statusCode) {
    if (statusCode === 404 || statusCode === 400) return 'unavailable';
    if (statusCode === 429) return 'ratelimited';
    return 'transient';
  }

  _key(provider, model) {
    return `${provider}:${model}`;
  }

  /**
   * Lock a (provider, model) pair out of routing.
   * `retryAfterMs` (from a Retry-After header) is honoured verbatim when supplied —
   * the upstream knows its own window better than our backoff curve does.
   */
  lock(provider, model, { statusCode = 0, retryAfterMs = 0, reason = '' } = {}) {
    if (!provider || !model) return null;
    const kind = ModelLockout.classify(statusCode);
    const spec = KINDS[kind];
    const key = this._key(provider, model);
    const prev = this._locks.get(key);
    const strikes = (prev && prev.kind === kind ? prev.strikes : 0) + 1;

    const backoff = Math.min(spec.maxMs, spec.baseMs * Math.pow(spec.growth, strikes - 1));
    const durationMs = retryAfterMs > 0 ? retryAfterMs : jitter(backoff);

    const entry = {
      until: Date.now() + durationMs,
      kind,
      strikes,
      statusCode,
      reason: reason || `HTTP ${statusCode || '?'}`,
      lastAt: Date.now(),
    };
    this._locks.set(key, entry);

    logger.warn('Model locked out', {
      provider, model, kind, strikes,
      forSec: Math.round(durationMs / 1000),
      source: retryAfterMs > 0 ? 'retry-after' : 'backoff',
    });
    return entry;
  }

  isLocked(provider, model) {
    const entry = this._locks.get(this._key(provider, model));
    if (!entry) return false;
    if (entry.until <= Date.now()) {
      // Keep the strike count so a repeat offender backs off further next time, but let
      // the model be tried again.
      entry.until = 0;
      return false;
    }
    return true;
  }

  remainingMs(provider, model) {
    const entry = this._locks.get(this._key(provider, model));
    if (!entry || entry.until <= Date.now()) return 0;
    return entry.until - Date.now();
  }

  /** A successful call clears the lock and walks the strike count back down. */
  recordSuccess(provider, model) {
    const key = this._key(provider, model);
    const entry = this._locks.get(key);
    if (!entry) return;
    entry.until = 0;
    entry.strikes = Math.max(0, entry.strikes - 1);
    if (entry.strikes === 0) this._locks.delete(key);
  }

  /** The subset of `models` still routable for this provider. */
  usable(provider, models = []) {
    return models.filter(m => !this.isLocked(provider, m));
  }

  /** Does this provider have any model left to try? */
  hasUsableModel(provider, models = []) {
    if (!models.length) return true;   // unknown catalog: assume yes, let the call decide
    return models.some(m => !this.isLocked(provider, m));
  }

  /** Fraction of a provider's catalog currently routable — a routing score input. */
  availability(provider, models = []) {
    if (!models.length) return 1;
    return this.usable(provider, models).length / models.length;
  }

  stats() {
    const now = Date.now();
    const active = [];
    for (const [key, e] of this._locks.entries()) {
      if (e.until > now) {
        const [provider, ...rest] = key.split(':');
        active.push({
          provider,
          model: rest.join(':'),
          kind: e.kind,
          strikes: e.strikes,
          statusCode: e.statusCode,
          remainingSec: Math.round((e.until - now) / 1000),
          reason: e.reason,
        });
      }
    }
    return { active, tracked: this._locks.size };
  }

  reset() {
    this._locks.clear();
  }
}

module.exports = new ModelLockout();
module.exports.ModelLockout = ModelLockout;

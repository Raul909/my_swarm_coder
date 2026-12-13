const logger = require('./logger');

class TokenBucket {
  constructor(capacity, refillRate, refillIntervalMs = 1000) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillRate = refillRate;
    this.refillIntervalMs = refillIntervalMs;
    this.lastRefill = Date.now();
  }

  /** Would `count` tokens be available? Does not spend them. */
  has(count = 1) {
    this._refill();
    return this.tokens >= count;
  }

  tryConsume(count = 1) {
    this._refill();
    if (this.tokens >= count) {
      this.tokens -= count;
      return true;
    }
    return false;
  }

  _refill() {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    if (elapsed >= this.refillIntervalMs) {
      const refills = Math.floor(elapsed / this.refillIntervalMs);
      this.tokens = Math.min(this.capacity, this.tokens + refills * this.refillRate);
      this.lastRefill = now;
    }
  }

  get utilization() {
    return ((this.capacity - this.tokens) / this.capacity * 100).toFixed(1);
  }
}

class RateLimiter {
  constructor() {
    this.buckets = {
      global: new TokenBucket(60, 10),
      nvidia: new TokenBucket(30, 5, 1000),
      openrouter: new TokenBucket(60, 10, 1000),
      ollama: new TokenBucket(120, 20, 1000),
      // Free-tier friendly: cap requests-per-minute well under the provider limits so
      // a burst never trips a 429. Groq free tier is ~30 rpm/model; we allow a burst of
      // 8 then refill 1 every 3s (~20 rpm). Exhaustion → backoff → fall back to NIM.
      groq:   new TokenBucket(8, 1, 3000),
      gemini: new TokenBucket(8, 1, 4500),
      hf:     new TokenBucket(4, 1, 6000),
      // New providers — Moonshot allows ~60rpm, Cohere ~20rpm on free, Claude is subprocess-bound
      moonshot: new TokenBucket(10, 2, 3000),
      cohere:   new TokenBucket(6, 1, 5000),
      claude:   new TokenBucket(3, 1, 10000),   // subprocess overhead → conservative
    };
    this.perKeyTokens = new Map();
    this.maxRetries = 3;
    this.baseBackoffMs = 1000;

    // Daily request caps (free-tier safety valve). The scarcest Groq model
    // (70b-versatile) allows ~1000 requests/day — stop well short and fall back to NIM.
    this.dailyCap = { groq: parseInt(process.env.GROQ_DAILY_CAP, 10) || 900 };
    this.dailyUsage = {}; // provider -> { day: 'YYYY-MM-DD', count }
  }

  _underDailyCap(provider) {
    const cap = this.dailyCap[provider];
    if (!cap) return true;
    const day = new Date().toISOString().slice(0, 10);
    const u = this.dailyUsage[provider];
    if (!u || u.day !== day) { this.dailyUsage[provider] = { day, count: 0 }; return true; }
    return u.count < cap;
  }

  _bumpDaily(provider) {
    if (!this.dailyCap[provider]) return;
    const day = new Date().toISOString().slice(0, 10);
    const u = this.dailyUsage[provider];
    if (!u || u.day !== day) this.dailyUsage[provider] = { day, count: 1 };
    else u.count++;
  }

  canProceed(provider, keyId) {
    // Daily cap first — a hard stop that steers the pipeline to a fallback provider.
    if (!this._underDailyCap(provider)) {
      logger.warn('Daily request cap reached — falling back off provider', { provider, cap: this.dailyCap[provider] });
      return false;
    }

    // Look at every bucket first and spend only when all of them agree. Spending as we go
    // drained the global and provider buckets on requests the per-key bucket then refused.
    const providerBucket = this.buckets[provider];
    let keyBucket = null;
    if (keyId) {
      const keyKey = `${provider}:${keyId}`;
      if (!this.perKeyTokens.has(keyKey)) {
        this.perKeyTokens.set(keyKey, { tokens: 8, lastRefill: Date.now() });
      }
      keyBucket = this.perKeyTokens.get(keyKey);
      const now = Date.now();
      if (now - keyBucket.lastRefill > 1000) {
        keyBucket.tokens = Math.min(8, keyBucket.tokens + 2);
        keyBucket.lastRefill = now;
      }
      if (keyBucket.tokens < 1) return false;
    }
    if (!this.buckets.global.has(1)) return false;
    if (providerBucket && !providerBucket.has(1)) return false;

    this.buckets.global.tryConsume(1);
    if (providerBucket) providerBucket.tryConsume(1);
    this._bumpDaily(provider);
    if (keyBucket) keyBucket.tokens--;

    return true;
  }

  async waitAndRetry(provider, keyId, fn, retryCount = 0) {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (this.canProceed(provider, keyId)) {
        try {
          return await fn();
        } catch (err) {
          if (attempt === this.maxRetries) throw err;
          const backoff = this.baseBackoffMs * Math.pow(2, attempt) + Math.random() * 1000;
          logger.warn('Rate limit retry', { provider, keyId, attempt, backoff: Math.round(backoff), error: err.message });
          await new Promise(r => setTimeout(r, backoff));
        }
      } else {
        const backoff = 500 * Math.pow(2, attempt) + Math.random() * 500;
        logger.warn('Rate limited, backing off', { provider, keyId, attempt, backoff: Math.round(backoff) });
        await new Promise(r => setTimeout(r, backoff));
      }
    }
    // Our own limiter said no; the provider was never asked. Callers must not count this
    // against the key (see code LOCAL_RATE_LIMIT).
    throw Object.assign(new Error(`Rate limit exceeded for ${provider}:${keyId} after ${this.maxRetries} retries`), { code: 'LOCAL_RATE_LIMIT' });
  }

  /**
   * How much burst capacity is left for a provider, 0..1. The router uses this to steer
   * away from a bucket that is nearly empty *before* it drains — waiting on a backoff is
   * strictly worse than sending the request to a provider with room.
   */
  headroom(provider) {
    const bucket = this.buckets[provider];
    if (!bucket) return 1;
    bucket._refill();
    const fill = bucket.capacity > 0 ? bucket.tokens / bucket.capacity : 1;
    if (!this._underDailyCap(provider)) return 0;
    return Math.max(0, Math.min(1, fill));
  }

  getStats() {
    const stats = {};
    for (const [name, bucket] of Object.entries(this.buckets)) {
      stats[name] = {
        utilization: bucket.utilization,
        tokens: Math.round(bucket.tokens),
        capacity: bucket.capacity,
      };
    }
    stats.perKey = this.perKeyTokens.size;
    stats.daily = {};
    for (const [p, cap] of Object.entries(this.dailyCap)) {
      const u = this.dailyUsage[p];
      const day = new Date().toISOString().slice(0, 10);
      stats.daily[p] = { used: (u && u.day === day) ? u.count : 0, cap };
    }
    return stats;
  }

  recordSuccess(provider, keyId) {
    if (keyId) {
      const keyKey = `${provider}:${keyId}`;
      if (this.perKeyTokens.has(keyKey)) {
        const bucket = this.perKeyTokens.get(keyKey);
        bucket.tokens = Math.min(bucket.tokens + 1, 8);
      }
    }
  }

  recordFailure(provider, keyId) {
    this.buckets[provider]?.tryConsume(3);

    if (keyId) {
      const keyKey = `${provider}:${keyId}`;
      if (this.perKeyTokens.has(keyKey)) {
        const bucket = this.perKeyTokens.get(keyKey);
        bucket.tokens = Math.max(0, bucket.tokens - 2);
      }
    }
  }
}

module.exports = new RateLimiter();

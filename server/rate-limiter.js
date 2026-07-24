const logger = require('./logger');

class TokenBucket {
  constructor(capacity, refillRate, refillIntervalMs = 1000) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillRate = refillRate;
    this.refillIntervalMs = refillIntervalMs;
    this.lastRefill = Date.now();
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
    };
    this.perKeyTokens = new Map();
    this.maxRetries = 3;
    this.baseBackoffMs = 1000;
  }

  canProceed(provider, keyId) {
    const globalOk = this.buckets.global.tryConsume(1);
    if (!globalOk) return false;

    const providerOk = this.buckets[provider]?.tryConsume(1) ?? true;
    if (!providerOk) return false;

    if (keyId) {
      const keyKey = `${provider}:${keyId}`;
      if (!this.perKeyTokens.has(keyKey)) {
        this.perKeyTokens.set(keyKey, { tokens: 8, lastRefill: Date.now() });
      }
      const keyBucket = this.perKeyTokens.get(keyKey);
      const now = Date.now();
      if (now - keyBucket.lastRefill > 1000) {
        keyBucket.tokens = Math.min(8, keyBucket.tokens + 2);
        keyBucket.lastRefill = now;
      }
      if (keyBucket.tokens < 1) return false;
      keyBucket.tokens--;
    }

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
    throw new Error(`Rate limit exceeded for ${provider}:${keyId} after ${this.maxRetries} retries`);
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

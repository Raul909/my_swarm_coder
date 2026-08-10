'use strict';
const crypto = require('crypto');

class SemanticCache {
  constructor({ maxSize = 50, maxBytes = 2 * 1024 * 1024, defaultTTL = 1800000 } = {}) {
    this._cache = new Map();  // key → { value, size, createdAt, ttl, hits }
    this._maxSize = maxSize;
    this._maxBytes = maxBytes;
    this._defaultTTL = defaultTTL;
    this._currentBytes = 0;
    this._stats = { hits: 0, misses: 0, evictions: 0, tokensSaved: 0 };
  }

  /** SHA-256 signature from model + messages + temperature + top_p. */
  static signature(model, messages, temperature = 0, topP = 1) {
    const normalized = messages.map(m => ({
      role: (m.role || 'user').trim(),
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    }));
    const payload = JSON.stringify({ model, messages: normalized, temperature, top_p: topP });
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  /** Returns cached response or null. */
  get(signature) {
    const entry = this._cache.get(signature);
    if (!entry) { this._stats.misses++; return null; }
    if (Date.now() - entry.createdAt > entry.ttl) {
      this._evict(signature, entry);
      this._stats.misses++;
      return null;
    }
    // LRU promotion: delete and re-insert at tail
    this._cache.delete(signature);
    entry.hits++;
    this._cache.set(signature, entry);
    this._stats.hits++;
    this._stats.tokensSaved += entry.tokensSaved || 0;
    return entry.value;
  }

  /** Store a response. */
  set(signature, value, { ttl, tokensSaved = 0 } = {}) {
    const size = JSON.stringify(value).length * 2;
    if (this._cache.has(signature)) this._evict(signature, this._cache.get(signature));
    while ((this._cache.size >= this._maxSize || this._currentBytes + size > this._maxBytes)
           && this._cache.size > 0) {
      const oldest = this._cache.keys().next().value;
      this._evict(oldest, this._cache.get(oldest));
      this._stats.evictions++;
    }
    this._cache.set(signature, {
      value, size, createdAt: Date.now(), ttl: ttl || this._defaultTTL, hits: 0, tokensSaved,
    });
    this._currentBytes += size;
  }

  /** Check if a request body is cacheable for reads. */
  isCacheableRead(body, headers = {}) {
    if ((headers['x-no-cache'] || '').toLowerCase() === 'true') return false;
    return typeof body.temperature === 'number' && body.temperature === 0;
  }

  clear() { this._cache.clear(); this._currentBytes = 0; }

  getStats() {
    const total = this._stats.hits + this._stats.misses;
    return { ...this._stats, entries: this._cache.size,
             hitRate: total > 0 ? ((this._stats.hits / total) * 100).toFixed(1) + '%' : '0.0%' };
  }

  _evict(key, entry) {
    this._cache.delete(key);
    this._currentBytes -= entry?.size || 0;
    if (this._currentBytes < 0) this._currentBytes = 0;
  }
}

module.exports = new SemanticCache({
  maxSize:    parseInt(process.env.SEMANTIC_CACHE_MAX_SIZE || '50', 10),
  maxBytes:   parseInt(process.env.SEMANTIC_CACHE_MAX_BYTES || String(2 * 1024 * 1024), 10),
  defaultTTL: parseInt(process.env.SEMANTIC_CACHE_TTL_MS || '1800000', 10),
});
module.exports.SemanticCache = SemanticCache;

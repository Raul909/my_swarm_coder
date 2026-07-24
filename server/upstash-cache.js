const https = require('https');
const crypto = require('crypto');
const logger = require('./logger');

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_UPSTASH = !!(UPSTASH_URL && UPSTASH_TOKEN);

class UpstashCache {
  constructor(maxSize = 1000, ttlMs = 3600000) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.localCache = new Map();
    this.stats = { hits: 0, misses: 0, localHits: 0, upstashHits: 0, evictions: 0 };

    if (USE_UPSTASH) {
      logger.info('Upstash Redis cache enabled', { url: UPSTASH_URL.replace(/\/\/.*@/, '//***@') });
    } else {
      logger.info('In-memory cache active (set UPSTASH_REDIS_REST_URL/TOKEN for distributed caching)');
    }
  }

  _hash(messages, model, mode, temperature) {
    const relevant = messages.map(m => ({ role: m.role, content: m.content }));
    const str = JSON.stringify({ messages: relevant, model, mode, temperature });
    return crypto.createHash('sha256').update(str).digest('hex').slice(0, 16);
  }

  async get(messages, model, mode, temperature) {
    const key = this._hash(messages, model, mode, temperature);

    if (this.localCache.has(key)) {
      const entry = this.localCache.get(key);
      if (Date.now() - entry.timestamp > this.ttlMs) {
        this.localCache.delete(key);
        this.stats.evictions++;
      } else {
        this.localCache.delete(key);
        this.localCache.set(key, entry);
        entry.hitCount++;
        this.stats.hits++;
        this.stats.localHits++;
        return entry.data;
      }
    }

    if (USE_UPSTASH) {
      try {
        const data = await this._upstashGet(key);
        if (data) {
          const parsed = JSON.parse(data);
          this.localCache.set(key, { data: parsed, timestamp: Date.now(), hitCount: 1 });
          this.stats.hits++;
          this.stats.upstashHits++;
          return parsed;
        }
      } catch (e) {
        logger.warn('Upstash get failed', { key, error: e.message });
      }
    }

    this.stats.misses++;
    return null;
  }

  async set(messages, model, mode, temperature, data) {
    const key = this._hash(messages, model, mode, temperature);

    while (this.localCache.size >= this.maxSize) {
      const oldestKey = this.localCache.keys().next().value;
      this.localCache.delete(oldestKey);
      this.stats.evictions++;
    }

    this.localCache.set(key, { data, timestamp: Date.now(), hitCount: 0 });

    if (USE_UPSTASH) {
      try {
        await this._upstashSet(key, JSON.stringify(data));
      } catch (e) {
        logger.warn('Upstash set failed', { key, error: e.message });
      }
    }
  }

  _upstashGet(key) {
    return new Promise((resolve, reject) => {
      const url = new URL(UPSTASH_URL);
      const req = https.request({
        hostname: url.hostname,
        port: 443,
        path: `/get/${key}`,
        method: 'GET',
        headers: { 'Authorization': `Bearer ${UPSTASH_TOKEN}` },
        timeout: 3000,
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            resolve(parsed.result || null);
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Upstash timeout')); });
      req.end();
    });
  }

  _upstashSet(key, value) {
    return new Promise((resolve, reject) => {
      const url = new URL(UPSTASH_URL);
      const encoded = encodeURIComponent(value);
      const req = https.request({
        hostname: url.hostname,
        port: 443,
        path: `/set/${key}/${encoded}`,
        method: 'GET',
        headers: { 'Authorization': `Bearer ${UPSTASH_TOKEN}` },
        timeout: 3000,
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Upstash timeout')); });
      req.end();
    });
  }

  clear() {
    this.localCache.clear();
    this.stats = { hits: 0, misses: 0, localHits: 0, upstashHits: 0, evictions: 0 };
  }

  getStats() {
    const total = this.stats.hits + this.stats.misses;
    return {
      mode: USE_UPSTASH ? 'distributed (Upstash + local)' : 'local (in-memory)',
      size: this.localCache.size,
      maxSize: this.maxSize,
      ttlMs: this.ttlMs,
      hits: this.stats.hits,
      localHits: this.stats.localHits,
      upstashHits: this.stats.upstashHits,
      misses: this.stats.misses,
      evictions: this.stats.evictions,
      hitRate: total > 0 ? ((this.stats.hits / total) * 100).toFixed(1) : '0.0',
    };
  }
}

module.exports = new UpstashCache();

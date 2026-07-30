const https = require('https');
const crypto = require('crypto');
const logger = require('./logger');
const embedder = require('./vector/embedder');

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_UPSTASH = !!(UPSTASH_URL && UPSTASH_TOKEN);

// Semantic cache: when the exact-hash misses, a near-duplicate query (typo, rewording,
// retry) under the SAME conversation state still replays the cached answer. Bucketed by
// the full prior context so answers are never reused across a different conversation.
const SEMANTIC_ON = process.env.SEMANTIC_CACHE !== '0';
// Calibrated on BGE-small: genuine paraphrases score 0.94-0.98, a same-task/different-
// language query (e.g. python→javascript) scores ~0.91, unrelated tasks <0.86. 0.93 sits
// in that gap; the language guard below is a hard backstop for the cross-language case.
const SEMANTIC_THRESHOLD = parseFloat(process.env.SEMANTIC_CACHE_THRESHOLD) || 0.93;
const SEMANTIC_MAX = parseInt(process.env.SEMANTIC_CACHE_MAX, 10) || 300;

// If two queries name different programming languages, they can never share an answer —
// a hard filter on top of cosine so a Python snippet is never replayed for a JS request.
const LANG_PATTERNS = [
  [/\bpython\b|\bpy\b/i, 'python'], [/\bjavascript\b|\bnode(?:\.js)?\b|\bjs\b/i, 'javascript'],
  [/\btypescript\b|\bts\b/i, 'typescript'], [/\brust\b/i, 'rust'], [/\bgolang\b/i, 'go'],
  [/\bjava\b/i, 'java'], [/\bswift\b/i, 'swift'], [/\bkotlin\b/i, 'kotlin'], [/\bruby\b/i, 'ruby'],
  [/\bphp\b/i, 'php'], [/\bc\+\+\b|\bcpp\b/i, 'cpp'], [/\bc#\b|\bcsharp\b/i, 'csharp'],
  [/\bsql\b/i, 'sql'], [/\bhtml\b/i, 'html'], [/\bbash\b|\bshell\b/i, 'bash'],
];
function detectLang(text) {
  for (const [rx, name] of LANG_PATTERNS) if (rx.test(text)) return name;
  return '';
}

class UpstashCache {
  constructor(maxSize = 1000, ttlMs = 3600000) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.localCache = new Map();
    this.semantic = new Map();   // bucket -> [{ vec, data, ts }]
    this.semanticCount = 0;
    this.stats = { hits: 0, misses: 0, localHits: 0, upstashHits: 0, semanticHits: 0, evictions: 0 };

    // Warm the shared embedder in the background so the semantic path is live within a
    // couple seconds of boot (across every endpoint, not just after a MoA run).
    if (SEMANTIC_ON) embedder.init().catch(() => {});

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

  // Semantic signature = the final user turn (the actual query). Everything before it
  // is the "bucket" (conversation state), so a match only ever reuses an answer produced
  // under identical prior context — the query wording may vary, the context may not.
  _lastUser(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].content || '';
    }
    return '';
  }

  _bucket(messages, model, mode) {
    const ctx = messages.slice(0, -1).map(m => `${m.role}:${m.content}`).join('|');
    return crypto.createHash('sha256').update(`${model}|${mode}|${ctx}`).digest('hex').slice(0, 16);
  }

  _evictOldestSemantic() {
    let oldBucket = null, oldIdx = -1, oldTs = Infinity;
    for (const [b, arr] of this.semantic) {
      for (let i = 0; i < arr.length; i++) {
        if (arr[i].ts < oldTs) { oldTs = arr[i].ts; oldBucket = b; oldIdx = i; }
      }
    }
    if (oldBucket == null) { this.semanticCount = 0; return; }
    const arr = this.semantic.get(oldBucket);
    arr.splice(oldIdx, 1);
    if (arr.length === 0) this.semantic.delete(oldBucket);
    this.semanticCount--;
    this.stats.evictions++;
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

    // ── Semantic fallback (only with real BGE embeddings; mock vectors are noise) ──
    if (SEMANTIC_ON && embedder.mode === 'bge') {
      const sig = this._lastUser(messages);
      if (sig && sig.length >= 8) {
        try {
          const qv = await embedder.embed(sig);
          const qLang = detectLang(sig);
          const bucket = this._bucket(messages, model, mode);
          const entries = this.semantic.get(bucket) || [];
          let best = null, bestScore = 0;
          for (const e of entries) {
            if (Date.now() - e.ts > this.ttlMs) continue;
            if ((e.lang || '') !== qLang) continue;   // never reuse across languages
            const s = embedder.cosine(qv, e.vec);
            if (s > bestScore) { bestScore = s; best = e; }
          }
          if (best && bestScore >= SEMANTIC_THRESHOLD) {
            this.stats.hits++;
            this.stats.semanticHits++;
            return best.data;
          }
        } catch (e) { /* embed failure → treat as a normal miss */ }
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

    // Index for semantic replay (fire-and-forget — never blocks the response path).
    if (SEMANTIC_ON && embedder.mode === 'bge') {
      const sig = this._lastUser(messages);
      if (sig && sig.length >= 8) {
        embedder.embed(sig).then(vec => {
          const bucket = this._bucket(messages, model, mode);
          let arr = this.semantic.get(bucket);
          if (!arr) { arr = []; this.semantic.set(bucket, arr); }
          arr.push({ vec, data, ts: Date.now(), lang: detectLang(sig) });
          this.semanticCount++;
          while (this.semanticCount > SEMANTIC_MAX) this._evictOldestSemantic();
        }).catch(() => {});
      }
    }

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
    this.semantic.clear();
    this.semanticCount = 0;
    this.stats = { hits: 0, misses: 0, localHits: 0, upstashHits: 0, semanticHits: 0, evictions: 0 };
  }

  getStats() {
    const total = this.stats.hits + this.stats.misses;
    return {
      mode: USE_UPSTASH ? 'distributed (Upstash + local)' : 'local (in-memory)',
      semantic: SEMANTIC_ON ? `on (≥${SEMANTIC_THRESHOLD}, ${embedder.mode})` : 'off',
      size: this.localCache.size,
      semanticSize: this.semanticCount,
      maxSize: this.maxSize,
      ttlMs: this.ttlMs,
      hits: this.stats.hits,
      localHits: this.stats.localHits,
      upstashHits: this.stats.upstashHits,
      semanticHits: this.stats.semanticHits,
      misses: this.stats.misses,
      evictions: this.stats.evictions,
      hitRate: total > 0 ? ((this.stats.hits / total) * 100).toFixed(1) : '0.0',
    };
  }
}

module.exports = new UpstashCache();

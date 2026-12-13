const logger = require('../logger');

/** The model bytes as a file (written once, named by content), so ONNX Runtime honours session options. */
function modelFile(bytes) {
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const paths = require('../paths');
  const hash = crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16);
  const dir = paths.ensureDir(paths.state('models', 'sessions'), 0o700);
  const file = path.join(dir, `${hash}.onnx`);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(`${file}.tmp`, bytes);
    fs.renameSync(`${file}.tmp`, file);
  }
  return file;
}

/** Threads the embedding model may use: the resource preset's background budget, at least 1. */
function embedThreads() {
  try {
    const settings = require('../settings');
    return Math.max(1, Math.min(settings.BACKGROUND_CORES || 1, settings.get('cpu.maxBackgroundConcurrency') || 1));
  } catch (e) {
    return 1;
  }
}

// Shared BGE embedder (Xenova/bge-small-en-v1.5, 384-dim). Loaded ONCE and reused by
// every vector store — the global knowledge base AND each per-project codebase index —
// so we never pay for the model twice. Falls back to a deterministic mock embedding when
// @huggingface/transformers is unavailable, keeping RAG functional (lower quality) offline.
// A single request embeds the SAME query text more than once: the project RAG search,
// the knowledge-base search and the semantic response cache all call embed() with the
// last user message. Measured at ~3ms each, serially, on the critical path before the
// upstream call — so two thirds of that is pure repetition.
//
// Embeddings are a pure function of their input, so a small LRU makes the repeats free.
// Bounded by entry count and by text length: indexing a folder embeds thousands of
// unique chunks, and those should pass through rather than evict the query vectors that
// are about to be reused. Long documents skip the cache entirely for that reason.
const EMBED_CACHE_MAX = 256;
const EMBED_CACHE_MAX_CHARS = 1200;

class Embedder {
  constructor() {
    this.dim = 384;
    this.mode = 'none'; // 'bge' | 'mock'
    this._pipe = null;
    this._ready = false;
    this._initPromise = null;
    this._cache = new Map();   // text → vector, insertion-ordered for LRU eviction
    this._inflight = new Map(); // text → Promise, so concurrent callers share one pass
    this.cacheStats = { hits: 0, misses: 0, coalesced: 0, skipped: 0 };
  }

  async init() {
    if (this._ready) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doInit();
    return this._initPromise;
  }

  async _doInit() {
    try {
      // ONNX Runtime defaults to one thread per physical core, so reading a folder used
      // every core whatever the resource preset said. The session can be capped, but
      // onnxruntime-node 1.14 ignores every session option when the model arrives as a
      // buffer, which is how transformers.js hands it over (measured: 1 thread asked,
      // 5 cores busy). From a file path the options apply (1 thread, 1 core). So the
      // model is written once to the data folder and loaded from there, capped at the
      // preset's background budget: Battery saver 1 thread, Balanced 3, Performance 5
      // on a 4P+6E Mac. Read when the model loads.
      this.threads = embedThreads();
      try {
        // npm nests onnxruntime-node under @huggingface/transformers, so resolve the copy
        // transformers.js itself loads: a top-level require would not find it.
        const tjs = require('path').dirname(require.resolve('@huggingface/transformers'));
        const ort = require(require.resolve('onnxruntime-node', { paths: [tjs] }));
        if (!ort.InferenceSession.__swarmThreads) {
          const create = ort.InferenceSession.create.bind(ort.InferenceSession);
          const threads = this.threads;
          ort.InferenceSession.create = async (src, opts = {}) => {
            const options = { ...opts, executionProviders: ['cpu'], intraOpNumThreads: threads, interOpNumThreads: 1 };
            try {
              return await create(src instanceof Uint8Array ? modelFile(src) : src, options);
            } catch (e) {
              logger.warn('Embedder: thread-capped session failed, using the library default', { error: e.message });
              return create(src, opts);
            }
          };
          ort.InferenceSession.__swarmThreads = true;
        }
      } catch (e) { /* no native runtime: transformers falls back to wasm */ }
      const { pipeline, env } = await import('@huggingface/transformers');
      // In an installed app node_modules is read-only, so the model cache lives with the
      // rest of the user's data. A bundled copy (SWARM_MODEL_DIR) is read first, which
      // spares the ~33MB first-run download.
      if (process.env.SWARM_DATA_DIR) env.cacheDir = require('../paths').state('models');
      if (process.env.SWARM_MODEL_DIR) { env.localModelPath = process.env.SWARM_MODEL_DIR; env.allowLocalModels = true; }
      // q8 = onnx/model_quantized.onnx, the file @xenova/transformers loaded by default
      // (quantized: true) and the one desktop builds bundle; v3+ defaults to fp32 on CPU.
      this._pipe = await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5', { dtype: 'q8' });
      this.dim = 384;
      this.mode = 'bge';
      this._ready = true;
      logger.info('Embedder: BGE loaded (Xenova/bge-small-en-v1.5)', { threads: this.threads });
    } catch (e) {
      this.mode = 'mock';
      this._ready = true;
      logger.warn('Embedder: BGE unavailable — using deterministic mock embeddings', { error: e.message });
    }
  }

  async embed(text) {
    if (!this._ready) await this.init();
    if (!text || !text.trim()) return new Array(this.dim).fill(0);

    const cacheable = text.length <= EMBED_CACHE_MAX_CHARS;
    if (!cacheable) { this.cacheStats.skipped++; return this._embedUncached(text); }

    const hit = this._cache.get(text);
    if (hit) {
      // Refresh recency: delete + set moves the key to the end of the insertion order.
      this._cache.delete(text);
      this._cache.set(text, hit);
      this.cacheStats.hits++;
      return hit;
    }

    // Two searches firing in parallel on the same query must not both run the model.
    const pending = this._inflight.get(text);
    if (pending) { this.cacheStats.coalesced++; return pending; }

    this.cacheStats.misses++;
    const p = this._embedUncached(text).then((vec) => {
      this._cache.set(text, vec);
      while (this._cache.size > EMBED_CACHE_MAX) {
        this._cache.delete(this._cache.keys().next().value);
      }
      this._inflight.delete(text);
      return vec;
    }).catch((e) => {
      this._inflight.delete(text);
      throw e;
    });
    this._inflight.set(text, p);
    return p;
  }

  async _embedUncached(text) {
    if (this._pipe) {
      try {
        const out = await this._pipe(text, { pooling: 'mean', normalize: true });
        return Array.from(out.data);
      } catch (e) {
        logger.warn('Embedder: embed failed, falling back to mock', { error: e.message });
      }
    }
    return this._mock(text);
  }

  /** Drop cached vectors — used when the backing model changes under us. */
  clearCache() {
    this._cache.clear();
    this._inflight.clear();
  }

  _mock(text) {
    const seed = this._hash(text);
    const vec = new Array(this.dim);
    let x = seed;
    for (let i = 0; i < this.dim; i++) {
      x = Math.sin(x * 9301 + 49297) * 49297;
      vec[i] = x - Math.floor(x);
    }
    const mean = vec.reduce((s, v) => s + v, 0) / this.dim;
    for (let i = 0; i < this.dim; i++) vec[i] -= mean;
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
    return norm > 0 ? vec.map(v => v / norm) : vec;
  }

  _hash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = ((h << 5) - h) + str.charCodeAt(i);
      h |= 0;
    }
    return Math.abs(h) + 1;
  }

  cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    let i = 0;
    const limit = n - (n % 4);
    for (; i < limit; i += 4) {
      const a0 = a[i], a1 = a[i+1], a2 = a[i+2], a3 = a[i+3];
      const b0 = b[i], b1 = b[i+1], b2 = b[i+2], b3 = b[i+3];
      dot += a0 * b0 + a1 * b1 + a2 * b2 + a3 * b3;
      na += a0 * a0 + a1 * a1 + a2 * a2 + a3 * a3;
      nb += b0 * b0 + b1 * b1 + b2 * b2 + b3 * b3;
    }
    for (; i < n; i++) {
      const ai = a[i], bi = b[i];
      dot += ai * bi;
      na += ai * ai;
      nb += bi * bi;
    }
    const norm = Math.sqrt(na) * Math.sqrt(nb);
    return norm === 0 ? 0 : dot / norm;
  }
}

module.exports = new Embedder();

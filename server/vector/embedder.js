const logger = require('../logger');

// Shared BGE embedder (Xenova/bge-small-en-v1.5, 384-dim). Loaded ONCE and reused by
// every vector store — the global knowledge base AND each per-project codebase index —
// so we never pay for the model twice. Falls back to a deterministic mock embedding when
// @xenova/transformers is unavailable, keeping RAG functional (lower quality) offline.
class Embedder {
  constructor() {
    this.dim = 384;
    this.mode = 'none'; // 'bge' | 'mock'
    this._pipe = null;
    this._ready = false;
    this._initPromise = null;
  }

  async init() {
    if (this._ready) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doInit();
    return this._initPromise;
  }

  async _doInit() {
    try {
      const { pipeline } = await import('@xenova/transformers');
      this._pipe = await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5');
      this.dim = 384;
      this.mode = 'bge';
      this._ready = true;
      logger.info('Embedder: BGE loaded (Xenova/bge-small-en-v1.5)');
    } catch (e) {
      this.mode = 'mock';
      this._ready = true;
      logger.warn('Embedder: BGE unavailable — using deterministic mock embeddings', { error: e.message });
    }
  }

  async embed(text) {
    if (!this._ready) await this.init();
    if (!text || !text.trim()) return new Array(this.dim).fill(0);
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

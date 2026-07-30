const fs = require('fs');
const path = require('path');
const embedder = require('./embedder');
const logger = require('../logger');

// Generic file-persisted vector store backed by the shared embedder. One instance per
// corpus: the global knowledge base, or a single project's codebase index. Cosine top-K
// with a mode-aware relevance floor (mock embeddings are noisy, so we don't filter them).
class VectorStore {
  constructor(filePath, opts = {}) {
    this.filePath = filePath;
    this.documents = [];
    this.embeddings = [];
    this.maxDocs = opts.maxDocs || 6000;
    this._dirty = false;
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const d = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.documents = d.documents || [];
        this.embeddings = d.embeddings || [];
      }
    } catch (e) {
      logger.warn('VectorStore: load failed', { file: this.filePath, error: e.message });
    }
  }

  // Coalesced async persistence: never block the event loop on a full-corpus
  // rewrite (this file grows to thousands of 384-float vectors). Overlapping
  // saves collapse into one in-flight write plus at most one queued re-flush
  // that captures the latest snapshot.
  save() {
    this._dirty = true;
    if (this._saving) return;
    this._flush();
  }

  _flush() {
    this._saving = true;
    this._dirty = false;
    let payload;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      payload = JSON.stringify({
        documents: this.documents,
        embeddings: this.embeddings,
        mode: embedder.mode,
      });
    } catch (e) {
      this._saving = false;
      logger.error('VectorStore: save failed', { file: this.filePath, error: e.message });
      return;
    }
    fs.writeFile(this.filePath, payload, (err) => {
      this._saving = false;
      if (err) { logger.error('VectorStore: save failed', { file: this.filePath, error: err.message }); return; }
      if (this._dirty) this._flush();
    });
  }

  _trim() {
    if (this.documents.length > this.maxDocs) {
      this.documents = this.documents.slice(-this.maxDocs);
      this.embeddings = this.embeddings.slice(-this.maxDocs);
    }
  }

  async add(text, metadata = {}, { save = true } = {}) {
    const vec = await embedder.embed(text);
    this.documents.push({ id: this.documents.length, text, metadata, timestamp: Date.now() });
    this.embeddings.push(vec);
    this._trim();
    if (save) this.save(); else this._dirty = true;
    return this.documents.length - 1;
  }

  // Bulk add with a single flush — used by folder indexing to avoid a write per chunk.
  async addMany(items, { save = true } = {}) {
    for (const it of items) {
      const vec = await embedder.embed(it.text);
      this.documents.push({ id: this.documents.length, text: it.text, metadata: it.metadata || {}, timestamp: Date.now() });
      this.embeddings.push(vec);
    }
    this._trim();
    if (save) this.save(); else this._dirty = true;
    return items.length;
  }

  async search(query, topK = 5) {
    if (this.embeddings.length === 0) return [];
    const q = await embedder.embed(query);
    const scored = this.embeddings.map((v, i) => ({ i, score: embedder.cosine(q, v) }));
    scored.sort((a, b) => b.score - a.score);
    const threshold = embedder.mode === 'mock' ? 0.0 : 0.15;
    return scored
      .filter(s => s.score > threshold)
      .slice(0, Math.min(topK, scored.length))
      .map(s => ({ ...this.documents[s.i], score: Math.round(s.score * 1000) / 1000 }));
  }

  clear() {
    this.documents = [];
    this.embeddings = [];
    this.save();
  }

  get size() { return this.documents.length; }
}

module.exports = VectorStore;

const fs = require('fs');
const path = require('path');
const logger = require('../logger');
const context = require('../context');
const embedder = require('../vector/embedder');

const INDEX_DIR = require('../paths').state('knowledge');
const INDEX_FILE = path.join(INDEX_DIR, 'vector-index.json');
const DOCS_FILE = path.join(INDEX_DIR, 'documents.json');

const MAX_DOCS = 2000;
// How similar a note must be to the question before it is worth a model's attention. Measured
// with this embedding model: follow-up questions about an earlier result score 0.56 to 0.84
// against it, unrelated ones 0.32 to 0.51. (Unrelated text never scores near 0 here, so the
// earlier floor of 0.1 let four notes into every single prompt.)
const RELEVANT = 0.55;

// A rolling memory of what the agents produced (cosine search over BGE embeddings), so that a
// later request can build on it. Every note belongs to one account and one project, and only
// comes back there. Embedding is delegated to the shared embedder so the model loads once.
class KnowledgeRetrieval {
  constructor() {
    this.documents = [];
    this.embeddings = [];
    this.dim = embedder.dim;
    this._ready = false;
    this._initPromise = null;
    this._ensureDir();
    this._loadIndex();
  }

  _ensureDir() {
    if (!fs.existsSync(INDEX_DIR)) fs.mkdirSync(INDEX_DIR, { recursive: true });
  }

  get _embeddingMode() { return embedder.mode === 'none' ? 'mock' : embedder.mode; }

  async init() {
    if (this._ready) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doInit();
    return this._initPromise;
  }

  async _doInit() {
    await embedder.init();
    this.dim = embedder.dim;
    this._ready = true;

    // One-time migration: if the on-disk vectors were mock-embedded but BGE is now
    // available, re-embed so retrieval quality matches the live embedder.
    if (embedder.mode === 'bge' && this.documents.length > 0 && this.embeddings.length > 0) {
      const sample = this.embeddings[0];
      const looksMock = Array.isArray(sample) && sample.length === this.dim && sample.every(v => v >= -1 && v <= 1) && this._loadedMode === 'mock';
      if (looksMock) {
        logger.info('Knowledge retrieval: re-embedding documents with BGE');
        this.embeddings = [];
        for (const doc of this.documents) this.embeddings.push(await embedder.embed(doc.text));
        this._saveIndex();
        logger.info('Knowledge retrieval: re-embedding complete', { count: this.documents.length });
      }
    }
  }

  async embed(text) {
    return embedder.embed(text);
  }

  /** Whose note it is: the signed-in account (none: the local user) and the project. */
  _scope({ projectId = null } = {}) {
    return { owner: context.owner() || null, projectId: projectId || null };
  }

  async addDocument(text, metadata = {}, scope = {}) {
    if (!String(text || '').trim()) return;
    const whose = this._scope(scope);
    const vec = await embedder.embed(text);
    this.documents.push({ id: this.documents.length, text, metadata, scope: whose, timestamp: Date.now() });
    this.embeddings.push(vec);
    if (this.documents.length > MAX_DOCS) {
      this.documents.splice(0, this.documents.length - MAX_DOCS);
      this.embeddings.splice(0, this.embeddings.length - MAX_DOCS);
    }
    this._saveIndex();
  }

  /** Notes that are about the same thing as `query`, best first, from this account and project only. */
  async search(query, topK = 5, scope = {}) {
    const whose = this._scope(scope);
    // A note from before notes had a scope cannot be placed, so nobody gets it.
    const mine = this.documents.map((d, i) => i)
      .filter((i) => { const s = this.documents[i].scope; return s && s.owner === whose.owner && s.projectId === whose.projectId; });
    if (!mine.length) return [];
    const qVec = await embedder.embed(query);
    if (embedder.mode === 'mock') return [];   // hash vectors are noise, not search results

    return mine.map((i) => ({ doc: this.documents[i], score: embedder.cosine(qVec, this.embeddings[i]) }))
      .filter((r) => r.score >= RELEVANT)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((r) => ({ ...r.doc, score: Math.round(r.score * 1000) / 1000 }));
  }

  _saveIndex() {
    try {
      fs.writeFileSync(INDEX_FILE, JSON.stringify({ embeddings: this.embeddings, dim: this.dim, mode: this._embeddingMode }), 'utf8');
      fs.writeFileSync(DOCS_FILE, JSON.stringify(this.documents), 'utf8');
    } catch (e) {
      logger.error('Failed to save index', { error: e.message });
    }
  }

  _loadIndex() {
    try {
      if (fs.existsSync(INDEX_FILE) && fs.existsSync(DOCS_FILE)) {
        const idx = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
        this.embeddings = idx.embeddings || [];
        this.dim = idx.dim || embedder.dim;
        this._loadedMode = idx.mode || 'mock';
        this.documents = JSON.parse(fs.readFileSync(DOCS_FILE, 'utf8'));
        logger.info('Knowledge retrieval: loaded index', { docs: this.documents.length, mode: this._loadedMode });
      }
    } catch (e) {
      logger.warn('Failed to load index', { error: e.message });
    }
  }

  getStats() {
    return {
      documents: this.documents.length,
      embeddings: this.embeddings.length,
      dim: this.dim,
      ready: this._ready,
      hasEmbedder: embedder.mode === 'bge',
      embeddingMode: this._embeddingMode,
    };
  }
}

module.exports = new KnowledgeRetrieval();

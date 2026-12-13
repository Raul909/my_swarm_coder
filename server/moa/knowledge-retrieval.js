const fs = require('fs');
const path = require('path');
const logger = require('../logger');
const embedder = require('../vector/embedder');

const INDEX_DIR = require('../paths').state('knowledge');
const INDEX_FILE = path.join(INDEX_DIR, 'vector-index.json');
const DOCS_FILE = path.join(INDEX_DIR, 'documents.json');

// Global knowledge base (FAISS-style cosine over BGE embeddings) shared across the MoA
// pipeline. Holds project-agnostic conventions plus a rolling memory of past queries and
// agent outputs. Embedding is delegated to the shared embedder so the model loads once.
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

  async addDocument(text, metadata = {}) {
    const vec = await embedder.embed(text);
    const id = this.documents.length;
    this.documents.push({ id, text, metadata, timestamp: Date.now() });
    this.embeddings.push(vec);
    this._saveIndex();
    return id;
  }

  async addDocuments(docs) {
    for (const doc of docs) {
      const vec = await embedder.embed(doc.text);
      this.documents.push({ id: this.documents.length, text: doc.text, metadata: doc.metadata || {}, timestamp: Date.now() });
      this.embeddings.push(vec);
    }
    this._saveIndex();
  }

  async search(query, topK = 5) {
    if (this.embeddings.length === 0) return [];
    const qVec = await embedder.embed(query);
    if (embedder.mode === 'mock') return [];   // hash vectors are noise, not search results

    const scores = this.embeddings.map((vec, i) => ({ id: i, score: embedder.cosine(qVec, vec) }));
    scores.sort((a, b) => b.score - a.score);
    const threshold = 0.1;
    const top = scores.filter(s => s.score > threshold).slice(0, Math.min(topK, scores.length));

    return top.map(s => ({
      ...this.documents[s.id],
      score: Math.round(s.score * 1000) / 1000,
    }));
  }

  async seedDefault() {
    if (this.documents.length > 0) return;
    const defaults = [
      { text: 'Express.js middleware stack: cors(), express.json(), express.static(). Routes defined with app.get/post/put/delete. Async handlers must use try/catch or wrap with asyncHandler.', metadata: { source: 'convention', category: 'backend' } },
      { text: 'SSE streaming protocol: Content-Type: text/event-stream, Cache-Control: no-cache, Connection: keep-alive, X-Accel-Buffering: no. Each message is "data: " + JSON + "\\n\\n". Use res.flush() for immediate delivery.', metadata: { source: 'convention', category: 'streaming' } },
      { text: 'Token bucket rate limiter: global bucket (60rps, refill 10/s), per-provider buckets (NVIDIA: 30rps, OpenRouter: 60rps, Ollama: 120rps), per-key bucket (8 burst, refill 2/s). Exponential backoff retry with jitter.', metadata: { source: 'convention', category: 'infrastructure' } },
      { text: 'NVIDIA NIM API: base URL https://integrate.api.nvidia.com/v1. Models: meta/llama-3.1-70b-instruct, meta/llama-3.3-70b-instruct, nvidia/llama-3.3-nemotron-super-49b-v1. Free tier has rate limits.', metadata: { source: 'convention', category: 'providers' } },
      { text: 'OpenRouter API: base URL https://openrouter.ai/api/v1. Auto-routing with openrouter/auto. Supports many models including deepseek/deepseek-coder, google/gemini-2.0-flash-exp:free, meta-llama/llama-3.1-70b-instruct.', metadata: { source: 'convention', category: 'providers' } },
      { text: 'Ollama local API: http://localhost:11434/v1. Models: llama3.1, qwen2.5-coder, deepseek-r1. Zero-cost local inference. Auto-discovery via GET /api/tags.', metadata: { source: 'convention', category: 'providers' } },
      { text: 'File-persisted sessions with 24h TTL. Sessions stored as JSON in .swarm/sessions/. Max 100 messages per session. SessionManager is a singleton with auto-cleanup every 5 minutes.', metadata: { source: 'convention', category: 'session' } },
      { text: 'Dual-layer response cache: LRU (1000 entries, 1h TTL) + optional Upstash Redis. Cache key = SHA256(messages + model + mode + temperature). Hit rate tracked per session.', metadata: { source: 'convention', category: 'caching' } },
      { text: 'MoA pipeline orchestrator flow: User Query -> Planner (task decomposition) -> Knowledge Retrieval (RAG augmentation) -> Branch Agents (Research, Coding, Math in parallel per dependency batch) -> Critic (review + optional revision) -> Aggregator (synthesis) -> Final Response.', metadata: { source: 'convention', category: 'architecture' } },
      { text: 'Playwright headless browser for JS-rendered scraping. Uses stealth evasion (webdriver false, realistic viewport/user-agent, locale en-US). Falls back to raw HTTP with gzip decompression and anti-bot headers.', metadata: { source: 'convention', category: 'scraping' } },
      { text: 'MoE (Mixture of Experts) router selects models per agent type. Auto-switches NIM->Ollama when NIM is degraded. Per-role fallback chains: nemotron-super-49b -> llama-3.1-70b -> llama-3.1-8b, then local Ollama.', metadata: { source: 'convention', category: 'architecture' } },
    ];
    await this.addDocuments(defaults);
    logger.info('Knowledge retrieval: seeded default documents', { count: defaults.length });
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

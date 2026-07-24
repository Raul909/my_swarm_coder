const fs = require('fs');
const path = require('path');
const logger = require('../logger');

const INDEX_DIR = path.join(__dirname, '..', '..', '.swarm', 'knowledge');
const INDEX_FILE = path.join(INDEX_DIR, 'vector-index.json');
const DOCS_FILE = path.join(INDEX_DIR, 'documents.json');

class KnowledgeRetrieval {
  constructor() {
    this.documents = [];
    this.embeddings = [];
    this.dim = 384;
    this._ready = false;
    this._embedder = null;
    this._initPromise = null;
    this._embeddingMode = 'none';
    this._ensureDir();
    this._loadIndex();
  }

  _ensureDir() {
    if (!fs.existsSync(INDEX_DIR)) fs.mkdirSync(INDEX_DIR, { recursive: true });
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
      this._embedder = await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5');
      this.dim = 384;
      this._ready = true;
      this._embeddingMode = 'bge';
      logger.info('Knowledge retrieval: BGE embedder loaded (Xenova/bge-small-en-v1.5)');

      if (this.documents.length > 0 && this.embeddings.length > 0 && this.embeddings[0].length === 384) {
        const sample = this.embeddings[0];
        const isMock = sample.every(v => v >= -1 && v <= 1);
        if (!isMock) {
          logger.info('Knowledge retrieval: re-embedding documents with BGE');
          this.embeddings = [];
          for (const doc of this.documents) {
            const vec = await this._doEmbed(doc.text);
            this.embeddings.push(vec);
          }
          this._saveIndex();
          logger.info('Knowledge retrieval: re-embedding complete', { count: this.documents.length });
        }
      }
    } catch (e) {
      logger.warn('Knowledge retrieval: BGE unavailable, using fallback embeddings', { error: e.message });
      this._embeddingMode = 'mock';
      this._ready = true;
    }
  }

  async _doEmbed(text) {
    if (!text || text.trim().length === 0) return new Array(this.dim).fill(0);
    if (this._embedder) {
      try {
        const output = await this._embedder(text, { pooling: 'mean', normalize: true });
        return Array.from(output.data);
      } catch (e) {
        logger.warn('BGE embedding failed', { error: e.message });
      }
    }
    return this._mockEmbed(text);
  }

  async embed(text) {
    if (!this._ready) await this.init();
    return this._doEmbed(text);
  }

  _mockEmbed(text) {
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

  async addDocument(text, metadata = {}) {
    const vec = await this.embed(text);
    const id = this.documents.length;
    this.documents.push({ id, text, metadata, timestamp: Date.now() });
    this.embeddings.push(vec);
    this._saveIndex();
    return id;
  }

  async addDocuments(docs) {
    for (const doc of docs) {
      await this.addDocument(doc.text, doc.metadata || {});
    }
  }

  async search(query, topK = 5) {
    if (this.embeddings.length === 0) return [];
    const qVec = await this.embed(query);

    const scores = this.embeddings.map((vec, i) => ({
      id: i, score: this._cosineSimilarity(qVec, vec),
    }));

    scores.sort((a, b) => b.score - a.score);
    const threshold = this._embeddingMode === 'mock' ? 0.0 : 0.1;
    const top = scores.filter(s => s.score > threshold).slice(0, Math.min(topK, scores.length));

    return top.map(s => ({
      ...this.documents[s.id],
      score: Math.round(s.score * 1000) / 1000,
    }));
  }

  _cosineSimilarity(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    const norm = Math.sqrt(na) * Math.sqrt(nb);
    return norm === 0 ? 0 : dot / norm;
  }

  async seedDefault() {
    if (this.documents.length > 0) return;
    const defaults = [
      { text: 'Express.js middleware stack: cors(), express.json(), express.static(). Routes defined with app.get/post/put/delete. Async handlers must use try/catch or wrap with asyncHandler.', metadata: { source: 'convention', category: 'backend' } },
      { text: 'SSE streaming protocol: Content-Type: text/event-stream, Cache-Control: no-cache, Connection: keep-alive, X-Accel-Buffering: no. Each message is "data: " + JSON + "\\n\\n". Use res.flush() for immediate delivery.', metadata: { source: 'convention', category: 'streaming' } },
      { text: 'Token bucket rate limiter: global bucket (60rps, refill 10/s), per-provider buckets (NVIDIA: 30rps, OpenRouter: 60rps, Ollama: 120rps), per-key bucket (8 burst, refill 2/s). Exponential backoff retry with jitter.', metadata: { source: 'convention', category: 'infrastructure' } },
      { text: 'NVIDIA NIM API: base URL https://integrate.api.nvidia.com/v1. Models: meta/llama-3.1-70b-instruct, meta/llama-3.3-70b-instruct, deepseek-ai/deepseek-r1, nvidia/llama-3.1-nemotron-70b-instruct. Free tier has rate limits.', metadata: { source: 'convention', category: 'providers' } },
      { text: 'OpenRouter API: base URL https://openrouter.ai/api/v1. Auto-routing with openrouter/auto. Supports many models including deepseek/deepseek-coder, google/gemini-2.0-flash-exp:free, meta-llama/llama-3.1-70b-instruct.', metadata: { source: 'convention', category: 'providers' } },
      { text: 'Ollama local API: http://localhost:11434/v1. Models: llama3.1, qwen2.5-coder, deepseek-r1. Zero-cost local inference. Auto-discovery via GET /api/tags.', metadata: { source: 'convention', category: 'providers' } },
      { text: 'File-persisted sessions with 24h TTL. Sessions stored as JSON in .swarm/sessions/. Max 100 messages per session. SessionManager is a singleton with auto-cleanup every 5 minutes.', metadata: { source: 'convention', category: 'session' } },
      { text: 'Dual-layer response cache: LRU (1000 entries, 1h TTL) + optional Upstash Redis. Cache key = SHA256(messages + model + mode + temperature). Hit rate tracked per session.', metadata: { source: 'convention', category: 'caching' } },
      { text: 'MoA pipeline orchestrator flow: User Query -> Planner (task decomposition) -> Branch Agents (Research, Coding, Math in parallel per dependency batch) -> Knowledge Retrieval -> Critic (review + optional revision) -> Aggregator (synthesis) -> Final Response.', metadata: { source: 'convention', category: 'architecture' } },
      { text: 'Playwright headless browser for JS-rendered scraping. Uses stealth evasion (webdriver false, realistic viewport/user-agent, locale en-US). Falls back to raw HTTP with gzip decompression and anti-bot headers.', metadata: { source: 'convention', category: 'scraping' } },
      { text: 'MoE (Mixture of Experts) router selects models per agent type with weighted random selection. Weights adjusted dynamically based on provider health (healthy=1x, degraded=0.3x, down=0x). Failure penalties applied per agent.', metadata: { source: 'convention', category: 'architecture' } },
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
        this.dim = idx.dim || 384;
        this._embeddingMode = idx.mode || 'mock';
        this.documents = JSON.parse(fs.readFileSync(DOCS_FILE, 'utf8'));
        logger.info('Knowledge retrieval: loaded index', { docs: this.documents.length, mode: this._embeddingMode });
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
      hasEmbedder: !!this._embedder,
      embeddingMode: this._embeddingMode,
    };
  }
}

module.exports = new KnowledgeRetrieval();

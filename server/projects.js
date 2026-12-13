const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const VectorStore = require('./vector/store');
const logger = require('./logger');
const { readJson, writeJsonAtomic, isCorrupt, acknowledgeCorrupt } = require('./utils/atomic-json');
const { isSafeId, assertSafeId, resolveInside } = require('./utils/safe-id');

// ─── Antigravity-style local workspaces ──────────────────────────────────────
// A "project" is a local folder the user points us at. On creation we walk the tree and
// index its code/text files into a per-project vector store (BGE embeddings), giving the
// MoA pipeline and Simple mode real codebase context. Each project holds many chats; each
// chat keeps its own conversation history + cached plan, while sharing the project index.

const ROOT = require('./paths').state('projects');
const INDEX_FILE = path.join(ROOT, 'projects.json');

const CODE_EXT = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.php', '.swift', '.m', '.mm', '.scala', '.sh',
  '.bash', '.zsh', '.sql', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue',
  '.svelte', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.env', '.md', '.mdx',
  '.txt', '.rst', '.xml', '.gradle', '.tf', '.lua', '.r', '.dart', '.ex', '.exs', '.clj',
  '.astro', '.proto', '.graphql', '.prisma',
]);
const BASENAME_ALLOW = new Set([
  'Dockerfile', 'Makefile', 'README', 'LICENSE', '.gitignore', '.env', '.env.local', '.env.example',
  'package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json', 'Cargo.toml', 'pyproject.toml',
  'go.mod', 'go.sum', 'Gemfile', 'requirements.txt', 'docker-compose.yml', 'docker-compose.yaml',
]);

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt', '.cache',
  'coverage', '.venv', 'venv', 'env', '__pycache__', '.pytest_cache', 'vendor', 'target',
  '.idea', '.vscode', '.gradle', '.swarm', '.terraform', 'bower_components', '.parcel-cache',
  '.turbo', 'tmp', 'logs', '.DS_Store', '.mypy_cache', '.expo', 'Pods',
]);

const MAX_FILE_BYTES = 220 * 1024;   // skip large/generated files
const MAX_FILES = 800;               // cap files walked/indexed per project
const MAX_CHUNKS = 5000;             // cap chunks embedded per project
const CHUNK_SIZE = 1400;
const CHUNK_OVERLAP = 200;
const MAX_CHATS_PER_PROJECT = 100;
const MAX_CHAT_HISTORY = 100;

class ProjectManager {
  constructor() {
    this.projects = new Map(); // id -> meta
    this.stores = new Map();   // id -> VectorStore
    this._ensureRoot();
    this._loadIndex();
  }

  _ensureRoot() {
    if (!fs.existsSync(ROOT)) fs.mkdirSync(ROOT, { recursive: true });
  }

  // Ids become folder and file names: refuse anything but a plain id, and check the result stays under ROOT.
  _projectDir(id) { return resolveInside(ROOT, assertSafeId(id, 'project id')); }
  _vectorsFile(id) { return path.join(this._projectDir(id), 'vectors.json'); }
  _chatsDir(id) { return path.join(this._projectDir(id), 'chats'); }
  _chatFile(id, chatId) { return resolveInside(this._chatsDir(id), `${assertSafeId(chatId, 'chat id')}.json`); }

  _loadIndex() {
    try {
      // A file that does not parse is copied to projects.json.bad and the app starts empty; the
      // copy stays, so the next save does not destroy the old data (bug V-09).
      const arr = readJson(INDEX_FILE, []);
      if (isCorrupt(INDEX_FILE) && fs.existsSync(`${INDEX_FILE}.bad`)) {
        logger.warn('Projects: index was unreadable, kept a copy', { file: `${INDEX_FILE}.bad` });
        acknowledgeCorrupt(INDEX_FILE);
      }
      for (const p of Array.isArray(arr) ? arr : []) {
        if (!p || !isSafeId(p.id)) continue;
        if (p.index && p.index.status === 'indexing') p.index.status = 'ready';
        this.projects.set(p.id, p);
      }
      if (this.projects.size) logger.info('Projects: loaded index', { count: this.projects.size });
    } catch (e) {
      logger.warn('Projects: failed to load index', { error: e.message });
    }
  }

  _saveIndex() {
    try {
      this._ensureRoot();
      writeJsonAtomic(INDEX_FILE, Array.from(this.projects.values()));
    } catch (e) {
      logger.error('Projects: failed to save index', { error: e.message });
    }
  }

  _store(id) {
    if (!this.stores.has(id)) {
      this.stores.set(id, new VectorStore(this._vectorsFile(id), { maxDocs: MAX_CHUNKS }));
    }
    return this.stores.get(id);
  }

  list() {
    return Array.from(this.projects.values()).map(p => this._public(p)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  _public(p) {
    const chats = this._listChatFiles(p.id).length;
    return {
      id: p.id, name: p.name, folderPath: p.folderPath,
      ...(p.owner ? { owner: p.owner } : {}),
      createdAt: p.createdAt, updatedAt: p.updatedAt,
      index: p.index || { status: 'unknown', files: 0, chunks: 0, skipped: 0 },
      chatCount: chats,
    };
  }

  get(id) { return this.projects.get(id) || null; }

  _sanitizePath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    let cleaned = rawPath.trim().replace(/^['"]|['"]$/g, '');
    cleaned = cleaned.replace(/^~(?=$|\/)/, process.env.HOME || '~');
    return path.resolve(cleaned);
  }

  // `owner` is the signed-in user's id, or null for the local user (bug V-26).
  create({ name, folderPath, owner }) {
    if (!folderPath || typeof folderPath !== 'string') {
      const err = new Error('folderPath is required'); err.code = 'BAD_PATH'; throw err;
    }
    const abs = this._sanitizePath(folderPath);
    let stat;
    try { stat = fs.statSync(abs); } catch (e) {
      const err = new Error(`Folder not found: ${abs}`); err.code = 'NO_DIR'; throw err;
    }
    if (!stat.isDirectory()) {
      const err = new Error(`Not a directory: ${abs}`); err.code = 'NOT_DIR'; throw err;
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    const meta = {
      id,
      ...(owner ? { owner } : {}),
      name: (name && name.trim()) || path.basename(abs) || 'Project',
      folderPath: abs,
      createdAt: now,
      updatedAt: now,
      fileHashes: {},
      index: { status: 'pending', files: 0, chunks: 0, skipped: 0, startedAt: null, finishedAt: null },
    };
    fs.mkdirSync(this._chatsDir(id), { recursive: true });
    this.projects.set(id, meta);
    this._saveIndex();

    setImmediate(() => this._indexFolder(id).catch(e => {
      logger.error('Index error', { id, error: e.message });
      if (meta) { meta.index.status = 'error'; meta.index.error = e.message; this._saveIndex(); }
    }));
    return this._public(meta);
  }

  async reindex(id) {
    const meta = this.get(id);
    if (!meta) return null;
    this._store(id).clear();
    meta.fileHashes = {};
    meta.index = { status: 'pending', files: 0, chunks: 0, skipped: 0, startedAt: null, finishedAt: null };
    this._saveIndex();
    setImmediate(() => this._indexFolder(id).catch(e => {
      logger.error('Reindex error', { id, error: e.message });
      if (meta) { meta.index.status = 'error'; meta.index.error = e.message; this._saveIndex(); }
    }));
    return this._public(meta);
  }

  /** Remove a project and its state folder. False when there is no such project. */
  remove(id) {
    if (!isSafeId(id) || !this.projects.has(id)) return false;
    this.projects.delete(id);
    this.stores.delete(id);
    try { fs.rmSync(this._projectDir(id), { recursive: true, force: true }); } catch (e) {}
    this._saveIndex();
    return true;
  }

  _walk(dir, out, skipped) {
    if (out.length >= MAX_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (out.length >= MAX_FILES) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        this._walk(full, out, skipped);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const base = ent.name;
        const allowed = CODE_EXT.has(ext) || BASENAME_ALLOW.has(base) || base.startsWith('Dockerfile') || base.startsWith('.env');
        if (!allowed) { skipped.count++; continue; }
        let st;
        try { st = fs.statSync(full); } catch (e) { continue; }
        if (st.size > MAX_FILE_BYTES || st.size === 0) { skipped.count++; continue; }
        out.push({ full, size: st.size });
      }
    }
  }

  _hashText(str) {
    return crypto.createHash('sha256').update(str).digest('hex').slice(0, 16);
  }

  _chunk(text, relPath) {
    const chunks = [];
    if (text.length <= CHUNK_SIZE) {
      chunks.push(text);
    } else {
      for (let i = 0; i < text.length; i += (CHUNK_SIZE - CHUNK_OVERLAP)) {
        chunks.push(text.slice(i, i + CHUNK_SIZE));
        if (chunks.length > 60) break;
      }
    }
    return chunks.map((c, i) => ({
      text: `File: ${relPath}${chunks.length > 1 ? ` (part ${i + 1}/${chunks.length})` : ''}\n\n${c}`,
      metadata: { source: 'codebase', file: relPath, chunk: i },
    }));
  }

  async _indexFolder(id) {
    const meta = this.get(id);
    if (!meta) return;
    meta.index.status = 'indexing';
    meta.index.startedAt = Date.now();
    this._saveIndex();

    try {
      const files = [];
      const skipped = { count: 0 };
      this._walk(meta.folderPath, files, skipped);

      const store = this._store(id);
      store.clear();

      meta.fileHashes = meta.fileHashes || {};
      const newHashes = {};

      let chunkCount = 0;
      let fileCount = 0;
      let batch = [];
      for (const f of files) {
        if (chunkCount >= MAX_CHUNKS) break;
        let content;
        try { content = fs.readFileSync(f.full, 'utf8'); } catch (e) { continue; }
        if (!content || !content.trim()) continue;
        if (content.includes('\u0000')) { skipped.count++; continue; }
        
        const rel = path.relative(meta.folderPath, f.full);
        const hash = this._hashText(content);
        newHashes[rel] = hash;

        const pieces = this._chunk(content, rel);
        for (const p of pieces) {
          if (chunkCount >= MAX_CHUNKS) break;
          batch.push(p);
          chunkCount++;
        }
        fileCount++;

        if (batch.length >= 64) {
          await store.addMany(batch, { save: false });
          batch = [];
          meta.index.files = fileCount;
          meta.index.chunks = chunkCount;
          this._saveIndex();
        }
      }
      if (batch.length) await store.addMany(batch, { save: false });
      store.save();

      meta.fileHashes = newHashes;
      meta.index.status = 'ready';
      meta.index.files = fileCount;
      meta.index.chunks = chunkCount;
      meta.index.skipped = skipped.count;
      meta.index.finishedAt = Date.now();
      meta.updatedAt = Date.now();
      this._saveIndex();
      logger.info('Projects: indexed with hash caching', { id, files: fileCount, chunks: chunkCount, skipped: skipped.count });
    } catch (err) {
      meta.index.status = 'error';
      meta.index.error = err.message;
      this._saveIndex();
      throw err;
    }
  }

  /**
   * Resolve when no vector index write is in flight or queued, or after `timeoutMs`. The
   * shutdown path calls this so an index written just before a quit reaches the disk (bug V-10).
   * The project index itself is written synchronously and needs nothing here.
   * @param {number} [timeoutMs]
   * @returns {Promise<boolean>} true when everything reached the disk
   */
  async flush(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const store of this.stores.values()) if (store._dirty && !store._saving) store.save();
      let busy = false;
      for (const store of this.stores.values()) if (store._saving || store._dirty) busy = true;
      if (!busy) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  getTree(id) {
    const meta = this.get(id);
    if (!meta || !fs.existsSync(meta.folderPath)) return [];
    
    const buildTree = (dir, depth = 0) => {
      if (depth > 4) return [];
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return []; }
      const items = [];
      for (const ent of entries) {
        if (IGNORE_DIRS.has(ent.name) || (ent.name.startsWith('.') && !ent.name.startsWith('.env') && ent.name !== '.gitignore')) continue;
        const full = path.join(dir, ent.name);
        const rel = path.relative(meta.folderPath, full);
        if (ent.isDirectory()) {
          items.push({ name: ent.name, path: rel, type: 'directory', children: buildTree(full, depth + 1) });
        } else if (ent.isFile()) {
          items.push({ name: ent.name, path: rel, type: 'file' });
        }
      }
      return items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
    };

    return buildTree(meta.folderPath);
  }

  async searchProject(id, query, topK = 6) {
    const meta = this.get(id);
    if (!meta) return [];
    try {
      return await this._store(id).search(query, topK);
    } catch (e) {
      logger.warn('Projects: search failed', { id, error: e.message });
      return [];
    }
  }

  // Add a piece of derived knowledge (e.g. a Q/A exchange) to the project's vector memory.
  async remember(id, text, metadata = {}) {
    const meta = this.get(id);
    if (!meta || !text || !text.trim()) return;
    try { await this._store(id).add(text.slice(0, 3000), { source: 'memory', ...metadata }); } catch (e) {}
  }

  // ── Chats ──────────────────────────────────────────────────────────────────
  _listChatFiles(id) {
    try {
      return fs.readdirSync(this._chatsDir(id)).filter(f => f.endsWith('.json'));
    } catch (e) { return []; }
  }

  listChats(id) {
    if (!this.get(id)) return [];
    return this._listChatFiles(id).map(f => {
      try {
        const c = JSON.parse(fs.readFileSync(this._chatFile(id, f.replace(/\.json$/, '')), 'utf8'));
        return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: (c.history || []).length };
      } catch (e) { return null; }
    }).filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  createChat(id, { title } = {}) {
    const meta = this.get(id);
    if (!meta) return null;
    if (this._listChatFiles(id).length >= MAX_CHATS_PER_PROJECT) {
      const err = new Error('Chat limit reached for this project'); err.code = 'CHAT_LIMIT'; throw err;
    }
    const chatId = crypto.randomUUID();
    const now = Date.now();
    const chat = { id: chatId, projectId: id, title: (title && title.trim()) || 'New chat', createdAt: now, updatedAt: now, history: [], lastCachedPlan: null };
    this._saveChat(id, chat);
    meta.updatedAt = now;
    this._saveIndex();
    return { id: chat.id, title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, messageCount: 0 };
  }

  getChat(id, chatId) {
    try {
      return JSON.parse(fs.readFileSync(this._chatFile(id, chatId), 'utf8'));
    } catch (e) { return null; }
  }

  _saveChat(id, chat) {
    try {
      fs.mkdirSync(this._chatsDir(id), { recursive: true });
      writeJsonAtomic(this._chatFile(id, chat.id), chat, { space: 0 });
    } catch (e) { logger.error('Projects: save chat failed', { id, chatId: chat.id, error: e.message }); }
  }

  appendMessage(id, chatId, role, content, meta = {}) {
    const chat = this.getChat(id, chatId);
    if (!chat) return null;
    const entry = { role, content, ...meta, timestamp: Date.now() };
    chat.history.push(entry);
    if (chat.history.length > MAX_CHAT_HISTORY) chat.history = chat.history.slice(-MAX_CHAT_HISTORY);
    // Auto-title from the first user turn.
    if (role === 'user' && (chat.title === 'New chat' || !chat.title)) {
      chat.title = content.slice(0, 48).replace(/\s+/g, ' ').trim() || 'New chat';
    }
    chat.updatedAt = Date.now();
    this._saveChat(id, chat);
    const pm = this.get(id); if (pm) { pm.updatedAt = Date.now(); this._saveIndex(); }
    return entry;
  }

  setCachedPlan(id, chatId, planText) {
    const chat = this.getChat(id, chatId);
    if (!chat) return;
    chat.lastCachedPlan = { timestamp: new Date().toISOString(), planText };
    chat.updatedAt = Date.now();
    this._saveChat(id, chat);
  }

  renameChat(id, chatId, title) {
    const chat = this.getChat(id, chatId);
    if (!chat) return null;
    chat.title = (title && title.trim()) || chat.title;
    chat.updatedAt = Date.now();
    this._saveChat(id, chat);
    return { id: chat.id, title: chat.title, updatedAt: chat.updatedAt };
  }

  clearChat(id, chatId) {
    const chat = this.getChat(id, chatId);
    if (!chat) return;
    chat.history = [];
    chat.lastCachedPlan = null;
    chat.updatedAt = Date.now();
    this._saveChat(id, chat);
  }

  /** Delete one chat file. False when the id is not a plain id or the chat does not exist. */
  deleteChat(id, chatId) {
    if (!isSafeId(id) || !isSafeId(chatId)) return false;
    try { fs.unlinkSync(this._chatFile(id, chatId)); return true; } catch (e) { return false; }
  }

  getStats() {
    let chats = 0;
    for (const id of this.projects.keys()) chats += this._listChatFiles(id).length;
    return { projects: this.projects.size, chats };
  }
}

module.exports = new ProjectManager();

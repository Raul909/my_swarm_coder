const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const VectorStore = require('./vector/store');
const embedder = require('./vector/embedder');
const logger = require('./logger');
const { IGNORED, EXCLUDED, entryType, toRel } = require('./files');
const { resolveFolder, realFolder, folderError } = require('./utils/folder-path');
const { decodeText } = require('./utils/text-file');
const { readJson, writeJsonAtomic, isCorrupt, acknowledgeCorrupt } = require('./utils/atomic-json');
const { isSafeId, assertSafeId, resolveInside } = require('./utils/safe-id');

// ─── Antigravity-style local workspaces ──────────────────────────────────────
// A "project" is a local folder the user points us at. On creation we walk the tree and
// index its code/text files into a per-project vector store (BGE embeddings), giving the
// MoA pipeline and Simple mode real codebase context. Each project holds many chats; each
// chat keeps its own conversation history + cached plan, while sharing the project index.
//
// The index follows the folder: before each search the files that changed on disk are read
// again and the ones that went away are dropped. One run at a time per project.

const ROOT = require('./paths').state('projects');
const INDEX_FILE = path.join(ROOT, 'projects.json');

const CODE_EXT = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.php', '.swift', '.m', '.mm', '.scala', '.sh',
  '.bash', '.zsh', '.sql', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue',
  '.svelte', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.md', '.mdx',
  '.txt', '.rst', '.xml', '.gradle', '.tf', '.lua', '.r', '.dart', '.ex', '.exs', '.clj',
  '.astro', '.proto', '.graphql', '.prisma', '.mts', '.cts', '.pyi', '.kts', '.cxx', '.hh', '.gql',
  '.ps1', '.psm1', '.bat', '.cmd', '.vb', '.fs', '.csproj', '.sln', '.razor', '.cshtml',
]);
const BASENAME_ALLOW = new Set([
  'Dockerfile', 'Makefile', 'README', 'LICENSE', '.gitignore',
  'package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json', 'Cargo.toml', 'pyproject.toml',
  'go.mod', 'go.sum', 'Gemfile', 'requirements.txt', 'docker-compose.yml', 'docker-compose.yaml',
]);

// What the explorer shows dimmed, plus folders of scratch files. A Python virtual environment
// is recognised by its pyvenv.cfg, whatever it is called: a plain `env/` folder is code.
const IGNORE_DIRS = new Set([...IGNORED, ...EXCLUDED, 'tmp', 'logs']);
// The dot folders that hold project code; the others are tool state.
const DOT_DIRS = new Set(['.github', '.gitlab', '.circleci', '.husky', '.storybook', '.devcontainer']);

// Files that hold keys and passwords. What is indexed is sent to model providers with a
// question, so these are never read. A template (.env.example) is fine.
const SECRET_FILE = /^\.env(\.|$)|\.env$|^(credentials|secrets?|service[-_]?account[\w-]*)\.(json|ya?ml|toml|ini|txt)$/i;
const TEMPLATE_FILE = /\.(example|sample|template|dist)$/i;
const isSecretFile = (name) => SECRET_FILE.test(name) && !TEMPLATE_FILE.test(name);

// When a folder has more files than fit, code is read first, then docs and settings, then data.
const DOC_EXT = new Set(['.md', '.mdx', '.rst', '.yaml', '.yml', '.toml', '.css', '.scss', '.sass', '.less']);
const DATA_EXT = new Set(['.json', '.jsonc', '.txt', '.xml', '.ini']);
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'Gemfile', 'pubspec.yaml', 'README.md', 'README']);

const MAX_FILE_BYTES = 220 * 1024;   // skip large/generated files
const MAX_FILES = 800;               // cap files indexed per project
const MAX_SCAN = 60000;              // cap entries looked at per project
const MAX_CHUNKS = 5000;             // cap chunks embedded per project
const MAX_MEMORIES = 500;            // room for remembered answers next to the code
const RECHECK_MS = 250;              // searches of one request share one look at the folder
const CHUNK_SIZE = 1400;
const CHUNK_OVERLAP = 200;
const MAX_CHATS_PER_PROJECT = 100;
const MAX_CHAT_HISTORY = 100;

const isCode = (doc) => !!doc.metadata && doc.metadata.source === 'codebase';

class ProjectManager {
  constructor() {
    this.projects = new Map(); // id -> meta
    this.stores = new Map();   // id -> VectorStore
    this.runs = new Map();     // id -> the index run in progress
    this.checked = new Map();  // id -> when the folder was last compared with the index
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
        this.projects.set(p.id, p);
        // Swarm was closed while reading this folder: read it again.
        if (p.index && ['indexing', 'pending'].includes(p.index.status)) {
          delete p.files;
          setImmediate(() => this._index(p.id));
        }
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
      const store = new VectorStore(this._vectorsFile(id), { maxDocs: MAX_CHUNKS + MAX_MEMORIES });
      // An index made by an older version can hold the text of .env files.
      if (store.removeWhere((d) => isCode(d) && isSecretFile(String(d.metadata.file).split(/[\\/]/).pop()))) store.save();
      this.stores.set(id, store);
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

  /**
   * Open a folder as a project. A folder that is already open (by any spelling of its path) gives
   * the project it has, with `existing: true`, so its conversations are still there.
   * `owner` is the signed-in user's id, or null for the local user (bug V-26); `canReuse` says
   * which existing projects this caller may see.
   */
  create({ name, folderPath, owner, canReuse = (p) => (p.owner || null) === (owner || null) }) {
    const abs = resolveFolder(folderPath);
    const now = Date.now();
    const real = realFolder(abs);
    const open = Array.from(this.projects.values()).find((p) => canReuse(p) && (p.folderPath === abs || (real && realFolder(p.folderPath) === real)));
    if (open) {
      open.updatedAt = now;
      this._saveIndex();
      this._index(open.id);
      return { ...this._public(open), existing: true };
    }

    const id = crypto.randomUUID();
    const meta = {
      id,
      ...(owner ? { owner } : {}),
      name: (name && name.trim()) || path.basename(abs) || abs,
      folderPath: abs,
      createdAt: now,
      updatedAt: now,
      index: { status: 'pending', files: 0, chunks: 0, skipped: 0, startedAt: null, finishedAt: null },
    };
    fs.mkdirSync(this._chatsDir(id), { recursive: true });
    this.projects.set(id, meta);
    this._saveIndex();
    this._index(id);
    return this._public(meta);
  }

  /** Read the whole folder again. Returns at once; `index.status` says when it is done. */
  reindex(id) {
    const meta = this.get(id);
    if (!meta) return null;
    this._index(id, { full: true });
    return this._public(meta);
  }

  /** Remove a project and its state folder. False when there is no such project. */
  remove(id) {
    if (!isSafeId(id) || !this.projects.has(id)) return false;
    this.projects.delete(id);
    this.stores.delete(id);
    this.checked.delete(id);
    try { fs.rmSync(this._projectDir(id), { recursive: true, force: true }); } catch (e) {}
    this._saveIndex();
    return true;
  }

  /**
   * The files worth indexing, best first, from the whole tree (breadth first, so one large
   * folder cannot hide the others). Throws when the folder itself cannot be read.
   * @param {string} root
   */
  async _scan(root) {
    /** @type {{ full: string, rel: string, size: number, mtimeMs: number, rank: number, depth: number }[]} */
    const files = [];
    let skipped = 0;
    let seen = 0;
    const queue = [{ dir: root, depth: 0 }];
    for (let q = 0; q < queue.length && seen < MAX_SCAN; q++) {
      const { dir, depth } = queue[q];
      let ents;
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) {
        if (depth === 0) throw new Error(folderError(e, root));
        skipped++;
        continue;
      }
      if (depth > 0 && ents.some((e) => e.name === 'pyvenv.cfg')) continue;
      seen += ents.length;
      await Promise.all(ents.map(async (ent) => {
        const full = path.join(dir, ent.name);
        const type = entryType(full, ent);
        if (type === 'directory') {
          if (!IGNORE_DIRS.has(ent.name) && (!ent.name.startsWith('.') || DOT_DIRS.has(ent.name))) queue.push({ dir: full, depth: depth + 1 });
          return;
        }
        if (type !== 'file' || EXCLUDED.has(ent.name)) return;
        const ext = path.extname(ent.name).toLowerCase();
        const template = /^\.env\./i.test(ent.name) && TEMPLATE_FILE.test(ent.name);
        const allowed = CODE_EXT.has(ext) || BASENAME_ALLOW.has(ent.name) || ent.name.startsWith('Dockerfile') || template;
        if (!allowed || isSecretFile(ent.name)) { skipped++; return; }
        let st;
        try { st = await fs.promises.stat(full); } catch (e) { return; }
        if (st.size > MAX_FILE_BYTES || st.size === 0) { skipped++; return; }
        const rank = MANIFESTS.has(ent.name) && depth < 2 ? 0 : DATA_EXT.has(ext) ? 3 : DOC_EXT.has(ext) ? 2 : 1;
        files.push({ full, rel: toRel(root, full), size: st.size, mtimeMs: st.mtimeMs, rank, depth });
      }));
    }
    files.sort((a, b) => a.rank - b.rank || a.depth - b.depth || (a.rel < b.rel ? -1 : 1));
    return { files, skipped };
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

  /**
   * Bring the index up to date with the folder. A second call while one runs gets the same run,
   * except that a full read asked for during a partial one follows it. Never rejects: a failure
   * is in `index.status` and `index.error`.
   */
  _index(id, { full = false } = {}) {
    const running = this.runs.get(id);
    if (running && (running.full || !full)) return running.done;
    const run = { full, done: Promise.resolve() };
    run.done = (running ? running.done : Promise.resolve())
      .then(() => this._indexFolder(id, full))
      .catch((e) => {
        const meta = this.get(id);
        logger.warn('Projects: could not index the folder', { id, error: e.message });
        if (meta) { meta.index = { ...meta.index, status: 'error', error: e.message }; this._saveIndex(); }
      })
      .then(() => {
        this.checked.set(id, Date.now());
        if (this.runs.get(id) === run) this.runs.delete(id);
      });
    this.runs.set(id, run);
    const meta = this.get(id);
    if (meta && (full || !meta.files)) { meta.index = { ...meta.index, status: 'indexing', startedAt: Date.now() }; this._saveIndex(); }
    return run.done;
  }

  async _indexFolder(id, full) {
    const meta = this.get(id);
    if (!meta) return;
    // Nothing is dropped before the folder has been read: a folder that is unplugged or was
    // moved keeps the index it had.
    const { files: found, skipped } = await this._scan(meta.folderPath);
    await embedder.init();
    // An index made while the embedding model could not load is noise to the real model.
    if (!meta.files || (embedder.mode === 'bge' && meta.index.model !== 'bge')) full = true;
    const before = full ? {} : meta.files;
    const chosen = found.slice(0, MAX_FILES);
    const gone = () => this.get(id) !== meta;   // removed while we were reading
    if (gone()) return;

    const store = this._store(id);
    /** @type {Record<string, { sig: string, n: number }>} */
    const files = {};
    const index = { ...meta.index, files: 0, chunks: 0, skipped, total: found.length };
    let changed = full;
    /** @type {{ rel: string, pieces: { text: string, metadata: object }[] }[]} */
    let batch = [];
    let queued = 0;
    const flush = async () => {
      const names = new Set(batch.map((b) => b.rel));
      const old = new Set(store.documents.filter((d) => isCode(d) && names.has(d.metadata.file)));
      const pieces = batch.flatMap((b) => b.pieces);
      batch = [];
      queued = 0;
      await store.addMany(pieces, { save: false });
      store.removeWhere((d) => old.has(d));   // after the add, so a search never finds a gap
      if (meta.index.status === 'indexing') { meta.index = { ...index, status: 'indexing' }; this._saveIndex(); }
    };

    for (const f of chosen) {
      if (index.chunks >= MAX_CHUNKS) break;
      const sig = `${f.size}:${Math.round(f.mtimeMs)}`;
      let entry = before[f.rel];
      if (!entry || entry.sig !== sig) {
        let buf;
        try { buf = await fs.promises.readFile(f.full); } catch (e) { continue; }
        const decoded = decodeText(buf);
        const pieces = decoded && decoded.text.trim() ? this._chunk(decoded.text, f.rel).slice(0, MAX_CHUNKS - index.chunks) : [];
        entry = { sig, n: pieces.length };
        batch.push({ rel: f.rel, pieces });
        queued += pieces.length;
        changed = true;
      }
      files[f.rel] = entry;
      index.chunks += entry.n;
      if (entry.n) index.files++; else index.skipped++;
      if (queued >= 64) { await flush(); if (gone()) return; }
    }
    if (batch.length) await flush();
    if (gone()) return;
    if (store.removeWhere((d) => isCode(d) && !files[d.metadata.file])) changed = true;
    if (!changed && meta.index.status === 'ready') return;

    store.save();
    meta.files = files;
    delete meta.fileHashes;
    const { error, ...rest } = index;
    meta.index = {
      ...rest, status: 'ready', finishedAt: Date.now(),
      model: full || meta.index.model === embedder.mode ? embedder.mode : 'mixed',
    };
    this._saveIndex();
    logger.info('Projects: indexed', { id, files: index.files, of: index.total, chunks: index.chunks, skipped: index.skipped, full });
  }

  /** Look at the folder again before a search, waiting only a moment for a long read. */
  async refresh(id, waitMs = 1500) {
    const busy = this.runs.get(id);
    if (!busy && Date.now() - (this.checked.get(id) || 0) < RECHECK_MS) return;
    let timer;
    await Promise.race([this._index(id), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
  }

  /**
   * What a model is told about the open folder: its name, place and main files. Without it a
   * question like "what is this project?" depends on which snippets the search happens to find.
   */
  outline(id) {
    const meta = this.get(id);
    if (!meta) return '';
    let names = Object.keys(meta.files || {});
    if (!names.length) {
      try {
        names = fs.readdirSync(meta.folderPath, { withFileTypes: true })
          .filter((e) => !IGNORE_DIRS.has(e.name) && !isSecretFile(e.name)).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      } catch (e) { /* the index status says why */ }
    }
    let list = '';
    let shown = 0;
    for (const n of names) {
      if (list.length + n.length > 1600) break;
      list += `${shown ? ', ' : ''}${n}`;
      shown++;
    }
    const more = (meta.index.total || names.length) - shown;
    return `${meta.name} (${meta.folderPath})${shown ? `\n- Project Files: ${list}${more > 0 ? `, and ${more} more` : ''}` : ''}`;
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
        const rel = toRel(meta.folderPath, full);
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
      await this.refresh(id);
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

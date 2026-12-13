const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { isSafeId, resolveInside } = require('./utils/safe-id');

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY = 100;
const SESSIONS_DIR = require('./paths').state('sessions');

class SessionManager {
  constructor() {
    this.sessions = new Map();
    this._saveState = new Map(); // id -> { saving, dirty } — coalesces async writes
    this._ensureDir();
    this._loadFromDisk();
    this._startCleanup();
  }

  _ensureDir() {
    if (!fs.existsSync(SESSIONS_DIR)) {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    }
  }

  // The id becomes a file name: only a plain id is allowed, and the path must stay in SESSIONS_DIR (bug V-07).
  _sessionPath(id) {
    if (!isSafeId(id)) throw Object.assign(new Error('Invalid session id'), { status: 400, code: 'BAD_ID' });
    return resolveInside(SESSIONS_DIR, `${id}.json`);
  }

  // `owner` is the signed-in user's id, or null for the local user. A new session records it
  // (bug V-26); who may open an existing one is decided by the caller (server.js).
  getOrCreate(id, mode, model, owner) {
    if (id && this.sessions.has(id)) {
      const session = this.sessions.get(id);
      if (Date.now() - session.updatedAt > SESSION_TTL_MS) {
        this.delete(id);
        return this._create(mode, model, owner);
      }
      session.updatedAt = Date.now();
      return session;
    }
    return this._create(mode, model, owner);
  }

  _create(mode, model, owner) {
    const id = crypto.randomUUID();
    const session = {
      id,
      ...(owner ? { owner } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mode: mode || 'plan',
      model: model || 'meta/llama-3.1-70b-instruct',
      history: [],
      thinkingTokenCounts: [],
      lastCachedPlan: null,
    };
    this.sessions.set(id, session);
    this._saveToDisk(id, session);
    logger.info('Session created', { sessionId: id, mode: session.mode, model: session.model });
    return session;
  }

  get(id) {
    if (!id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.updatedAt > SESSION_TTL_MS) {
      this.delete(id);
      return null;
    }
    return session;
  }

  appendMessage(id, role, content, meta = {}) {
    const session = this.get(id);
    if (!session) return null;
    const entry = { role, content, ...meta, timestamp: Date.now() };
    session.history.push(entry);
    if (session.history.length > MAX_HISTORY) {
      session.history = session.history.slice(-MAX_HISTORY);
    }
    session.updatedAt = Date.now();
    this._saveToDisk(id, session);
    return entry;
  }

  setCachedPlan(id, planText) {
    const session = this.get(id);
    if (!session) return;
    session.lastCachedPlan = { timestamp: new Date().toISOString(), planText };
    session.updatedAt = Date.now();
    this._saveToDisk(id, session);
  }

  getModeHistory(id, mode) {
    const session = this.get(id);
    if (!session) return [];
    return session.history.filter(h => h.mode === mode || !h.mode);
  }

  delete(id) {
    if (!isSafeId(id)) return false;
    this.sessions.delete(id);
    const st = this._saveState.get(id);
    // If a write is in flight, let its completion callback clean up the file
    // (it re-checks sessions.has(id)); otherwise remove it now.
    if (!st || !st.saving) {
      this._saveState.delete(id);
      fs.unlink(this._sessionPath(id), () => {});
    }
    logger.info('Session deleted', { sessionId: id });
    return true;
  }

  clear(id) {
    const session = this.get(id);
    if (session) {
      session.history = [];
      session.lastCachedPlan = null;
      session.updatedAt = Date.now();
      this._saveToDisk(id, session);
    }
  }

  // Coalesced async persistence: the in-memory Map is the source of truth at
  // runtime, so disk writes stay off the request hot path. Rapid appends collapse
  // into one in-flight write + at most one queued re-flush with the latest state.
  _saveToDisk(id) {
    let st = this._saveState.get(id);
    if (!st) { st = { saving: false, dirty: false }; this._saveState.set(id, st); }
    st.dirty = true;
    if (st.saving) return;
    this._flushSession(id);
  }

  _flushSession(id) {
    const st = this._saveState.get(id);
    if (!st) return;
    const session = this.sessions.get(id);
    if (!session) {
      // Deleted before this write ran — drop the state and remove any stale file.
      this._saveState.delete(id);
      fs.unlink(this._sessionPath(id), () => {});
      return;
    }
    st.saving = true;
    st.dirty = false;
    const data = {
      id: session.id,
      ...(session.owner ? { owner: session.owner } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      mode: session.mode,
      model: session.model,
      history: (session.history || []).slice(-MAX_HISTORY),
      lastCachedPlan: session.lastCachedPlan,
      thinkingTokenCounts: session.thinkingTokenCounts || [],
    };
    // Temp file then rename, so a quit mid-write leaves the old file, not half of a new one.
    const file = this._sessionPath(id);
    const tmp = `${file}.${process.pid}.tmp`;
    const finish = (err) => {
      st.saving = false;
      if (err) { logger.error('Failed to save session', { sessionId: id, error: err.message }); return; }
      // More edits (or a delete) landed while we were writing → reconcile.
      if (st.dirty || !this.sessions.has(id)) this._flushSession(id);
    };
    fs.writeFile(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 }, (err) => {
      if (err) return finish(err);
      fs.rename(tmp, file, (renameErr) => {
        if (renameErr) fs.unlink(tmp, () => {});
        finish(renameErr);
      });
    });
  }

  /**
   * Resolve when no session write is in flight or queued, or after `timeoutMs`. The shutdown
   * path calls this so a quit right after a message does not lose it (bug V-10).
   * @param {number} [timeoutMs]
   * @returns {Promise<boolean>} true when everything reached the disk
   */
  async flush(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const [id, st] of this._saveState) if (st.dirty && !st.saving) this._flushSession(id);
      let busy = false;
      for (const st of this._saveState.values()) if (st.saving || st.dirty) busy = true;
      if (!busy) return true;
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  _loadFromDisk() {
    try {
      if (!fs.existsSync(SESSIONS_DIR)) return;
      const files = fs.readdirSync(SESSIONS_DIR);
      let loaded = 0;
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const data = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8'));
          if (Date.now() - data.updatedAt > SESSION_TTL_MS) {
            fs.unlinkSync(path.join(SESSIONS_DIR, file));
            continue;
          }
          if (!isSafeId(data.id)) continue;
          this.sessions.set(data.id, data);
          loaded++;
        } catch (e) {}
      }
      if (loaded > 0) logger.info(`Loaded ${loaded} sessions from disk`);
    } catch (e) {
      logger.error('Failed to load sessions', { error: e.message });
    }
  }

  _startCleanup() {
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [id, session] of this.sessions) {
        if (now - session.updatedAt > SESSION_TTL_MS) {
          this.delete(id);
        }
      }
    }, 300000);
    if (timer.unref) timer.unref();
  }

  getStats() {
    let totalMessages = 0;
    let totalThinkingTokens = 0;
    this.sessions.forEach(s => {
      totalMessages += s.history.length;
      if (s.thinkingTokenCounts) {
        totalThinkingTokens += s.thinkingTokenCounts.reduce((a, b) => a + b, 0);
      }
    });
    return {
      activeSessions: this.sessions.size,
      totalMessages,
      totalThinkingTokens,
      oldestSession: this.sessions.size > 0
        ? Math.min(...Array.from(this.sessions.values()).map(s => s.createdAt))
        : null,
    };
  }
}

module.exports = new SessionManager();

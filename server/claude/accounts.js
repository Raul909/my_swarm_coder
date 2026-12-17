'use strict';

// ─── Claude Code accounts ────────────────────────────────────────────────────
// Claude Code keeps each login in its own config directory (CLAUDE_CONFIG_DIR): ~/.claude
// is the default, any other directory is another account. Its session transcripts live
// inside that directory too (<dir>/projects/<project>/<session-id>.jsonl), which is why
// switching accounts normally loses the conversation: the other account has never seen
// the transcript, so `--resume` has nothing to resume.
//
// Switching here carries the conversation over: the transcript (and its companion
// folder) is copied into the new account's projects directory under the same relative
// path, then the session resumes on the new login with its full context. The copy always
// flows from the account that ran the latest turn, so the newest history wins.
//
// Logging in is Claude Code's own browser flow, run in an IDE terminal tab
// (`claude auth login` with CLAUDE_CONFIG_DIR set) — no credentials pass through here.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const paths = require('../paths');
const logger = require('../logger');
const cli = require('./cli');
const { launch } = require('../utils/launch');

const STORE = () => paths.state('claude', 'accounts.json');
const STATUS_TTL_MS = 60000;
const HOME = os.homedir();
const DEFAULT_DIR = path.join(HOME, '.claude');

function readStore() {
  try { return JSON.parse(fs.readFileSync(STORE(), 'utf8')); } catch (e) { return { accounts: [], defaultDir: null }; }
}

function writeStore(store) {
  paths.ensureDir(path.dirname(STORE()), 0o700);
  fs.writeFileSync(`${STORE()}.tmp`, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(`${STORE()}.tmp`, STORE());
}

const sameDir = (a, b) => path.resolve(a || DEFAULT_DIR) === path.resolve(b || DEFAULT_DIR);

class ClaudeAccounts {
  constructor() {
    this._status = new Map();   // dir → { at, value, pending }
  }

  /** Directories added from the IDE (the registry merges these with ~/.claude* detection). */
  storedDirs() {
    return readStore().accounts.map((a) => a.dir).filter((d) => fs.existsSync(d));
  }

  _registry() { return require('../providers/provider-registry'); }

  /** Every known account: detected and added, with labels and cached login status. */
  list() {
    const store = readStore();
    const labels = new Map(store.accounts.map((a) => [path.resolve(a.dir), a.label]));
    const dirs = (this._registry().accounts.claude || []).map((a) => path.resolve(a.key));
    for (const d of this.storedDirs()) if (!dirs.includes(path.resolve(d))) dirs.push(path.resolve(d));
    const def = this.defaultDir();
    return dirs.map((dir) => {
      const st = this._status.get(dir);
      return {
        dir,
        id: dir,
        label: labels.get(dir) || (sameDir(dir, DEFAULT_DIR) ? 'Default' : path.basename(dir).replace(/^\.claude-?/, '') || path.basename(dir)),
        isDefault: sameDir(dir, def),
        isHome: sameDir(dir, DEFAULT_DIR),
        status: st && st.value ? st.value : null,
        limits: require('../usage/ledger').claudeLimits[dir] || null,
      };
    });
  }

  /** `claude auth status --json` for one config dir (cached; never blocks for long). */
  status(dir, { fresh = false } = {}) {
    dir = path.resolve(dir);
    const hit = this._status.get(dir);
    if (hit && hit.value && !fresh && Date.now() - hit.at < STATUS_TTL_MS) return Promise.resolve(hit.value);
    if (hit && hit.pending) return hit.pending;
    const bin = cli.claudeBin();
    if (!bin) return Promise.resolve({ loggedIn: false, error: 'Claude Code is not installed' });
    const pending = new Promise((resolve) => {
      let cmd;
      try { cmd = launch(bin, ['auth', 'status', '--json']); } catch (e) { resolve({ loggedIn: false, error: e.message }); return; }
      execFile(cmd.file, cmd.args, { env: cli.cleanEnv(dir), timeout: 20000, maxBuffer: 1 << 20 }, (err, stdout) => {
        let value;
        try {
          const j = JSON.parse(stdout);
          value = {
            loggedIn: !!j.loggedIn, email: j.email || null, orgName: j.orgName || null,
            plan: j.subscriptionType || null, authMethod: j.authMethod || null,
            projectsDirectory: j.projectsDirectory || path.join(dir, 'projects'),
          };
        } catch (e) {
          value = { loggedIn: false, error: (err && err.message) || 'unreadable status' };
        }
        this._status.set(dir, { at: Date.now(), value });
        resolve(value);
      });
    });
    this._status.set(dir, { ...(hit || {}), pending });
    return pending;
  }

  async listWithStatus({ fresh = false } = {}) {
    const rows = this.list();
    await Promise.all(rows.map((r) => this.status(r.dir, { fresh })));
    return this.list();
  }

  /** A new, empty config dir for another login. The user signs in via `claude auth login`. */
  add({ label }) {
    const clean = String(label || '').trim().slice(0, 40);
    if (!clean) throw Object.assign(new Error('Give the account a name, e.g. "work" or "personal".'), { status: 400 });
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'account';
    let dir = path.join(HOME, `.claude-${slug}`);
    for (let n = 2; fs.existsSync(dir) && this.storedDirs().some((d) => sameDir(d, dir)); n++) dir = path.join(HOME, `.claude-${slug}-${n}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const store = readStore();
    if (!store.accounts.some((a) => sameDir(a.dir, dir))) store.accounts.push({ dir, label: clean, addedAt: Date.now() });
    writeStore(store);
    this._registry().load();
    return { dir, label: clean };
  }

  rename(dir, label) {
    const store = readStore();
    const hit = store.accounts.find((a) => sameDir(a.dir, dir));
    if (hit) hit.label = String(label).slice(0, 40);
    else store.accounts.push({ dir: path.resolve(dir), label: String(label).slice(0, 40), addedAt: Date.now() });
    writeStore(store);
  }

  /** Forget an account (its directory and login are left on disk). */
  remove(dir) {
    const store = readStore();
    store.accounts = store.accounts.filter((a) => !sameDir(a.dir, dir));
    if (store.defaultDir && sameDir(store.defaultDir, dir)) store.defaultDir = null;
    writeStore(store);
    this._status.delete(path.resolve(dir));
    this._registry().load();
  }

  setDefault(dir) {
    const store = readStore();
    store.defaultDir = path.resolve(dir);
    writeStore(store);
  }

  defaultDir() {
    const store = readStore();
    if (store.defaultDir && fs.existsSync(store.defaultDir)) return path.resolve(store.defaultDir);
    return DEFAULT_DIR;
  }

  knows(dir) {
    return this.list().some((a) => sameDir(a.dir, dir));
  }

  /** Logged-in accounts other than `dir`, freshest status first — for "continue on another account". */
  async alternatives(dir) {
    const rows = await this.listWithStatus();
    return rows.filter((r) => !sameDir(r.dir, dir) && r.status && r.status.loggedIn);
  }

  projectsDir(dir) {
    const st = this._status.get(path.resolve(dir));
    return (st && st.value && st.value.projectsDirectory) || path.join(dir, 'projects');
  }

  /** <dir>/projects/<project>/<sessionId>.jsonl, wherever Claude Code put it. */
  findTranscript(dir, sessionId) {
    if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return null;
    const root = this.projectsDir(dir);
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return null; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const f = path.join(root, e.name, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return { file: f, project: e.name };
    }
    return null;
  }

  /**
   * Make a session resumable on `toDir` by copying its transcript from `fromDir`.
   * Returns { copied, reason }.
   */
  migrate(sessionId, fromDir, toDir) {
    if (sameDir(fromDir, toDir)) return { copied: false, reason: 'same account' };
    const src = this.findTranscript(fromDir, sessionId);
    if (!src) return { copied: false, reason: 'no transcript on the previous account' };
    const destDir = path.join(this.projectsDir(toDir), src.project);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(src.file, path.join(destDir, `${sessionId}.jsonl`));
    const companion = path.join(path.dirname(src.file), sessionId);
    if (fs.existsSync(companion)) fs.cpSync(companion, path.join(destDir, sessionId), { recursive: true, force: true });
    // The project's auto-memory travels too, so what Claude learned about this codebase
    // on one login is there on the other. Newer files win; nothing is deleted.
    const memory = path.join(path.dirname(src.file), 'memory');
    if (fs.existsSync(memory)) {
      fs.cpSync(memory, path.join(destDir, 'memory'), {
        recursive: true,
        filter: (from, to) => {
          try { return !fs.existsSync(to) || fs.statSync(from).isDirectory() || fs.statSync(from).mtimeMs > fs.statSync(to).mtimeMs; } catch (e) { return true; }
        },
      });
    }
    logger.info('Claude session carried to another account', { session: sessionId, project: src.project });
    return { copied: true };
  }

  /**
   * Claude Code sessions for a folder across every account — including ones started
   * interactively in a terminal — newest first, with the opening request as a title.
   */
  history({ cwd, limit = 40 } = {}) {
    const want = cwd ? path.resolve(cwd) : null;
    const slug = want ? want.replace(/[^a-zA-Z0-9]/g, '-') : null;
    const out = [];
    for (const acct of this.list()) {
      const root = this.projectsDir(acct.dir);
      let projects;
      try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch (e) { continue; }
      if (slug) projects = projects.filter((p) => p === slug);
      for (const p of projects) {
        let files;
        try { files = fs.readdirSync(path.join(root, p)).filter((f) => f.endsWith('.jsonl')); } catch (e) { continue; }
        for (const f of files) {
          const full = path.join(root, p, f);
          let st;
          try { st = fs.statSync(full); } catch (e) { continue; }
          out.push({ sessionId: f.slice(0, -6), accountDir: acct.dir, accountLabel: acct.label, project: p, file: full, mtime: st.mtimeMs, size: st.size });
        }
      }
    }
    out.sort((a, b) => b.mtime - a.mtime);
    // The same session can exist on two accounts after a switch; keep the newest copy.
    const seen = new Set();
    const rows = out.filter((r) => (seen.has(r.sessionId) ? false : seen.add(r.sessionId))).slice(0, limit);
    for (const r of rows) {
      r.title = this._title(r.file);
      delete r.file;
    }
    return rows;
  }

  _title(file) {
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        let j;
        try { j = JSON.parse(line); } catch (e) { continue; }
        if (j.type === 'summary' && j.summary) return String(j.summary).slice(0, 120);
        if (j.type === 'user' && j.message) {
          const c = j.message.content;
          const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((b) => b.type === 'text') || {}).text : '';
          if (text && !text.startsWith('<')) return text.replace(/\s+/g, ' ').slice(0, 120);
        }
      }
    } catch (e) { /* unreadable transcript */ }
    return '(untitled session)';
  }
}

module.exports = new ClaudeAccounts();
module.exports.DEFAULT_DIR = DEFAULT_DIR;
module.exports.sameDir = sameDir;

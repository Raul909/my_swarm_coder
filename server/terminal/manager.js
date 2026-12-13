'use strict';

// ─── Integrated terminal ─────────────────────────────────────────────────────
// A real pseudo-terminal per tab (node-pty), streamed over a WebSocket to xterm.js in
// the browser or the native terminal widget in the desktop app. The old "Agent CLI
// Terminal" was a text box that pattern-matched `swarm plan …` into chat requests — it
// could not run a single real command — and was removed in the August UI rewrite,
// leaving no terminal at all.
//
// Wire protocol (one-character prefix, so output never needs JSON escaping):
//   server → client   o<output>      x{"exit":code}     r<replay of recent output>
//   client → server   i<keystrokes>  s<cols>,<rows>     p (ping)
//
// Terminals outlive the page: reloading reattaches and replays recent output. A terminal
// with no viewer for IDLE_REAP_MS is killed unless a program is still running in it (a
// build, a dev server), and every terminal dies with the server.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const logger = require('../logger');
const { userEnv, claudeBin } = require('../claude/cli');

const MAX_TERMINALS = 12;
const REPLAY_BYTES = 256 * 1024;
const FRAME_MS = 8;
const HIGH_WATER = 1024 * 1024;
const IDLE_REAP_MS = 15 * 60 * 1000;
const MAX_COLS = 500;
const MAX_ROWS = 200;

let pty = null;
let loadError = null;

// node-pty 1.1.0 ships its macOS spawn-helper without the execute bit, and npm 11 does
// not run install scripts by default — together that is "posix_spawnp failed" on every
// spawn. Fix the mode in place rather than depend on how the package was installed (or
// how a packager copied it).
function repairSpawnHelper() {
  if (process.platform === 'win32') return;
  try {
    const root = path.dirname(require.resolve('node-pty/package.json'));
    const candidates = [
      path.join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
      path.join(root, 'build', 'Release', 'spawn-helper'),
    ];
    for (const f of candidates) {
      try {
        const st = fs.statSync(f);
        if ((st.mode & 0o111) === 0) { fs.chmodSync(f, 0o755); logger.info('Repaired node-pty spawn-helper permissions', { file: f }); }
      } catch (e) { /* not this layout */ }
    }
  } catch (e) { /* node-pty missing — reported by load() */ }
}

function load() {
  if (pty || loadError) return pty;
  try {
    repairSpawnHelper();
    pty = require('node-pty');
  } catch (e) {
    loadError = e;
    logger.warn('Terminal unavailable — node-pty failed to load', { error: e.message });
  }
  return pty;
}

function defaultShell() {
  if (process.platform === 'win32') return { file: process.env.COMSPEC || 'powershell.exe', args: [] };
  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash');
  return { file: shell, args: ['-l'] };
}

/** Terminal size inside the allowed range, whatever the client sent. */
function clampSize(cols, rows) {
  return {
    cols: Math.min(MAX_COLS, Math.max(20, Number(cols) | 0)),
    rows: Math.min(MAX_ROWS, Math.max(5, Number(rows) | 0)),
  };
}

/**
 * True when the shell with this pid has a child process, i.e. something is running in the
 * terminal. When that cannot be told (no pgrep, Windows) the answer is true: leaving an idle
 * shell open costs nothing, killing a running build loses work (V-13).
 */
function hasChildProcess(pid) {
  if (!pid || process.platform === 'win32') return true;
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch (e) {
    return e.status !== 1;   // pgrep exits 1 when nothing matches
  }
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

class TerminalManager {
  constructor() {
    this.terms = new Map();
  }

  available() {
    return { ok: !!load(), error: loadError ? loadError.message : null, shell: defaultShell().file, claude: !!claudeBin() };
  }

  list(owner) {
    return [...this.terms.values()]
      .filter((t) => owner === undefined || t.owner === owner)
      .map((t) => this._public(t));
  }

  _public(t) {
    return {
      id: t.id, title: t.title, profile: t.profile, cwd: t.cwd, pid: t.proc ? t.proc.pid : null,
      createdAt: t.createdAt, exited: t.exited, exitCode: t.exitCode, viewers: t.clients.size,
      cols: t.cols, rows: t.rows,
    };
  }

  /**
   * profile: 'shell' | 'claude'. For 'claude', `resume` continues a Claude Code session
   * (the same id the Claude Code panel uses) interactively.
   */
  create({ cwd, profile = 'shell', cols = 100, rows = 30, owner = null, resume = null, title, accountDir = null } = {}) {
    // No folder given means the home folder. A folder that was given must exist.
    if (cwd && !(fs.existsSync(cwd) && fs.statSync(cwd).isDirectory())) {
      throw Object.assign(new Error('That folder does not exist.'), { status: 400 });
    }
    if (!load()) throw Object.assign(new Error(`Terminal backend unavailable: ${loadError ? loadError.message : 'node-pty missing'}`), { status: 503 });
    if (this.terms.size >= MAX_TERMINALS) throw Object.assign(new Error(`At most ${MAX_TERMINALS} terminals — close one first.`), { status: 429 });
    const dir = cwd ? path.resolve(cwd) : os.homedir();
    ({ cols, rows } = clampSize(cols, rows));

    // A Claude account is a config dir; the terminal runs with that account selected.
    // The user's own interactive shell keeps the user's own environment; only programs the
    // server starts by itself get the allowlist.
    const env = userEnv(profile === 'shell' ? undefined : accountDir || undefined);
    Object.assign(env, { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'SwarmIDE' });
    if (!env.LANG) env.LANG = 'en_US.UTF-8';

    let { file, args } = defaultShell();
    let label = path.basename(file);
    if (profile === 'claude' || profile === 'claude-login') {
      const bin = claudeBin();
      if (!bin) throw Object.assign(new Error('Claude Code is not installed — see https://claude.com/claude-code'), { status: 503 });
      const claudeArgs = profile === 'claude-login' ? ['auth', 'login']
        : resume && /^[0-9a-f-]{36}$/i.test(resume) ? ['--resume', resume] : [];
      if (process.platform === 'win32') {
        file = process.env.COMSPEC || 'cmd.exe';
        args = ['/k', bin, ...claudeArgs];
      } else {
        // Run Claude Code inside the login shell, and drop back to that shell when it
        // exits instead of closing the tab on the user.
        args = ['-l', '-c', `${[shq(bin), ...claudeArgs.map(shq)].join(' ')}; exec ${shq(file)} -l`];
      }
      label = profile === 'claude-login' ? 'claude login' : resume ? 'claude (resumed)' : 'claude';
    }

    const proc = pty.spawn(file, args, {
      name: 'xterm-256color', cols, rows, cwd: dir, env,
    });
    const t = {
      id: crypto.randomUUID(), proc, profile, cwd: dir, owner, title: title || label,
      createdAt: Date.now(), cols, rows, clients: new Set(), replay: [], replayBytes: 0,
      exited: false, exitCode: null, pending: '', timer: null, paused: false, lastViewerAt: Date.now(),
    };

    proc.onData((data) => this._output(t, data));
    proc.onExit(({ exitCode }) => {
      t.exited = true;
      t.exitCode = exitCode;
      this._flush(t);
      for (const ws of t.clients) this._send(ws, `x${JSON.stringify({ exit: exitCode })}`);
      // Keep the record briefly so a viewer can see why it ended, then drop it.
      setTimeout(() => this.terms.delete(t.id), 60000).unref();
    });
    this.terms.set(t.id, t);
    logger.info('Terminal opened', { id: t.id, profile, cwd: dir, pid: proc.pid });
    return this._public(t);
  }

  _output(t, data) {
    t.replay.push(data);
    t.replayBytes += data.length;
    while (t.replayBytes > REPLAY_BYTES && t.replay.length > 1) t.replayBytes -= t.replay.shift().length;
    if (!t.clients.size) return;
    t.pending += data;
    if (!t.timer) t.timer = setTimeout(() => this._flush(t), FRAME_MS);
  }

  _flush(t) {
    clearTimeout(t.timer);
    t.timer = null;
    if (!t.pending) return;
    const frame = `o${t.pending}`;
    t.pending = '';
    let congested = false;
    for (const ws of t.clients) {
      this._send(ws, frame);
      if (ws.bufferedAmount > HIGH_WATER) congested = true;
    }
    // Backpressure: a `cat` of a huge file must not buffer unboundedly in the server.
    if (congested && !t.paused && !t.exited) {
      t.paused = true;
      try { t.proc.pause(); } catch (e) { /* not pausable on this platform */ }
      const check = setInterval(() => {
        if ([...t.clients].every((ws) => ws.bufferedAmount < HIGH_WATER / 4) || !t.clients.size || t.exited) {
          clearInterval(check);
          t.paused = false;
          try { t.proc.resume(); } catch (e) { /* ignore */ }
        }
      }, 20);
    }
  }

  _send(ws, frame) {
    try { if (ws.readyState === 1) ws.send(frame); } catch (e) { /* viewer went away */ }
  }

  /** Attach a WebSocket viewer. */
  attach(id, ws, owner) {
    const t = this.terms.get(id);
    if (!t || (owner !== undefined && t.owner !== owner)) {
      ws.close(4404, 'terminal not found');
      return false;
    }
    t.clients.add(ws);
    t.lastViewerAt = Date.now();
    if (t.replay.length) this._send(ws, `r${t.replay.join('')}`);
    if (t.exited) this._send(ws, `x${JSON.stringify({ exit: t.exitCode })}`);
    ws.on('message', (raw) => {
      const msg = raw.toString();
      const kind = msg[0];
      if (kind === 'i' && !t.exited) t.proc.write(msg.slice(1));
      else if (kind === 's') {
        const [c, r] = msg.slice(1).split(',').map((n) => parseInt(n, 10));
        if (c > 0 && r > 0 && c < 1000 && r < 500 && !t.exited) {
          t.cols = c; t.rows = r;
          try { t.proc.resize(c, r); } catch (e) { /* exited between checks */ }
        }
      } else if (kind === 'p') this._send(ws, 'p');
    });
    ws.on('close', () => {
      t.clients.delete(ws);
      t.lastViewerAt = Date.now();
    });
    return true;
  }

  write(id, data) {
    const t = this.terms.get(id);
    if (!t || t.exited) return false;
    t.proc.write(data);
    return true;
  }

  kill(id, owner) {
    const t = this.terms.get(id);
    if (!t || (owner !== undefined && t.owner !== owner)) return false;
    try { t.proc.kill(); } catch (e) { /* already gone */ }
    for (const ws of t.clients) { try { ws.close(1000, 'closed'); } catch (e) { /* ignore */ } }
    this.terms.delete(id);
    return true;
  }

  killAll() {
    for (const id of [...this.terms.keys()]) this.kill(id);
  }

  startReaper() {
    if (this._reaper) return;
    this._reaper = setInterval(() => this.reapIdle(), 60000);
    this._reaper.unref();
  }

  /** Close terminals nobody has watched for IDLE_REAP_MS, unless a program is running in them. */
  reapIdle(now = Date.now()) {
    for (const t of [...this.terms.values()]) {
      if (t.clients.size || now - t.lastViewerAt <= IDLE_REAP_MS) continue;
      if (!t.exited && hasChildProcess(t.proc && t.proc.pid)) continue;
      logger.info('Closing unattended terminal', { id: t.id, idleMin: Math.round((now - t.lastViewerAt) / 60000) });
      this.kill(t.id);
    }
  }
}

module.exports = new TerminalManager();
module.exports.TerminalManager = TerminalManager;
module.exports.repairSpawnHelper = repairSpawnHelper;
module.exports.clampSize = clampSize;
module.exports.hasChildProcess = hasChildProcess;

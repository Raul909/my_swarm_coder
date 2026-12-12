'use strict';

// ─── Test harness: boot server.js safely ─────────────────────────────────────
// Every server a test starts gets
//   * a temp HOME and a temp SWARM_DATA_DIR (nothing of the real home folder is read or written),
//   * a scrubbed environment: only PATH, HOME, LANG, TMPDIR and the names the test passes in,
//   * 127.0.0.1 and a free port (never 0.0.0.0, never the default 3000).
// stop() ends the process (SIGTERM, then SIGKILL) and deletes the temp folder.
//
// Use withServer(fn) so the server is always stopped, even when the assertion throws.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');

/** Ask the OS for a free TCP port on 127.0.0.1. @returns {Promise<number>} */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = /** @type {net.AddressInfo} */ (s.address());
      s.close(() => resolve(addr.port));
    });
  });
}

/**
 * The only environment a child process of the harness sees.
 * @param {{ home: string, dataDir: string, extra?: Record<string, string> }} o
 * @returns {Record<string, string>}
 */
function scrubbedEnv({ home, dataDir, extra = {} }) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: home,
    LANG: process.env.LANG || 'en_US.UTF-8',
    TMPDIR: home,
    SWARM_DATA_DIR: dataDir,
    ...extra,
  };
}

/** Make a temp home and data dir. @returns {{ root: string, home: string, dataDir: string, cleanup: () => void }} */
function makeSandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-test-')));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(home);
  fs.mkdirSync(dataDir);
  return { root, home, dataDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/**
 * @typedef {{ status: number, headers: Headers, text: string, json: any }} Reply
 * @typedef {{
 *   base: string, port: number, root: string, home: string, dataDir: string,
 *   child: import('node:child_process').ChildProcess,
 *   output: () => string, alive: () => boolean,
 *   request: (method: string, urlPath: string, opts?: { body?: unknown, rawBody?: string, headers?: Record<string, string> }) => Promise<Reply>,
 *   raw: (method: string, rawPath: string, opts?: { body?: unknown, headers?: Record<string, string> }) => Promise<Reply>,
 *   stop: () => Promise<void>,
 * }} Server
 */

/**
 * Start server.js and wait until /api/ping answers.
 * @param {{ env?: Record<string, string>, timeoutMs?: number, seed?: (dirs: { home: string, dataDir: string, root: string }) => void }} [opts]
 * @returns {Promise<Server>}
 */
async function startServer(opts = {}) {
  const box = makeSandbox();
  if (opts.seed) opts.seed({ home: box.home, dataDir: box.dataDir, root: box.root });
  const port = await freePort();
  const env = scrubbedEnv({
    home: box.home,
    dataDir: box.dataDir,
    extra: { PORT: String(port), BIND_HOST: '127.0.0.1', ...(opts.env || {}) },
  });
  const child = spawn(process.execPath, [path.join(REPO, 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  let exited = false;
  child.once('exit', () => { exited = true; });

  const base = `http://127.0.0.1:${port}`;

  /** @type {Server['request']} */
  async function request(method, urlPath, o = {}) {
    const headers = { ...(o.headers || {}) };
    let body;
    if (o.rawBody !== undefined) {
      body = o.rawBody;
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    } else if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(base + urlPath, { method, headers, body, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, headers: res.headers, text, json };
  }

  /**
   * Send the path exactly as given. fetch() rewrites `%2e%2e` and `..` segments before sending,
   * which would hide path-traversal bugs, so those tests use this instead.
   * @type {Server['raw']}
   */
  function raw(method, rawPath, o = {}) {
    return new Promise((resolve, reject) => {
      const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
      const headers = { ...(o.headers || {}) };
      if (payload !== undefined) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(Buffer.byteLength(payload)); }
      const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers, timeout: 15000 }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { text += d; });
        res.on('end', () => {
          let json;
          try { json = JSON.parse(text); } catch { json = undefined; }
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
          resolve({ status: res.statusCode || 0, headers: h, text, json });
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timed out')));
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async function stop() {
    if (!exited) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => { child.kill('SIGKILL'); }, 8000);
        child.once('exit', () => { clearTimeout(t); resolve(undefined); });
        if (exited) { clearTimeout(t); resolve(undefined); }
      });
    }
    box.cleanup();
  }

  const deadline = Date.now() + (opts.timeoutMs || 30000);
  for (;;) {
    if (exited) { box.cleanup(); throw new Error('server.js exited during start:\n' + out.slice(-2000)); }
    try {
      const res = await fetch(base + '/api/ping', { signal: AbortSignal.timeout(1500) });
      if (res.ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) { await stop(); throw new Error('server.js did not answer /api/ping in time:\n' + out.slice(-2000)); }
    await new Promise((r) => setTimeout(r, 150));
  }

  return { base, port, root: box.root, home: box.home, dataDir: box.dataDir, child, output: () => out, alive: () => !exited, request, raw, stop };
}

/**
 * Run fn with a fresh server and always stop it afterwards.
 * @template T
 * @param {(srv: Server) => Promise<T>} fn
 * @param {Parameters<typeof startServer>[0]} [opts]
 * @returns {Promise<T>}
 */
async function withServer(fn, opts) {
  const srv = await startServer(opts);
  try { return await fn(srv); } finally { await srv.stop(); }
}

module.exports = { REPO, freePort, scrubbedEnv, makeSandbox, startServer, withServer };

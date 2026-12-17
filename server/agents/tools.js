'use strict';

// ─── Tools ───────────────────────────────────────────────────────────────────
// Other apps you use next to your agents, opened inside Swarm: a design tool such as
// Open Design, a database admin page, a docs site. A tool is a name and an address,
// and optionally the command that starts it, so Swarm can start and stop it for you.
// Commands are run directly (no shell), in the folder you choose, like a terminal tab.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const paths = require('../paths');
const logger = require('../logger');
const { readJson, writeJsonAtomic } = require('../utils/atomic-json');
const cli = require('../claude/cli');
const { launch } = require('../utils/launch');
const defs = require('./cli-agents');

const FILE = () => paths.state('tools.json');
const LOG_DIR = () => paths.state('tools');
const procs = new Map();   // id → ChildProcess

function read() {
  const list = readJson(FILE(), []);
  return Array.isArray(list) ? list : [];
}

// A file that did not parse is kept as tools.json.bad and is not written over (V-09).
function write(list) {
  paths.ensureDir(path.dirname(FILE()), 0o700);
  try { writeJsonAtomic(FILE(), list, { mode: 0o600 }); } catch (e) {
    throw e.code === 'EJSON_CORRUPT' ? Object.assign(e, { status: 409 }) : e;
  }
}

function isLocal(u) {
  try { return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(u).hostname); } catch (e) { return false; }
}

function validUrl(u) {
  try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:'; } catch (e) { return false; }
}

/** Does anything answer at the address? (Any HTTP response counts.) */
function probe(u, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(u); } catch (e) { return resolve(false); }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: 'GET', timeout: timeoutMs }, (res) => { res.resume(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** Your tools, then those from enabled extensions (address only: no start command). */
function all() {
  const own = read();
  return [...own, ...require('../extensions').tools().filter((t) => !own.some((o) => o.id === t.id))];
}

async function list() {
  return Promise.all(all().map(async (t) => {
    const p = procs.get(t.id);
    return {
      ...t,
      local: isLocal(t.url),
      startedHere: !!(p && p.exitCode === null && !p.signalCode),
      up: await probe(t.url),
    };
  }));
}

function add({ name, url, command = '', args = '', cwd = '' }) {
  const n = String(name || '').trim();
  const u = String(url || '').trim();
  if (!n || !validUrl(u)) throw Object.assign(new Error('Give the tool a name and an http(s) address, e.g. http://localhost:5173.'), { status: 400 });
  const cmd = String(command || '').trim();
  if (cmd && /[\s;&|`$<>]/.test(cmd)) {
    throw Object.assign(new Error('The start command is one program name or path. Put its arguments in "Arguments".'), { status: 400 });
  }
  const dir = String(cwd || '').trim();
  if (cmd && (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory())) {
    throw Object.assign(new Error('Choose the folder the start command runs in.'), { status: 400 });
  }
  const all = read();
  const base = n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'tool';
  let id = base;
  for (let i = 2; all.some((t) => t.id === id); i++) id = `${base}-${i}`;
  const entry = {
    id, name: n.slice(0, 60), url: u, command: cmd,
    args: Array.isArray(args) ? args.map(String) : String(args || '').split(/\s+/).filter(Boolean),
    cwd: dir ? path.resolve(dir) : '',
  };
  all.push(entry);
  write(all);
  return entry;
}

function remove(id) {
  stop(id);
  const all = read();
  const next = all.filter((t) => t.id !== id);
  if (next.length === all.length) return false;
  write(next);
  return true;
}

/** Start a tool's command and wait (up to ~20s) for its address to answer. */
async function start(id) {
  const t = all().find((x) => x.id === id);
  if (!t) throw Object.assign(new Error('Unknown tool.'), { status: 404 });
  if (await probe(t.url)) return { up: true, already: true };
  if (!t.command) throw Object.assign(new Error(`${t.name} is not running, and no start command is set. Start it yourself, then refresh.`), { status: 400 });
  const running = procs.get(id);
  if (running && running.exitCode === null) return { up: false, starting: true };
  const cmd = launch(defs.which(t.command) || t.command, t.args || []);
  paths.ensureDir(LOG_DIR(), 0o700);
  const log = fs.openSync(path.join(LOG_DIR(), `${id}.log`), 'a', 0o600);
  const proc = spawn(cmd.file, cmd.args, {
    cwd: t.cwd || undefined, env: cli.cleanEnv(), stdio: ['ignore', log, log],
    detached: process.platform !== 'win32', windowsHide: true,
  });
  procs.set(id, proc);
  proc.on('error', (e) => logger.warn('Tool failed to start', { id, error: e.message }));
  proc.on('close', () => { try { fs.closeSync(log); } catch (e) { /* closed */ } });
  for (let i = 0; i < 40; i++) {
    if (proc.exitCode !== null) break;
    if (await probe(t.url, 500)) return { up: true };
    await new Promise((r) => setTimeout(r, 500));
  }
  const exited = proc.exitCode !== null;
  return { up: false, exited, log: path.join(LOG_DIR(), `${id}.log`) };
}

function stop(id) {
  const p = procs.get(id);
  if (!p) return false;
  cli.stop(p);
  procs.delete(id);
  return true;
}

function stopAll() { for (const id of procs.keys()) stop(id); }

// Ready-made entries the UI can offer. No address is assumed: the user pastes the one
// the tool prints when it starts.
const SUGGESTIONS = [
  { name: 'Open Design', url: '', site: 'https://github.com/nexu-io/open-design',
    note: 'Local design tool that drives your agent CLIs. Start it, then paste the address it prints. If it wants port 3000, give it another one: Swarm uses 3000.' },
];

module.exports = { list, add, remove, start, stop, stopAll, probe, SUGGESTIONS };

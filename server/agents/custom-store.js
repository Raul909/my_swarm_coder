'use strict';

// ─── Custom agents ───────────────────────────────────────────────────────────
// Agents the user adds by command: a name, the program to run, and its arguments with
// {prompt}, {cwd} and {model} placeholders, e.g. `aider --yes --message {prompt}`.
// Agents from enabled extensions (server/extensions) are listed with them; those are
// removed by disabling or uninstalling their extension, not here.

const path = require('path');
const paths = require('../paths');
const { readJson, writeJsonAtomic } = require('../utils/atomic-json');
const { isShellInterpreter } = require('../extensions/safe-command');

const FILE = () => paths.state('agents', 'custom.json');
const RESERVED = new Set(['claude', 'opencode', 'gemini', 'codex', 'auto', 'moa', 'swarm']);

function read() {
  const list = readJson(FILE(), []);
  return Array.isArray(list) ? list : [];
}

// A file that did not parse is kept as custom.json.bad and is not written over (V-09).
function write(list) {
  paths.ensureDir(path.dirname(FILE()), 0o700);
  try { writeJsonAtomic(FILE(), list, { mode: 0o600 }); } catch (e) {
    throw e.code === 'EJSON_CORRUPT' ? Object.assign(e, { status: 409 }) : e;
  }
}

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

const fromExtensions = () => require('../extensions').agents();
function list() {
  const own = read();
  return [...own, ...fromExtensions().filter((a) => !own.some((c) => c.id === a.id))];
}
function get(id) { return list().find((c) => c.id === id) || null; }

function add({ name, command, args = '{prompt}', models = [] }) {
  const n = String(name || '').trim();
  const cmd = String(command || '').trim();
  if (!n || !cmd) throw Object.assign(new Error('Give the agent a name and the command that runs it.'), { status: 400 });
  if (/[\s;&|`$<>]/.test(cmd)) {
    throw Object.assign(new Error('The command is one program name or path, with no spaces or shell symbols. Put its arguments in "Arguments".'), { status: 400 });
  }
  if (isShellInterpreter(cmd)) {
    throw Object.assign(new Error(`"${cmd}" is a shell, and a shell is refused as an agent command: it would run whatever the prompt says. Use the agent program itself.`), { status: 400 });
  }
  const argList = Array.isArray(args) ? args.map(String) : String(args).split(/\s+/).filter(Boolean);
  if (!argList.some((a) => a.includes('{prompt}'))) {
    throw Object.assign(new Error('The arguments must include {prompt}, where your message goes.'), { status: 400 });
  }
  let id = slug(n) || 'agent';
  const all = read();
  if (RESERVED.has(id) || all.some((c) => c.id === id)) id = `${id}-${all.length + 1}`;
  const entry = { id, name: n.slice(0, 60), command: cmd, args: argList, models: Array.isArray(models) ? models.map(String) : [] };
  all.push(entry);
  write(all);
  return entry;
}

function remove(id) {
  const all = read();
  const next = all.filter((c) => c.id !== id);
  if (next.length === all.length) return false;
  write(next);
  return true;
}

module.exports = { list, get, add, remove };

'use strict';

// ─── Extensions ──────────────────────────────────────────────────────────────
// Add-ons for Swarm, installed and managed from the Extensions page, as in VS Code,
// Antigravity or Sublime Text. An extension is a folder with a swarm-extension.json that
// adds any of:
//
//   themes   color themes (Settings → Appearance and the title-bar theme menu)
//   agents   coding agents run by command, offered in the composer's picker
//   skills   folders of SKILL.md instructions, offered under Skills in the composer
//   tools    other apps opened next to the conversation (Settings → Tools)
//
// Nothing an extension adds runs by itself: an agent runs when you pick it and send, a
// tool opens when you open it, exactly like the ones you add by hand.
//
// Where they come from:
//   - the catalog that ships with Swarm (server/extensions/catalog/*), installed in place
//   - a folder on this computer, a Git repository, or a .vsix file: copied into the data
//     folder (<data>/.swarm/extensions/installed/<id>)
//   - Open VSX (open-vsx.org), the open marketplace VS Code forks use: color themes only,
//     converted from VS Code's format (server/extensions/vscode.js)
//
// See docs/extensions.md for the manifest format.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const paths = require('../paths');
const logger = require('../logger');
const vscode = require('./vscode');
const { isShellInterpreter } = require('./safe-command');
const { inspectZip } = require('./archive');

const CATALOG_DIR = path.join(__dirname, 'catalog');
const MANIFEST = 'swarm-extension.json';
const STATE = () => paths.state('extensions', 'state.json');
const INSTALLED = () => paths.state('extensions', 'installed');

const ID = /^[a-z0-9][a-z0-9-]{0,39}\.[a-z0-9][a-z0-9.-]{0,59}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
// eslint-disable-next-line no-control-regex -- control characters are exactly what this looks for
const CONTROL = /[\u0000-\u001f\u007f]/;
/** An environment variable name, or a prefix of at least two characters ending in `*` (never `*` alone). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$|^[A-Za-z_][A-Za-z0-9_]{1,63}\*$/;
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CATEGORIES = ['Themes', 'Agents', 'Skills', 'Tools'];
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 5000;
const OPENVSX = 'https://open-vsx.org';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const url = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; } catch (e) { return null; } };

// ── Manifest ─────────────────────────────────────────────────────────────────
function colorMap(obj, allowed) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of allowed) if (typeof obj[k] === 'string' && HEX.test(obj[k])) out[k] = obj[k].toLowerCase();
  return out;
}
const THEME_COLORS = ['bg', 'surface1', 'surface2', 'surface3', 'surface4', 'text', 'text2', 'text3', 'accent', 'accentInk', 'link', 'selection', 'border', 'border2'];
const SYNTAX = ['keyword', 'function', 'string', 'number', 'comment', 'type', 'property', 'tag', 'attribute', 'operator'];
const TERMINAL = ['background', 'foreground', 'cursor', 'cursorAccent', 'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];

/** Check a manifest and keep only what Swarm understands. `dir` is the extension folder. */
function validate(raw, dir) {
  if (!raw || typeof raw !== 'object') throw bad(`${MANIFEST} is not a JSON object.`);
  const id = str(raw.id, 100).toLowerCase();
  if (!ID.test(id)) throw bad('The extension id must look like publisher.name (lowercase letters, digits and dashes).');
  const name = str(raw.name, 60);
  if (!name) throw bad('The extension needs a name.');
  const c = raw.contributes && typeof raw.contributes === 'object' ? raw.contributes : {};
  const root = path.resolve(dir);

  const themes = (Array.isArray(c.themes) ? c.themes : []).slice(0, 20).map((t) => {
    const colors = colorMap(t && t.colors, THEME_COLORS);
    const tid = str(t && t.id, 40).toLowerCase();
    if (!SLUG.test(tid) || !colors.bg || !colors.text || !colors.accent) throw bad(`Theme "${(t && t.label) || tid || '?'}" needs an id and bg, text and accent colors (#rrggbb).`);
    const theme = { id: tid, label: str(t.label, 60) || tid, type: t.type === 'light' ? 'light' : 'dark', colors, syntax: colorMap(t.syntax, SYNTAX) };
    const term = colorMap(t.terminal, TERMINAL);
    if (term.background) theme.terminal = term;
    return theme;
  });

  const agents = (Array.isArray(c.agents) ? c.agents : []).slice(0, 10).map((a) => {
    const aid = str(a && a.id, 40).toLowerCase();
    const command = str(a && a.command, 200);
    if (Array.isArray(a && a.args) && a.args.some((x) => typeof x !== 'string')) throw bad(`Agent "${(a && a.name) || aid || '?'}": every argument must be text.`);
    const args = Array.isArray(a && a.args) ? a.args.map((x) => String(x).slice(0, 200)).slice(0, 30) : String((a && a.args) || '{prompt}').split(/\s+/).filter(Boolean);
    if (CONTROL.test(command) || args.some((x) => CONTROL.test(x))) throw bad(`Agent "${(a && a.name) || aid || '?'}": the command and arguments cannot hold control characters.`);
    if (!SLUG.test(aid) || !command || /[\s;&|`$<>]/.test(command)) throw bad(`Agent "${(a && a.name) || aid || '?'}" needs an id and a command: one program name, no spaces or shell symbols.`);
    if (isShellInterpreter(command)) throw bad(`Agent "${a.name || aid}": "${command}" is a shell, which is refused as an agent command.`);
    if (!args.some((x) => x.includes('{prompt}'))) throw bad(`Agent "${a.name || aid}": the arguments must include {prompt}.`);
    // Arguments added only when the session may edit (S5 merge step), and extra environment variables the agent may see.
    const argsEdit = Array.isArray(a.argsEdit) ? a.argsEdit.slice(0, 10).map((x) => String(x).slice(0, 200)) : [];
    if (argsEdit.some((x) => CONTROL.test(x) || x.includes('{prompt}'))) throw bad(`Agent "${a.name || aid}": argsEdit cannot hold control characters or {prompt}.`);
    const envAllow = Array.isArray(a.envAllow) ? a.envAllow.slice(0, 20).map(String) : [];
    if (envAllow.some((x) => !ENV_NAME.test(x))) throw bad(`Agent "${a.name || aid}": envAllow takes variable names or a PREFIX_* pattern.`);
    return {
      id: aid, name: str(a.name, 60) || aid, command, args, argsEdit, envAllow,
      models: Array.isArray(a.models) ? a.models.map((m) => str(String(m), 80)).filter(Boolean).slice(0, 30) : [],
      site: url(a.site), install: str(a.install, 200) || null, note: str(a.note, 300) || null,
    };
  });

  const skills = (Array.isArray(c.skills) ? c.skills : []).slice(0, 50).map((rel) => {
    const full = path.resolve(root, String(rel || ''));
    if (full !== root && !full.startsWith(root + path.sep)) throw bad(`Skill folder "${rel}" is outside the extension.`);
    if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) throw bad(`Skill folder "${rel}" is missing.`);
    return path.relative(root, full).split(path.sep).join('/') || '.';
  });

  const tools = (Array.isArray(c.tools) ? c.tools : []).slice(0, 10).map((t) => {
    const tid = str(t && t.id, 40).toLowerCase();
    const address = url(t && t.url);
    if (!SLUG.test(tid) || !address) throw bad(`Tool "${(t && t.name) || tid || '?'}" needs an id and an http(s) address.`);
    return { id: tid, name: str(t.name, 60) || tid, url: address, site: url(t.site), note: str(t.note, 300) || null };
  });

  if (!themes.length && !agents.length && !skills.length && !tools.length) throw bad('The extension adds nothing: contributes has no themes, agents, skills or tools.');
  const derived = [themes.length && 'Themes', agents.length && 'Agents', skills.length && 'Skills', tools.length && 'Tools'].filter(Boolean);
  return {
    id, name,
    version: str(raw.version, 20) || '0.0.0',
    publisher: str(raw.publisher, 60) || id.split('.')[0],
    description: str(raw.description, 300),
    license: str(raw.license, 40) || null,
    homepage: url(raw.homepage),
    categories: derived.filter((x) => CATEGORIES.includes(x)),
    convertedFrom: str(raw.convertedFrom, 40) || null,
    contributes: { themes, agents, skills, tools },
  };
}

function readManifest(dir) {
  const file = path.join(dir, MANIFEST);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    throw bad(fs.existsSync(file) ? `${MANIFEST} is not valid JSON: ${e.message}` : `No ${MANIFEST} in that folder.`);
  }
  return validate(raw, dir);
}

// ── State ────────────────────────────────────────────────────────────────────
function readState() {
  try { const s = JSON.parse(fs.readFileSync(STATE(), 'utf8')); return { installed: {}, ...s }; } catch (e) { return { installed: {} }; }
}
function writeState(s) {
  paths.ensureDir(path.dirname(STATE()), 0o700);
  fs.writeFileSync(`${STATE()}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(`${STATE()}.tmp`, STATE());
  cache = null;
}

let cache = null;
let catalogCache = null;

function catalog() {
  if (catalogCache) return catalogCache;
  const out = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(CATALOG_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch (e) { /* none shipped */ }
  for (const d of dirs) {
    const dir = path.join(CATALOG_DIR, d.name);
    try { const m = readManifest(dir); out.set(m.id, { ...m, dir, builtin: true }); } catch (e) { logger.warn('Extensions: bad catalog entry', { dir: d.name, error: e.message }); }
  }
  catalogCache = out;
  return out;
}

/** Every extension: the catalog's and the installed ones, with their state. */
function list() {
  if (cache) return cache;
  const st = readState();
  const all = new Map();
  for (const [id, m] of catalog()) all.set(id, { ...m, installed: false, enabled: false, source: 'catalog' });
  for (const [id, s] of Object.entries(st.installed)) {
    if (s.source === 'catalog') {
      const m = all.get(id);
      if (m) all.set(id, { ...m, installed: true, enabled: s.enabled !== false, installedAt: s.installedAt });
      continue;
    }
    const dir = path.join(INSTALLED(), id);
    try {
      const m = readManifest(dir);
      all.set(id, { ...m, dir, builtin: false, installed: true, enabled: s.enabled !== false, source: s.source, from: s.from || null, installedAt: s.installedAt });
    } catch (e) {
      all.set(id, { id, name: id, broken: e.message, installed: true, enabled: false, source: s.source, contributes: { themes: [], agents: [], skills: [], tools: [] }, categories: [] });
    }
  }
  cache = [...all.values()].sort((a, b) => Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name));
  return cache;
}

const get = (id) => list().find((e) => e.id === id) || null;
const active = () => list().filter((e) => e.installed && e.enabled && !e.broken);

/** The README, for the details pane. */
function readme(id) {
  const e = get(id);
  if (!e || !e.dir) return '';
  for (const n of ['README.md', 'readme.md', 'Readme.md']) {
    try { return fs.readFileSync(path.join(e.dir, n), 'utf8').slice(0, 30000); } catch (err) { /* next */ }
  }
  return '';
}

// ── What enabled extensions add ──────────────────────────────────────────────
function themes() {
  return active().flatMap((e) => e.contributes.themes.map((t) => ({ ...t, id: `${e.id}.${t.id}`, source: e.name, extension: e.id })));
}
function agents() {
  return active().flatMap((e) => e.contributes.agents.map((a) => ({ ...a, id: `ext-${a.id}`, extension: e.name, extensionId: e.id })));
}
function skillDirs() {
  return active().flatMap((e) => e.contributes.skills.map((rel) => [path.join(e.dir, rel), e.name]));
}
function tools() {
  return active().flatMap((e) => e.contributes.tools.map((t) => ({ ...t, id: `ext-${t.id}`, command: '', args: [], cwd: '', extension: e.name, extensionId: e.id })));
}

// ── Installing ───────────────────────────────────────────────────────────────
function record(id, source, from = null) {
  const st = readState();
  st.installed[id] = { source, enabled: true, installedAt: Date.now(), ...(from ? { from } : {}) };
  writeState(st);
  return get(id);
}

/** What installing would run, in words the confirm dialog can show. Nothing is installed or run. */
function previewOf(m) {
  const c = m.contributes;
  return {
    id: m.id, name: m.name, version: m.version,
    commands: c.agents.map((a) => [a.command, ...a.args].join(' ') + (a.argsEdit && a.argsEdit.length ? ` (when editing: ${a.argsEdit.join(' ')})` : '')),
    tools: c.tools.map((t) => t.url),
    skills: c.skills.length, themes: c.themes.length,
  };
}

function previewCatalog(id) {
  const m = catalog().get(id);
  if (!m) throw bad('No such extension in the catalog.', 404);
  return previewOf(m);
}

function installCatalog(id) {
  if (!catalog().has(id)) throw bad('No such extension in the catalog.', 404);
  return record(id, 'catalog');
}

/** Sizes up a folder before copying it: refuses huge ones, and skips links, .git and node_modules. */
function measure(dir) {
  let bytes = 0; let count = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.isSymbolicLink()) continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        bytes += fs.statSync(full).size;
        if (++count > MAX_FILES || bytes > MAX_BYTES) throw bad('That folder is too large for an extension (over 50 MB or 5,000 files).');
      }
    }
  };
  walk(dir);
}

/** Read the manifest of a folder (a Swarm extension, or a VS Code theme converted). */
function manifestOf(folder) {
  const src = path.resolve(String(folder || ''));
  if (!folder || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) throw bad('That folder does not exist.');
  let manifest;
  if (fs.existsSync(path.join(src, MANIFEST))) manifest = readManifest(src);
  else if (fs.existsSync(path.join(src, 'package.json'))) manifest = validate(vscode.convertPackage(src), src);
  else throw bad(`That folder is not an extension: it has no ${MANIFEST} (a Swarm extension) or package.json (a VS Code theme).`);
  return { src, manifest };
}

function previewFolder(folder) { return previewOf(manifestOf(folder).manifest); }

/**
 * Install from a folder: a Swarm extension (swarm-extension.json), or a VS Code color
 * theme extension (package.json with contributes.themes), which is converted. The folder
 * is copied, so it can be moved or deleted afterwards. Installing an id again updates it.
 */
function installFolder(folder, { source = 'folder', from = null } = {}) {
  const { src, manifest } = manifestOf(folder);
  if (catalog().has(manifest.id)) throw bad(`"${manifest.name}" is in Swarm's catalog: install it from there.`, 409);
  measure(src);

  paths.ensureDir(INSTALLED(), 0o700);
  const tmp = path.join(INSTALLED(), `.tmp-${crypto.randomBytes(6).toString('hex')}`);
  fs.cpSync(src, tmp, {
    recursive: true,
    filter: (p) => { const b = path.basename(p); if (b === '.git' || b === 'node_modules') return false; try { return !fs.lstatSync(p).isSymbolicLink(); } catch (e) { return false; } },
  });
  // A converted VS Code theme gets its Swarm manifest written next to the original files.
  if (!fs.existsSync(path.join(tmp, MANIFEST))) {
    const { dir, builtin, ...m } = manifest;
    fs.writeFileSync(path.join(tmp, MANIFEST), JSON.stringify(m, null, 2));
  }
  const dest = path.join(INSTALLED(), manifest.id);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
  return record(manifest.id, source, from || src);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || '') })); else resolve(stdout);
    });
  });
}

/** Bytes under a folder (links not followed), counting stops once past `limit`. */
function folderBytes(dir, limit) {
  let bytes = 0;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      if (bytes > limit) return;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else { try { bytes += fs.lstatSync(full).size; } catch (e) { /* removed meanwhile */ } }
    }
  };
  walk(dir);
  return bytes;
}

/** Like run(), but kills the command when `dir` grows past the limit (V-03: a clone has no size cap of its own). */
function runCapped(cmd, args, dir, opts = {}, limit = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    let tooBig = false;
    const child = execFile(cmd, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, detached: process.platform !== 'win32', ...opts }, (err, stdout, stderr) => {
      clearInterval(timer);
      if (tooBig) reject(bad(`That repository is larger than ${Math.round(limit / 1048576)} MB, so it was not cloned.`));
      else if (err) reject(Object.assign(err, { stderr: String(stderr || '') }));
      else resolve(stdout);
    });
    const timer = setInterval(() => {
      if (tooBig || folderBytes(dir, limit) <= limit) return;
      tooBig = true;
      try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch (e) { child.kill('SIGKILL'); }
    }, 200);
  });
}

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `swarm-ext-${prefix}-`));

/** Install from a Git repository (https). Needs git on this computer. */
async function installGit(repo) {
  const u = String(repo || '').trim();
  if (!/^https:\/\/[^\s]+$/i.test(u)) throw bad('Give the repository\'s https address, e.g. https://github.com/you/swarm-theme.');
  const tmp = tmpDir('git');
  try {
    try { await runCapped('git', ['clone', '--depth', '1', '--', u, path.join(tmp, 'repo')], tmp, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); } catch (e) {
      if (e.status) throw e;
      if (e.code === 'ENOENT') throw bad('Git is not installed on this computer. Install Git, or download the repository and install it from its folder.');
      throw bad(`Could not clone the repository: ${(e.stderr || e.message).trim().split('\n').pop()}`);
    }
    return installFolder(path.join(tmp, 'repo'), { source: 'git', from: u });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** Install a .vsix (a zip): a VS Code color theme, or a Swarm extension packed the same way. */
async function installVsix(buffer, { source = 'vsix', from = null } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw bad('That is not a .vsix file (a .vsix is a zip archive).');
  if (buffer.length > MAX_BYTES) throw bad('That file is too large for an extension (over 50 MB).');
  inspectZip(buffer, { maxBytes: MAX_BYTES, maxFiles: MAX_FILES }); // what it unpacks to, before anything is written
  const tmp = tmpDir('vsix');
  try {
    const file = path.join(tmp, 'ext.vsix');
    fs.writeFileSync(file, buffer);
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    // bsdtar reads zip archives; it ships with macOS and Windows 10+. Elsewhere, unzip.
    try { await run('tar', ['-xf', file, '-C', out]); } catch (e) {
      try { await run('unzip', ['-q', file, '-d', out]); } catch (e2) { throw bad('Could not unpack the .vsix: neither tar nor unzip could read it.'); }
    }
    const root = fs.existsSync(path.join(out, 'extension')) ? path.join(out, 'extension') : out;
    return installFolder(root, { source, from });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function fetchJson(u) {
  const res = await fetch(u, { headers: { Accept: 'application/json', 'User-Agent': 'Swarm-IDE' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw bad(res.status === 404 ? 'Not found on Open VSX.' : `Open VSX answered ${res.status}.`, res.status === 404 ? 404 : 502);
  return res.json();
}

/** Color themes on Open VSX matching a search (the most downloaded when the search is empty). */
async function searchOpenVsx(query = '') {
  const q = String(query || '').trim().slice(0, 100);
  const params = new URLSearchParams({ category: 'Themes', size: '30', ...(q ? { query: q } : { sortBy: 'downloadCount', sortOrder: 'desc' }) });
  let d;
  try { d = await fetchJson(`${OPENVSX}/api/-/search?${params}`); } catch (e) {
    if (e.status) throw e;
    throw bad('Could not reach Open VSX. Check the internet connection.', 502);
  }
  return (d.extensions || []).map((x) => ({
    id: `${String(x.namespace).toLowerCase()}.${String(x.name).toLowerCase()}`,
    namespace: x.namespace, name: x.name, displayName: x.displayName || x.name,
    description: String(x.description || '').slice(0, 300), version: x.version,
    downloads: x.downloadCount || 0, icon: x.files && x.files.icon ? x.files.icon : null,
    page: `${OPENVSX}/extension/${encodeURIComponent(x.namespace)}/${encodeURIComponent(x.name)}`,
    installed: !!get(`${slugOf(x.namespace)}.${slugOf(x.name)}`),
  }));
}
const slugOf = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

/** Download a theme from Open VSX, check its checksum, and install it. */
async function installOpenVsx(namespace, name) {
  if (!/^[\w.-]{1,80}$/.test(String(namespace || '')) || !/^[\w.-]{1,80}$/.test(String(name || ''))) throw bad('Unknown Open VSX extension.');
  let meta;
  try { meta = await fetchJson(`${OPENVSX}/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`); } catch (e) {
    if (e.status) throw e;
    throw bad('Could not reach Open VSX. Check the internet connection.', 502);
  }
  const download = meta.files && meta.files.download;
  if (!download || !download.startsWith(`${OPENVSX}/`)) throw bad('Open VSX gave no download for this extension.', 502);
  const res = await fetch(download, { headers: { 'User-Agent': 'Swarm-IDE' }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw bad(`Download failed (${res.status}).`, 502);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw bad('That extension is too large (over 50 MB).');
  const buf = Buffer.from(await res.arrayBuffer());
  if (meta.files.sha256 && meta.files.sha256.startsWith(`${OPENVSX}/`)) {
    try {
      const want = (await (await fetch(meta.files.sha256, { signal: AbortSignal.timeout(15000) })).text()).trim().split(/\s+/)[0].toLowerCase();
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (/^[0-9a-f]{64}$/.test(want) && want !== got) throw bad('The download does not match its published checksum, so it was not installed.', 502);
    } catch (e) { if (e.status) throw e; /* checksum unavailable: Open VSX itself is the source */ }
  }
  return installVsix(buf, { source: 'openvsx', from: `${OPENVSX}/extension/${namespace}/${name}` });
}

function setEnabled(id, enabled) {
  const st = readState();
  if (!st.installed[id]) throw bad('That extension is not installed.', 404);
  st.installed[id].enabled = !!enabled;
  writeState(st);
  return get(id);
}

function uninstall(id) {
  const st = readState();
  const entry = st.installed[id];
  if (!entry) throw bad('That extension is not installed.', 404);
  delete st.installed[id];
  writeState(st);
  // Only copies Swarm made are removed; the catalog's own files stay.
  if (entry.source !== 'catalog' && ID.test(id)) fs.rmSync(path.join(INSTALLED(), id), { recursive: true, force: true });
  return true;
}

/** Public shape for the page: no absolute paths of the server's own files. */
function describe(e) {
  const { dir, ...rest } = e;
  return { ...rest, location: e.builtin ? null : dir || null };
}

module.exports = {
  list: () => list().map(describe), get: (id) => { const e = get(id); return e ? describe(e) : null; }, readme,
  themes, agents, skillDirs, tools,
  previewCatalog, previewFolder,
  installCatalog, installFolder, installGit, installVsix, installOpenVsx, searchOpenVsx, setEnabled, uninstall,
  validate, MANIFEST, _runCapped: runCapped, _reset: () => { cache = null; catalogCache = null; },
};

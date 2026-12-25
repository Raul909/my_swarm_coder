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
//   - a folder on this computer, a Git repository, or a .vsix or .zip file: copied into the data
//     folder (<data>/.swarm/extensions/installed/<id>)
//   - Open VSX (open-vsx.org), the open marketplace VS Code forks use: color themes only
//
// Two formats made for other apps are read as well: VS Code color themes (vscode.js), and skills
// as Claude Code plugins, Gemini CLI extensions and plain repositories carry them (skillpack.js).
//
// Adding has two steps. inspect() fetches what an address names (source.js) into a waiting place
// and says what it adds and what it would run; installStaged() then installs exactly that copy.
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
const skillpack = require('./skillpack');
const { resolve: resolveSource } = require('./source');
const { isShellInterpreter } = require('./safe-command');
const { inspectZip } = require('./archive');
const { resolveFolder } = require('../utils/folder-path');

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
const MAX_SKILLS = 200;     // the skills list reads no more than this from one place either
const STAGED_MS = 15 * 60 * 1000;
const MAX_STAGED = 5;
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
    // Arguments added for what the conversation may do (Plan only, Edit files, Full access), and extra environment variables the agent may see.
    const extra = (key) => {
      const more = Array.isArray(a[key]) ? a[key].slice(0, 10).map((x) => String(x).slice(0, 200)) : [];
      if (more.some((x) => CONTROL.test(x) || x.includes('{prompt}'))) throw bad(`Agent "${a.name || aid}": ${key} cannot hold control characters or {prompt}.`);
      return more;
    };
    // Commands the page offers to type into a terminal. A line break in one would run it unasked.
    const typed = (key) => {
      const line = str(a[key], 200);
      if (CONTROL.test(line)) throw bad(`Agent "${a.name || aid}": ${key} is one line, without control characters.`);
      return line || null;
    };
    const envAllow = Array.isArray(a.envAllow) ? a.envAllow.slice(0, 20).map(String) : [];
    if (envAllow.some((x) => !ENV_NAME.test(x))) throw bad(`Agent "${a.name || aid}": envAllow takes variable names or a PREFIX_* pattern.`);
    return {
      id: aid, name: str(a.name, 60) || aid, command, args, argsPlan: extra('argsPlan'), argsEdit: extra('argsEdit'), argsFull: extra('argsFull'), argsFolder: extra('argsFolder'), envAllow,
      models: Array.isArray(a.models) ? a.models.map((m) => str(String(m), 80)).filter(Boolean).slice(0, 30) : [],
      site: url(a.site), install: typed('install'), signIn: typed('signIn'), note: str(a.note, 300) || null,
    };
  });

  const folders = Array.isArray(c.skills) ? c.skills : [];
  if (folders.length > MAX_SKILLS) throw bad(`It has ${folders.length} skills, and Swarm adds at most ${MAX_SKILLS} at once. Add one folder of it instead, such as https://github.com/owner/repo/tree/main/skills/one-of-them.`);
  const skills = folders.map((rel) => {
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
    notice: str(raw.notice, 400) || null,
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
  return active().flatMap((e) => e.contributes.skills.map((rel) => [path.join(e.dir, rel), e.name, e.id]));
}
function tools() {
  return active().flatMap((e) => e.contributes.tools.map((t) => ({ ...t, id: `ext-${t.id}`, command: '', args: [], cwd: '', extension: e.name, extensionId: e.id })));
}

// ── Installing ───────────────────────────────────────────────────────────────
function record(id, source, from = null) {
  const st = readState();
  const old = st.installed[id];
  // An update leaves a disabled extension disabled.
  st.installed[id] = { source, enabled: !old || old.enabled !== false, installedAt: Date.now(), ...(from ? { from } : {}) };
  writeState(st);
  return get(id);
}

/** The skills of an extension, with the ids the skills list knows them by. */
function skillsIn(m, dir) {
  const all = m.contributes.skills.flatMap((rel) => skillpack.list(path.join(dir, rel)));
  return [...new Map(all.map((s) => [s.path, { id: s.id, name: s.name, description: s.description, scripts: s.scripts }])).values()];
}

/** What installing would add and run, for the dialog that asks. Nothing is installed or run. */
function previewOf(m, dir) {
  const c = m.contributes;
  const skills = skillsIn(m, dir);
  const run = (a) => {
    const added = [['plan only', a.argsPlan], ['when editing', a.argsEdit], ['with full access', a.argsFull]].filter(([, args]) => args.length).map(([when, args]) => `${when}: ${args.join(' ')}`);
    return [a.command, ...a.args].join(' ') + (added.length ? ` (${added.join('; ')})` : '');
  };
  const now = get(m.id);
  return {
    id: m.id, name: m.name, version: m.version, publisher: m.publisher, description: m.description, notice: m.notice,
    commands: c.agents.map(run),
    tools: c.tools.map((t) => t.url),
    skills: skills.length, themes: c.themes.length,
    skillList: skills, themeNames: c.themes.map((t) => t.label),
    replaces: now && now.installed ? { version: now.version || null, from: now.from || null } : null,
  };
}

function previewCatalog(id) {
  const m = catalog().get(id);
  if (!m) throw bad('No such extension in the catalog.', 404);
  return previewOf(m, m.dir);
}

function installCatalog(id) {
  if (!catalog().has(id)) throw bad('No such extension in the catalog.', 404);
  return record(id, 'catalog');
}

const skipped = (ent) => ent.name === '.git' || ent.name === 'node_modules' || ent.isSymbolicLink();

/** Sizes up folders before copying them: refuses huge ones, and skips links, .git and node_modules. */
function measure(dirs) {
  let bytes = 0; let count = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (skipped(ent)) continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        bytes += fs.statSync(full).size;
        if (++count > MAX_FILES || bytes > MAX_BYTES) throw bad('That folder is too large for an extension (over 50 MB or 5,000 files).');
      }
    }
  };
  dirs.forEach(walk);
}

function copyFolder(from, to) {
  fs.cpSync(from, to, {
    recursive: true,
    filter: (p) => { const name = path.basename(p); try { return p === from || !skipped({ name, isSymbolicLink: () => fs.lstatSync(p).isSymbolicLink() }); } catch (e) { return false; } },
  });
}

/**
 * Read a folder as an extension: Swarm's own format, a VS Code color theme, or skills made for
 * another agent. `parts` are the folders of it that are used, when not all of it is.
 */
function manifestOf(folder, where = {}) {
  const src = path.resolve(String(folder || ''));
  if (!folder || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) throw bad('That folder does not exist.');
  if (fs.existsSync(path.join(src, MANIFEST))) return { src, manifest: readManifest(src), parts: null };
  const isPackage = fs.existsSync(path.join(src, 'package.json'));
  if (isPackage && vscode.hasThemes(src)) return { src, manifest: validate(vscode.convertPackage(src), src), parts: null };
  const pack = skillpack.read(src, where);
  if (pack) { const manifest = validate(pack, src); return { src, manifest, parts: manifest.contributes.skills }; }
  if (isPackage) return { src, manifest: validate(vscode.convertPackage(src), src), parts: null };   // says what it is instead
  throw bad('That is not an extension Swarm can use: it has no skills (SKILL.md), no VS Code color theme and no swarm-extension.json.');
}

function previewFolder(folder) { const { src, manifest } = manifestOf(folder); return previewOf(manifest, src); }

// ── Looked at, not yet installed ─────────────────────────────────────────────
const staged = new Map();   // token → { dir, id, source, from, timer }

function unstage(token) {
  const s = staged.get(token);
  if (!s) return;
  staged.delete(token);
  clearTimeout(s.timer);
  fs.rmSync(s.dir, { recursive: true, force: true });
}

/** Copies that an earlier start of Swarm left waiting. */
function sweep() {
  for (const name of fs.readdirSync(INSTALLED())) {
    if (!name.startsWith('.')) continue;
    const dir = path.join(INSTALLED(), name);
    try { if (Date.now() - fs.statSync(dir).mtimeMs > STAGED_MS) fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* gone, or in use */ }
  }
}

/**
 * Copy an extension next to the installed ones, where it waits for a yes. What is installed is
 * this copy, so it is what the person was shown, whatever happens to the original meanwhile.
 */
function stage(folder, { source = 'folder', from = null, where = {} } = {}) {
  const { src, manifest, parts } = manifestOf(folder, where);
  if (catalog().has(manifest.id)) throw bad(`"${manifest.name}" is in Swarm's catalog: install it from there.`, 409);
  measure(parts ? parts.map((rel) => path.join(src, rel)) : [src]);

  paths.ensureDir(INSTALLED(), 0o700);
  if (!staged.size) sweep();
  const token = crypto.randomBytes(12).toString('hex');
  const dir = path.join(INSTALLED(), `.staged-${token}`);
  try {
    for (const rel of parts || ['.']) copyFolder(path.join(src, rel), path.join(dir, rel));
    if (parts) for (const ent of fs.readdirSync(src, { withFileTypes: true })) if (ent.isFile() && /^(?:readme|licen[cs]e|notice|copying)\b/i.test(ent.name)) fs.copyFileSync(path.join(src, ent.name), path.join(dir, ent.name));
    // What was read from another format gets its Swarm manifest written next to the original files.
    if (!fs.existsSync(path.join(dir, MANIFEST))) fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
    const at = from || (source === 'folder' ? src : null);
    const preview = { ...previewOf(readManifest(dir), dir), source, from: at };
    const timer = setTimeout(() => unstage(token), STAGED_MS);
    timer.unref();
    staged.set(token, { dir, id: manifest.id, source, from: at, timer });
    if (staged.size > MAX_STAGED) unstage(staged.keys().next().value);
    return { token, preview };
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}

/** Install what inspect() showed. Installing an id again updates it. */
function installStaged(token) {
  const s = staged.get(token);
  if (!s) throw bad('That was looked at too long ago to install it now. Add it again.', 410);
  staged.delete(token);
  clearTimeout(s.timer);
  const dest = path.join(INSTALLED(), s.id);
  fs.rmSync(dest, { recursive: true, force: true, maxRetries: 5 });
  try { fs.renameSync(s.dir, dest); } catch (e) {
    // Windows will not move a folder while a virus scanner is still reading it. A copy it allows.
    fs.cpSync(s.dir, dest, { recursive: true });
    fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 5 });
  }
  return record(s.id, s.source, s.from);
}

/** Install from a folder. It is copied, so it can be moved or deleted afterwards. */
const installFolder = (folder) => installStaged(stage(folder).token);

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
function runCapped(cmd, args, dir, opts, limit) {
  return new Promise((resolve, reject) => {
    let tooBig = false;
    const child = execFile(cmd, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, detached: process.platform !== 'win32', ...opts }, (err, stdout, stderr) => {
      clearInterval(timer);
      if (tooBig) reject(bad(`That repository is larger than ${MAX_BYTES / 1048576} MB, so it was not cloned. If you want one folder of it, give the address of that folder.`));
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

/** Why a clone failed, in words a person can act on. */
function cloneError(e, src) {
  if (e.status) return e;
  if (e.code === 'ENOENT') return bad('Git is not installed on this computer. Install Git, or download the repository and add its folder or .zip file.');
  const said = String(e.stderr || e.message).trim();
  if (/could not read (?:Username|Password)|Authentication failed|not found/i.test(said) && !/Remote branch/i.test(said)) return bad(`There is no public repository at ${src.from}. Check the address. For a private one, clone it yourself and add its folder.`);
  if (/Remote branch/i.test(said)) return bad(`That repository has no branch called "${src.branch}".`);
  if (/Could not resolve host|Failed to connect/i.test(said)) return bad(`Could not reach ${new URL(src.from).host}. Check the internet connection.`, 502);
  return bad(`Could not clone the repository: ${said.split('\n').pop()}`);
}

/** Fetch a Git repository, or one folder of it. Needs git on this computer. */
async function stageGit(src) {
  const tmp = tmpDir('git');
  const repo = path.join(tmp, 'repo');
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
  // Git keeps what it fetched next to the files, so the folder grows to twice their size.
  const git = (...args) => runCapped('git', args, tmp, { env }, 2 * MAX_BYTES);
  try {
    let date = '';
    try {
      // For one folder of a repository, only the files of that folder are fetched.
      await git('clone', '--depth', '1', ...(src.branch ? ['--branch', src.branch] : []), ...(src.path ? ['--filter=blob:none', '--sparse'] : []), '--', src.url, repo);
      if (src.path) await git('-C', repo, 'sparse-checkout', 'set', src.path);
      date = String(await git('-C', repo, 'log', '-1', '--format=%cd', '--date=short')).trim();
    } catch (e) { throw cloneError(e, src); }
    const folder = path.join(repo, ...src.path.split('/'));
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw bad(`That repository has no folder "${src.path}".`);
    // A link in the repository must not lead to a folder outside it.
    if (!`${fs.realpathSync(folder)}${path.sep}`.startsWith(`${fs.realpathSync(repo)}${path.sep}`)) throw bad(`"${src.path}" is a link that leads out of the repository.`);
    return stage(folder, { source: 'git', from: src.from, where: { owner: src.owner, repo: [src.repo, src.path.split('/').pop()].filter(Boolean).join('-'), version: date, homepage: src.from } });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** Unpack a .vsix or .zip: anything a folder can be, packed. */
async function stageZip(buffer, { source = 'vsix', from = null } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw bad('That is not a .vsix or .zip file.');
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
      try { await run('unzip', ['-q', file, '-d', out]); } catch (e2) { throw bad('Could not unpack the file: neither tar nor unzip could read it.'); }
    }
    // A .vsix has everything in "extension"; a .zip made of a folder has that folder, and the Mac's own files.
    const top = fs.readdirSync(out, { withFileTypes: true }).filter((e) => e.name !== '__MACOSX' && e.name !== '.DS_Store');
    const inner = fs.existsSync(path.join(out, 'extension')) ? 'extension' : top.length === 1 && top[0].isDirectory() ? top[0].name : '';
    return stage(path.join(out, inner), { source, from, where: { repo: inner !== 'extension' ? inner : '' } });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function fetchJson(u, body) {
  const headers = { Accept: 'application/json', 'User-Agent': 'Swarm-IDE', ...(body ? { 'Content-Type': 'application/json' } : {}) };
  const res = await fetch(u, { headers, signal: AbortSignal.timeout(15000), ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  if (!res.ok) throw bad(res.status === 404 ? 'Not found on Open VSX.' : `Open VSX answered ${res.status}.`, res.status === 404 ? 404 : 502);
  return res.json();
}

/**
 * Color themes on Open VSX matching a search (the most downloaded when the search is empty). Its
 * "Themes" hold icon themes and more, which Swarm cannot use; the tags that tell them apart are
 * only in the answers of the search that VS Code itself uses.
 */
async function searchOpenVsx(query = '') {
  const q = String(query || '').trim().slice(0, 100);
  const CATEGORY = 5; const TEXT = 10; const BY_INSTALLS = 4; const LATEST_WITH_STATISTICS = 768;
  const criteria = [{ filterType: CATEGORY, value: 'Themes' }, ...(q ? [{ filterType: TEXT, value: q }] : [])];
  let d;
  try {
    d = await fetchJson(`${OPENVSX}/vscode/gallery/extensionquery`, { filters: [{ criteria, pageNumber: 1, pageSize: 50, ...(q ? {} : { sortBy: BY_INSTALLS }) }], flags: LATEST_WITH_STATISTICS });
  } catch (e) {
    if (e.status) throw e;
    throw bad('Could not reach Open VSX. Check the internet connection.', 502);
  }
  const found = (d.results && d.results[0] && d.results[0].extensions) || [];
  return found.filter((x) => (x.tags || []).includes('color-theme')).slice(0, 30).map((x) => {
    const namespace = x.publisher.publisherName;
    const name = x.extensionName;
    const installs = (x.statistics || []).find((s) => s.statisticName === 'install');
    return {
      id: `${namespace}.${name}`.toLowerCase(), namespace, name, displayName: x.displayName || name,
      description: String(x.shortDescription || '').slice(0, 300), version: x.versions && x.versions[0] ? x.versions[0].version : '',
      downloads: installs ? installs.value : 0,
      page: `${OPENVSX}/extension/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
      installed: !!get(`${slugOf(namespace)}.${slugOf(name)}`),
    };
  });
}
const slugOf = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

/** Download a theme from Open VSX and check its checksum. */
async function stageOpenVsx(namespace, name) {
  if (!/^[\w.-]{1,80}$/.test(String(namespace || '')) || !/^[\w.-]{1,80}$/.test(String(name || ''))) throw bad('Unknown Open VSX extension.');
  let meta;
  try { meta = await fetchJson(`${OPENVSX}/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`); } catch (e) {
    if (e.status === 404) throw bad(`Open VSX has no extension called ${namespace}.${name}. Search for it under VS Code themes, or download its .vsix file and add that.`, 404);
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
  return stageZip(buf, { source: 'openvsx', from: `${OPENVSX}/extension/${namespace}/${name}` });
}

/**
 * Fetch what a pasted address, name or folder means, and say what it is: { token, preview }.
 * The token installs it (installStaged), for the next 15 minutes.
 */
async function inspect(address) {
  const src = resolveSource(address);
  if (src.kind === 'folder') return stage(resolveFolder(src.folder));
  return src.kind === 'git' ? stageGit(src) : stageOpenVsx(src.namespace, src.name);
}

/** The same for the bytes of a .vsix or .zip file. */
const inspectFile = (buffer, name) => stageZip(buffer, { from: name || null });

const installGit = async (address) => installStaged((await stageGit(resolveSource(address))).token);
const installVsix = async (buffer, opts) => installStaged((await stageZip(buffer, opts)).token);
const installOpenVsx = async (namespace, name) => installStaged((await stageOpenVsx(namespace, name)).token);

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
  skills: (id) => { const e = get(id); return e && e.dir && !e.broken ? skillsIn(e, e.dir) : []; },
  themes, agents, skillDirs, tools,
  previewCatalog, previewFolder, inspect, inspectFile, installStaged,
  installCatalog, installFolder, installGit, installVsix, installOpenVsx, searchOpenVsx, setEnabled, uninstall,
  validate, MANIFEST, _reset: () => { cache = null; catalogCache = null; },
};

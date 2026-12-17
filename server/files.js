'use strict';

// ─── A project folder, one level at a time ───────────────────────────────────
// The explorer used to fetch the whole tree four levels deep in one request and leave
// out every dot folder and every "build" folder. Folders deeper than that showed up
// empty, and .github, .claude or node_modules could not be looked at at all. Now the
// explorer asks for one folder when it is opened, with each entry's size, date and kind,
// and decides itself what to show:
//
//   hidden    names starting with a dot (.github, .env, .claude): shown by default
//   ignored   generated or vendored folders (node_modules, dist, build…): shown dimmed,
//             and left out of the folder summary and the name search
//   excluded  version-control internals and OS litter (.git, .DS_Store): never listed,
//             as in VS Code's default files.exclude
//
// Paths are relative to the project folder with forward slashes, and every one is
// resolved and checked to stay inside it.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { isInsideReal } = require('./utils/safe-id');
const { folderError } = require('./utils/folder-path');

const IGNORED = new Set([
  'node_modules', 'bower_components', 'jspm_packages', 'vendor', 'Pods', 'dist', 'build', 'out',
  'target', 'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  '.gradle', '.terraform', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.tox', '.expo', '.dart_tool', 'DerivedData', '.swarm',
]);
const EXCLUDED = new Set(['.git', '.svn', '.hg', 'CVS', '.DS_Store', 'Thumbs.db', 'desktop.ini']);

const MAX_ENTRIES = 5000;      // per folder listing
const COUNT_CHILDREN_MAX = 400; // count sub-folder items only in folders up to this size

const KINDS = [
  ['JavaScript', 'js mjs cjs jsx'], ['TypeScript', 'ts tsx mts cts'], ['Python', 'py pyi ipynb'],
  ['JSON', 'json jsonc json5'], ['Markdown', 'md mdx markdown'], ['HTML', 'html htm'],
  ['CSS', 'css scss sass less'], ['Shell', 'sh bash zsh fish ps1 bat cmd'], ['YAML', 'yml yaml'],
  ['TOML', 'toml'], ['Rust', 'rs'], ['Go', 'go'], ['Swift', 'swift'], ['Kotlin', 'kt kts'],
  ['Java', 'java'], ['C', 'c h'], ['C++', 'cpp cc cxx hpp hh'], ['C#', 'cs'], ['Ruby', 'rb'],
  ['PHP', 'php'], ['Dart', 'dart'], ['Vue', 'vue'], ['Svelte', 'svelte'], ['SQL', 'sql'],
  ['XML', 'xml plist'], ['SVG image', 'svg'], ['Image', 'png jpg jpeg gif webp ico bmp avif heic tiff'],
  ['Font', 'woff woff2 ttf otf'], ['Archive', 'zip gz tgz tar bz2 xz 7z rar dmg pkg apk exe'],
  ['PDF', 'pdf'], ['Text', 'txt log rst'], ['Lockfile', 'lock'], ['Environment', 'env'],
  ['Audio', 'mp3 wav ogg m4a flac'], ['Video', 'mp4 mov webm mkv'], ['Lua', 'lua'],
  ['Elixir', 'ex exs'], ['GraphQL', 'graphql gql'], ['Protocol Buffers', 'proto'], ['Gradle', 'gradle'],
  ['Prisma', 'prisma'], ['Terraform', 'tf tfvars'], ['Astro', 'astro'], ['R', 'r'],
];
const KIND_BY_EXT = new Map(KINDS.flatMap(([k, exts]) => exts.split(' ').map((e) => [e, k])));
const KIND_BY_NAME = new Map([
  ['Dockerfile', 'Docker'], ['Makefile', 'Makefile'], ['LICENSE', 'License'], ['README', 'Text'],
  ['.gitignore', 'Git config'], ['.gitattributes', 'Git config'], ['.npmrc', 'npm config'],
  ['.editorconfig', 'EditorConfig'], ['Gemfile', 'Ruby'], ['Procfile', 'Procfile'],
]);

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/** A human name for what a file is: 'JavaScript', 'Image', 'Folder'… */
function kindOf(name, isDir) {
  if (isDir) return 'Folder';
  if (KIND_BY_NAME.has(name)) return KIND_BY_NAME.get(name);
  if (/^\.env(\.|$)/.test(name)) return 'Environment';
  if (/^dockerfile/i.test(name)) return 'Docker';
  const ext = extOf(name);
  return KIND_BY_EXT.get(ext) || (ext ? `${ext.toUpperCase()} file` : 'File');
}

/**
 * The absolute path for a project-relative one, or null if it would leave the project.
 * Links are followed: a link inside the project that points outside it is refused (bug V-33).
 */
function resolveInside(root, rel = '') {
  const base = path.resolve(root);
  const full = path.resolve(base, String(rel || '.'));
  if (!isInsideReal(base, full)) return null;
  return full;
}

const toRel = (root, full) => path.relative(path.resolve(root), full).split(path.sep).join('/');

/**
 * 'directory', 'file', 'link' or 'other'. On Windows a folder kept in OneDrive can be listed as
 * a link although it is a plain folder or file, so a "link" is checked before it is left out.
 */
function entryType(full, ent) {
  let e = ent;
  if (ent.isSymbolicLink()) { try { e = fs.lstatSync(full); } catch (err) { return 'other'; } }
  return e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other';
}

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function describe(root, dir, ent, { countChildren }) {
  const full = path.join(dir, ent.name);
  let st = null;
  try { st = fs.statSync(full); } catch (e) { /* a broken link */ }
  const link = entryType(full, ent) === 'link';
  const isDir = st ? st.isDirectory() : ent.isDirectory();
  const out = {
    name: ent.name,
    path: toRel(root, full),
    type: isDir ? 'directory' : 'file',
    kind: kindOf(ent.name, isDir),
    ext: isDir ? '' : extOf(ent.name),
    size: !isDir && st ? st.size : null,
    mtime: st ? Math.round(st.mtimeMs) : null,
    hidden: ent.name.startsWith('.'),
    ignored: isDir && IGNORED.has(ent.name),
  };
  if (link) { out.link = true; if (!st) out.broken = true; }
  if (isDir && countChildren) {
    try { out.items = fs.readdirSync(full).filter((n) => !EXCLUDED.has(n)).length; } catch (e) { out.items = null; }
  }
  return out;
}

const byFolderThenName = (a, b) => (a.type === b.type
  ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  : a.type === 'directory' ? -1 : 1);

/** One folder's entries, folders first, with size, date, kind and flags. */
function listDir(root, rel = '') {
  const dir = resolveInside(root, rel);
  if (!dir) throw bad('That path is outside the project.', 403);
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    throw bad(folderError(e, dir), e.code === 'ENOENT' ? 404 : 400);
  }
  ents = ents.filter((e) => !EXCLUDED.has(e.name));
  const total = ents.length;
  const countChildren = total <= COUNT_CHILDREN_MAX;
  const entries = ents.slice(0, MAX_ENTRIES).map((e) => describe(root, dir, e, { countChildren })).sort(byFolderThenName);
  return { path: toRel(root, dir), entries, total, truncated: total > MAX_ENTRIES };
}

function permissions(mode) {
  const bits = 'rwxrwxrwx';
  let s = '';
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? bits[i] : '-';
  return s;
}

/** Everything worth knowing about one file or folder. */
async function stat(root, rel) {
  const full = resolveInside(root, rel);
  if (!full) throw bad('That path is outside the project.', 403);
  let lst;
  try { lst = await fsp.lstat(full); } catch (e) { throw bad('Not found.', 404); }
  let st = lst;
  if (lst.isSymbolicLink()) { try { st = await fsp.stat(full); } catch (e) { st = null; } }
  const name = path.basename(full);
  const isDir = !!st && st.isDirectory();
  const out = {
    name, path: toRel(root, full), type: isDir ? 'directory' : 'file', kind: kindOf(name, isDir),
    size: !isDir && st ? st.size : null,
    mtime: st ? Math.round(st.mtimeMs) : null,
    birthtime: st && st.birthtimeMs ? Math.round(st.birthtimeMs) : null,
    permissions: permissions((st || lst).mode),
    absolute: full,
  };
  if (lst.isSymbolicLink()) { out.link = true; try { out.target = await fsp.readlink(full); } catch (e) { /* unreadable */ } }
  if (isDir) {
    try { out.items = (await fsp.readdir(full)).filter((n) => !EXCLUDED.has(n)).length; } catch (e) { out.items = null; }
  } else if (st && st.size <= 5 * 1024 * 1024) {
    // Lines, and whether it is text at all (a NUL byte in the first 8 KB means binary).
    try {
      const buf = await fsp.readFile(full);
      out.binary = buf.subarray(0, 8192).includes(0);
      if (!out.binary) {
        let lines = buf.length ? 1 : 0;
        for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++;
        if (buf.length && buf[buf.length - 1] === 10) lines--;
        out.lines = lines;
      }
    } catch (e) { /* unreadable */ }
  }
  return out;
}

/**
 * Walk a folder (breadth first, skipping ignored and excluded folders) within a time and
 * entry budget. `visit(full, type, rel, name)` is called for every entry; return false to stop.
 */
async function walk(root, start, visit, { budgetMs = 1500, maxEntries = 30000 } = {}) {
  const t0 = Date.now();
  const queue = [start];
  let seen = 0;
  const skipped = [];
  while (queue.length) {
    if (Date.now() - t0 > budgetMs || seen >= maxEntries) return { partial: true, skipped };
    const dir = queue.shift();
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of ents) {
      if (EXCLUDED.has(ent.name)) continue;
      seen++;
      const full = path.join(dir, ent.name);
      const rel = toRel(root, full);
      const type = entryType(full, ent);
      if (type === 'directory' && IGNORED.has(ent.name)) { skipped.push(rel); continue; }
      if (visit(full, type, rel, ent.name) === false) return { partial: true, skipped };
      if (type === 'directory') queue.push(full);
    }
  }
  return { partial: false, skipped };
}

/** Totals for a folder and everything in it: files, folders, bytes, kinds, newest, largest. */
async function summary(root, rel = '') {
  const start = resolveInside(root, rel);
  if (!start) throw bad('That path is outside the project.', 403);
  try { if (!(await fsp.stat(start)).isDirectory()) throw bad('That is a file, not a folder.'); } catch (e) {
    if (e.status) throw e;
    throw bad('That folder no longer exists.', 404);
  }
  let files = 0; let folders = 0; let bytes = 0;
  const kinds = new Map();
  let newest = null;
  const largest = [];
  const pending = [];
  const res = await walk(root, start, (full, type, r, name) => {
    if (type === 'directory') { folders++; return true; }
    if (type !== 'file') return true;
    files++;
    pending.push(fsp.stat(full).then((st) => {
      bytes += st.size;
      const k = kindOf(name, false);
      const cur = kinds.get(k) || { kind: k, files: 0, bytes: 0 };
      cur.files++; cur.bytes += st.size;
      kinds.set(k, cur);
      if (!newest || st.mtimeMs > newest.mtime) newest = { path: r, mtime: Math.round(st.mtimeMs) };
      largest.push({ path: r, size: st.size });
      if (largest.length > 20) { largest.sort((a, b) => b.size - a.size); largest.length = 5; }
    }).catch(() => {}));
    return true;
  });
  await Promise.all(pending);
  largest.sort((a, b) => b.size - a.size);
  return {
    path: toRel(root, start), files, folders, bytes, partial: res.partial,
    kinds: [...kinds.values()].sort((a, b) => b.bytes - a.bytes || b.files - a.files),
    newest, largest: largest.slice(0, 5),
    skipped: res.skipped.slice(0, 20), skippedCount: res.skipped.length,
  };
}

/** Files and folders whose name contains the query (or whose path does, if it has a "/"). */
async function find(root, query, { limit = 200 } = {}) {
  // Paths are listed with "/"; on Windows people type "\\".
  const q = String(query || '').trim().toLowerCase().replace(/\\/g, '/');
  if (!q) return { results: [], partial: false };
  const byPath = q.includes('/');
  const results = [];
  const res = await walk(root, path.resolve(root), (full, type, rel, name) => {
    const hay = (byPath ? rel : name).toLowerCase();
    if (hay.includes(q)) {
      const isDir = type === 'directory';
      results.push({ name, path: rel, type: isDir ? 'directory' : 'file', kind: kindOf(name, isDir) });
      if (results.length >= limit) return false;
    }
    return true;
  }, { budgetMs: 2000, maxEntries: 60000 });
  // Exact and prefix matches first, then shorter paths.
  const score = (r) => (r.name.toLowerCase() === q ? 0 : r.name.toLowerCase().startsWith(q) ? 1 : 2);
  results.sort((a, b) => score(a) - score(b) || a.path.length - b.path.length);
  return { results, partial: res.partial };
}

module.exports = { listDir, stat, summary, find, resolveInside, kindOf, entryType, toRel, IGNORED, EXCLUDED };

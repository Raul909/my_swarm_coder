'use strict';

// ─── Crash-safe JSON files ───────────────────────────────────────────────────
// Every state file should be written through writeJsonAtomic: the bytes go to a temp file in
// the same folder, are flushed to disk, and only then renamed over the real file. A crash or a
// quit mid-write leaves either the old file or the new one, never half of one.
//
// readJson is the other half. If a file exists but does not parse, it keeps a copy next to it
// (`<file>.bad`) and remembers the path, and writeJsonAtomic then REFUSES to overwrite that
// path. Without this, "corrupt file, restart, save once" silently replaces the user's data
// with an empty default (bug V-09). A caller that has dealt with the damage calls
// acknowledgeCorrupt(file) to allow writing again (server/projects.js does, once it has logged
// the .bad copy). The same damaged bytes are copied aside once, not on every read: some
// callers read on every request.

const fs = require('fs');
const path = require('path');

/** @type {Set<string>} resolved paths whose last read failed to parse */
const corrupt = new Set();
/** @type {Map<string, string>} resolved path → the unparseable text already copied aside */
const copied = new Map();
let counter = 0;

/**
 * @param {string} message
 * @param {string} code
 * @param {string} file
 * @returns {Error & { code: string, file: string }}
 */
function fileError(message, code, file) {
  return Object.assign(new Error(message), { code, file });
}

/**
 * Read and parse a JSON file.
 * Missing file: returns `fallback`. Unparseable file: keeps a `.bad` copy, marks the path as
 * corrupt and returns `fallback`. Any other I/O error is thrown.
 * @template T
 * @param {string} file
 * @param {T} fallback
 * @returns {any | T}
 */
function readJson(file, fallback) {
  const resolved = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(resolved, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return fallback;
    throw e;
  }
  try {
    const value = JSON.parse(text);
    corrupt.delete(resolved);
    return value;
  } catch {
    if (copied.get(resolved) !== text) {
      keepBadCopy(resolved, text);
      copied.set(resolved, text);
    }
    corrupt.add(resolved);
    return fallback;
  }
}

/**
 * Copy an unparseable file to `<file>.bad`; if that exists with other bytes, to `<file>.bad.<timestamp>`.
 * @param {string} resolved
 * @param {string} text what was read
 */
function keepBadCopy(resolved, text) {
  let target = `${resolved}.bad`;
  if (fs.existsSync(target)) {
    try { if (fs.readFileSync(target, 'utf8') === text) return; } catch { /* unreadable: keep another copy */ }
    target = `${resolved}.bad.${Date.now()}`;
  }
  try { fs.copyFileSync(resolved, target, fs.constants.COPYFILE_EXCL); } catch { /* the refusal to overwrite still protects the original */ }
}

/**
 * Write JSON atomically: temp file in the same folder, fsync, rename. Refuses when the file
 * was found corrupt by readJson and has not been acknowledged.
 * @param {string} file
 * @param {unknown} data
 * @param {{ mode?: number, space?: number }} [opts] mode defaults to 0o600 (state files hold secrets and chats)
 */
function writeJsonAtomic(file, data, opts = {}) {
  const resolved = path.resolve(file);
  const mode = opts.mode === undefined ? 0o600 : opts.mode;
  if (corrupt.has(resolved)) {
    throw fileError(`Refusing to overwrite ${resolved}: it could not be parsed (a .bad copy was kept)`, 'EJSON_CORRUPT', resolved);
  }
  const json = JSON.stringify(data, null, opts.space === undefined ? 2 : opts.space);
  if (json === undefined) throw fileError('Value is not JSON serialisable', 'EJSON_VALUE', resolved);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${Date.now()}.${counter++}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeFileSync(fd, json);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, resolved);
    // The mode argument of open only applies when a file is created; make it true for the result.
    try { fs.chmodSync(resolved, mode); } catch { /* not supported on this filesystem */ }
    fsyncDir(dir);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    try { fs.unlinkSync(tmp); } catch { /* temp file never created or already renamed */ }
    throw e;
  }
}

/** Best effort: make the rename itself durable. Not available on every platform. @param {string} dir */
function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* e.g. Windows */ }
}

/** @param {string} file */
function isCorrupt(file) { return corrupt.has(path.resolve(file)); }

/** Allow writeJsonAtomic to replace a file that was found corrupt (the .bad copy stays). @param {string} file */
function acknowledgeCorrupt(file) { corrupt.delete(path.resolve(file)); }

module.exports = { readJson, writeJsonAtomic, isCorrupt, acknowledgeCorrupt };

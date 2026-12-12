'use strict';

// ─── Ids and paths that cannot escape ────────────────────────────────────────
// Project ids, chat ids and session ids become file names (`<root>/<id>.json`, `rm -r <root>/<id>`).
// An id like `..` or `..%2f..%2fvictim` therefore reaches files outside the folder (bugs V-05,
// V-06, V-07). Validate every id with assertSafeId and check the final path with assertInside.
//
// Nothing in server/ uses this yet; later slices wire it in.

const fs = require('fs');
const path = require('path');

const ID_PATTERN = /^[a-z0-9-]{1,64}$/;

/** @param {unknown} id @returns {boolean} */
function isSafeId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

/**
 * @param {string} message
 * @param {string} code
 * @returns {Error & { status: number, code: string }}
 */
function badRequest(message, code) {
  return Object.assign(new Error(message), { status: 400, code });
}

/**
 * Return the id when it is a safe id, else throw an error with status 400 (code BAD_ID).
 * @param {unknown} id
 * @param {string} [label]
 * @returns {string}
 */
function assertSafeId(id, label = 'id') {
  if (!isSafeId(id)) throw badRequest(`Invalid ${label}`, 'BAD_ID');
  return /** @type {string} */ (id);
}

/**
 * True when `target` is `root` or lies below it. Pure string check on resolved paths; does not
 * follow symlinks (see isInsideReal for that).
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function isInside(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  return full === base || full.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/**
 * Return the resolved target when it is inside root, else throw an error with status 403 (code OUTSIDE_ROOT).
 * @param {string} root
 * @param {string} target
 * @returns {string}
 */
function assertInside(root, target) {
  if (!isInside(root, target)) {
    throw Object.assign(new Error('Path is outside its folder'), { status: 403, code: 'OUTSIDE_ROOT' });
  }
  return path.resolve(target);
}

/**
 * Resolve `parts` under `root` and assert the result stays inside it.
 * @param {string} root
 * @param {...string} parts
 * @returns {string}
 */
function resolveInside(root, ...parts) {
  return assertInside(root, path.resolve(root, ...parts));
}

/**
 * Like isInside, but follows symlinks: the deepest existing ancestor of `target` is realpath'd
 * and compared with the real root (bug V-33: a link inside a project that points outside it).
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function isInsideReal(root, target) {
  if (!isInside(root, target)) return false;
  let realRoot;
  try { realRoot = fs.realpathSync(root); } catch { return false; }
  let probe = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(probe);
      return isInside(realRoot, path.join(real, ...tail));
    } catch {
      // A dangling link cannot be resolved, but its target may be outside the root.
      try { if (fs.lstatSync(probe).isSymbolicLink()) return false; } catch { /* not a link, or missing */ }
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

module.exports = { ID_PATTERN, isSafeId, assertSafeId, isInside, assertInside, resolveInside, isInsideReal };

'use strict';

// ─── The folder a person typed, pasted or picked ─────────────────────────────
// People paste folder paths in many shapes: quoted (Windows "Copy as path"), with a `~`, as a
// file:// address, or escaped the way a terminal shows it (My\ App). All of them name one
// folder, so all of them must open it, and opening it twice must give one project.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

/** @param {string} message */
const badPath = (message) => Object.assign(new Error(message), { status: 400, code: 'BAD_PATH' });

/**
 * The absolute paths `raw` can mean, the most literal first. Throws BAD_PATH when it is not a
 * full path: a relative one would open a folder inside Swarm's own folder.
 * @param {unknown} raw
 * @param {{ platform?: string, home?: string }} [opts]  for tests: another platform's rules
 * @returns {string[]}
 */
function folderCandidates(raw, { platform = process.platform, home = os.homedir() } = {}) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  let text = typeof raw === 'string' ? raw.trim() : '';
  const quoted = /^(["'])(.*)\1$/s.exec(text);
  if (quoted) text = quoted[2].trim();
  if (!text) throw badPath('folderPath is required');
  if (/^file:\/\//i.test(text)) {
    try { text = fileURLToPath(text, { windows: win }); } catch (e) { throw badPath(`Not a folder on this computer: ${text}`); }
  }
  if (win ? /^~(?=$|[\\/])/.test(text) : /^~(?=$|\/)/.test(text)) text = home + text.slice(1);
  // "D:" alone means the current folder of drive D, not its top.
  if (win && /^[a-z]:$/i.test(text)) text += '\\';
  const forms = [text];
  // A path copied from a terminal: My\ App\ \(v2\). On Windows a backslash is the separator.
  if (!win && text.includes('\\')) forms.push(text.replace(/\\(.)/gs, '$1'));
  if (!p.isAbsolute(text)) {
    throw badPath(`Enter the full path of the folder, for example ${win ? 'C:\\Users\\you\\code\\my-app' : '/Users/you/code/my-app'}`);
  }
  return forms.map((f) => p.resolve(f));
}

/** The folder on disk behind a path: links followed and, where the disk ignores case, its real spelling. */
function realFolder(dir) {
  try { return fs.realpathSync.native(dir); } catch (e) { return null; }
}

/**
 * The existing folder `raw` names, or an error with code BAD_PATH, NO_DIR, NOT_DIR or NO_ACCESS.
 * @param {unknown} raw
 * @returns {string}
 */
function resolveFolder(raw) {
  const forms = folderCandidates(raw);
  const dir = forms.find((f) => fs.existsSync(f)) || forms[0];
  let stat;
  try { stat = fs.statSync(dir); } catch (e) {
    throw Object.assign(new Error(e.code === 'ENOENT' ? `Folder not found: ${dir}` : folderError(e, dir)), { status: 400, code: e.code === 'ENOENT' ? 'NO_DIR' : 'NO_ACCESS' });
  }
  if (!stat.isDirectory()) throw Object.assign(new Error(`That is a file, not a folder: ${dir}`), { status: 400, code: 'NOT_DIR' });
  try { fs.opendirSync(dir).closeSync(); } catch (e) {
    throw Object.assign(new Error(folderError(e, dir)), { status: 400, code: 'NO_ACCESS' });
  }
  // Typed in another letter case: keep the spelling on disk. A link keeps the name the person chose.
  const real = realFolder(dir);
  return real && real.toLowerCase() === dir.toLowerCase() ? real : dir;
}

/**
 * Why a folder could not be read, in words a person can act on.
 * @param {any} err
 * @param {string} [dir]
 */
function folderError(err, dir) {
  const name = dir ? ` ${dir}` : ' this folder';
  if (err.code === 'ENOENT') return `The folder was moved, renamed or deleted:${name}`;
  if (err.code === 'ENOTDIR') return 'That is a file, not a folder.';
  if (err.code === 'EPERM' && process.platform === 'darwin') {
    return `macOS does not let Swarm read${name}. Allow it in System Settings → Privacy & Security → Files and Folders, then try again.`;
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') return `No permission to read${name}.`;
  return `Could not read${name} (${err.code || err.message}).`;
}

module.exports = { folderCandidates, resolveFolder, realFolder, folderError };

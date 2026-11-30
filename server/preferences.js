'use strict';

// ─── Preferences ─────────────────────────────────────────────────────────────
// How the workbench looks and behaves: the color theme, text sizes, and editor, terminal
// and explorer options (Settings → Appearance and Settings → Editor & files). They are kept
// in the data folder rather than only in the page's local storage, so the desktop app, a
// browser tab and a reinstall all see the same choices. Resource limits are separate
// (server/settings.js): those change how the server runs, these only change the page.
//
// Every value is checked against SCHEMA, so a bad request or a hand-edited file can never
// put something unexpected in front of the page; anything unknown is dropped.

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const FILE = () => paths.state('preferences.json');

const THEME_ID = /^[a-z0-9][a-z0-9._-]{0,160}$/;
const oneOf = (...values) => (v) => values.includes(v);
const num = (min, max) => (v) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const bool = (v) => typeof v === 'boolean';
const themeId = (v) => typeof v === 'string' && THEME_ID.test(v);

const SCHEMA = {
  appearance: {
    followSystem: [true, bool],          // light or dark theme with the system's appearance
    theme: ['swarm-dark', themeId],      // used when followSystem is off
    lightTheme: ['swarm-light', themeId],
    darkTheme: ['swarm-dark', themeId],
    chatFontSize: [14, num(12, 20)],
    reduceMotion: [false, bool],
  },
  editor: {
    fontSize: [12.5, num(10, 24)],
    fontFamily: ['system', oneOf('system', 'jetbrains', 'fira', 'cascadia', 'source', 'menlo')],
    tabSize: [2, oneOf(2, 4, 8)],
    insertSpaces: [true, bool],
    wordWrap: [false, bool],
    lineNumbers: [true, bool],
    highlightActiveLine: [true, bool],
    autoSave: ['off', oneOf('off', 'afterDelay', 'onFocusChange')],
  },
  terminal: {
    fontSize: [12.5, num(10, 24)],
    cursorBlink: [true, bool],
  },
  explorer: {
    showHidden: [true, bool],
    showIgnored: [true, bool],
    showDetails: [false, bool],
  },
};

function defaults() {
  const out = {};
  for (const [group, fields] of Object.entries(SCHEMA)) {
    out[group] = {};
    for (const [k, [d]] of Object.entries(fields)) out[group][k] = d;
  }
  return out;
}

/** Keep only known groups and fields with valid values, on top of `base`. */
function merge(base, patch) {
  const out = JSON.parse(JSON.stringify(base));
  if (!patch || typeof patch !== 'object') return out;
  for (const [group, fields] of Object.entries(SCHEMA)) {
    const p = patch[group];
    if (!p || typeof p !== 'object') continue;
    for (const [k, [, valid]] of Object.entries(fields)) {
      if (k in p && valid(p[k])) out[group][k] = p[k];
    }
  }
  return out;
}

function read() {
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch (e) { /* first run */ }
  return merge(defaults(), saved);
}

/** Apply a partial update ({ editor: { fontSize: 14 } }) and save. Returns the result. */
function update(patch) {
  const next = merge(read(), patch);
  paths.ensureDir(path.dirname(FILE()), 0o700);
  fs.writeFileSync(`${FILE()}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(`${FILE()}.tmp`, FILE());
  return next;
}

function reset() {
  try { fs.unlinkSync(FILE()); } catch (e) { /* nothing saved */ }
  return read();
}

module.exports = { read, update, reset, defaults, merge, SCHEMA };

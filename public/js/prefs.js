// ─── Preferences ─────────────────────────────────────────────────────────────
// Theme, text sizes, editor, terminal and explorer options. The server keeps them
// (server/preferences.js, /api/preferences) so the desktop app and a browser agree; a
// copy in local storage lets the page start with the right theme before the request
// returns. Every change is applied at once and saved a moment later.

import { api, emit } from './api.js';
import { storage } from './ui.js';

// Mirrors server/preferences.js, for the first start and when the server is unreachable.
const FALLBACK = {
  appearance: { followSystem: true, theme: 'swarm-dark', lightTheme: 'swarm-light', darkTheme: 'swarm-dark', chatFontSize: 14, reduceMotion: false },
  editor: { fontSize: 12.5, fontFamily: 'system', tabSize: 2, insertSpaces: true, wordWrap: false, lineNumbers: true, highlightActiveLine: true, autoSave: 'off' },
  terminal: { fontSize: 12.5, cursorBlink: true },
  explorer: { showHidden: true, showIgnored: true, showDetails: false },
};

const fill = (p) => Object.fromEntries(Object.entries(FALLBACK).map(([g, d]) => [g, { ...d, ...((p && p[g]) || {}) }]));

let prefs = fill(storage.get('prefsCache', null));
let defaults = FALLBACK;
let pending = {};
let timer = null;

export const getPrefs = () => prefs;
export const pref = (group, key) => prefs[group][key];
export const prefDefaults = () => defaults;

export async function loadPrefs() {
  try {
    const d = await api('/api/preferences');
    prefs = fill(d.preferences);
    defaults = fill(d.defaults);
  } catch (e) { /* offline: keep the cached copy */ }
  // Before preferences, the title-bar button stored a fixed light or dark choice here.
  const legacy = storage.get('theme', null);
  if (legacy === 'light' || legacy === 'dark') {
    storage.set('theme', null);
    setPrefs({ appearance: { followSystem: false, theme: `swarm-${legacy}` } });
    return prefs;
  }
  storage.set('prefsCache', prefs);
  emit('prefs-changed', { prefs });
  return prefs;
}

/** Change several preferences: setPrefs({ editor: { fontSize: 14 } }). */
export function setPrefs(patch) {
  for (const [group, fields] of Object.entries(patch)) {
    prefs[group] = { ...prefs[group], ...fields };
    pending[group] = { ...(pending[group] || {}), ...fields };
  }
  storage.set('prefsCache', prefs);
  emit('prefs-changed', { prefs, groups: Object.keys(patch) });
  clearTimeout(timer);
  timer = setTimeout(flush, 250);
}

export const setPref = (group, key, value) => setPrefs({ [group]: { [key]: value } });

async function flush() {
  const body = pending;
  pending = {};
  try {
    const d = await api('/api/preferences', { method: 'PUT', body });
    prefs = fill(d.preferences);
    storage.set('prefsCache', prefs);
  } catch (e) { /* kept locally; saved with the next change */ pending = { ...body, ...pending }; }
}

export async function resetPrefs(group = null) {
  if (group) return setPrefs({ [group]: { ...defaults[group] } });
  try { prefs = fill((await api('/api/preferences/reset', { method: 'POST', body: {} })).preferences); } catch (e) { prefs = fill(null); }
  storage.set('prefsCache', prefs);
  emit('prefs-changed', { prefs });
  return prefs;
}

// Editor fonts people commonly install. Only installed ones take effect; the stack falls
// back to the system's monospaced font.
const MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';
export const EDITOR_FONTS = {
  system: { label: 'System monospace', stack: MONO },
  jetbrains: { label: 'JetBrains Mono', family: 'JetBrains Mono', stack: `"JetBrains Mono", ${MONO}` },
  fira: { label: 'Fira Code', family: 'Fira Code', stack: `"Fira Code", ${MONO}` },
  cascadia: { label: 'Cascadia Code', family: 'Cascadia Code', stack: `"Cascadia Code", ${MONO}` },
  source: { label: 'Source Code Pro', family: 'Source Code Pro', stack: `"Source Code Pro", ${MONO}` },
  menlo: { label: 'Menlo', family: 'Menlo', stack: `Menlo, ${MONO}` },
};

/** Is a font installed? Compares its width with the generic fallback's. */
export function fontInstalled(family) {
  if (!family) return true;
  const c = document.createElement('canvas').getContext('2d');
  const sample = 'mmmmmmmmmlli10OO';
  c.font = '20px monospace';
  const base = c.measureText(sample).width;
  c.font = `20px "${family}", monospace`;
  const w = c.measureText(sample).width;
  c.font = '20px serif';
  const serif = c.measureText(sample).width;
  c.font = `20px "${family}", serif`;
  return w !== base || c.measureText(sample).width !== serif;
}

/** Text sizes and fonts that are plain CSS: set as variables on the root element. */
export function applyPrefsCss() {
  const root = document.documentElement.style;
  root.setProperty('--chat-fs', `${prefs.appearance.chatFontSize}px`);
  root.setProperty('--editor-fs', `${prefs.editor.fontSize}px`);
  root.setProperty('--editor-font', (EDITOR_FONTS[prefs.editor.fontFamily] || EDITOR_FONTS.system).stack);
  document.documentElement.classList.toggle('reduce-motion', !!prefs.appearance.reduceMotion);
}

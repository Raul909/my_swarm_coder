// ─── Terminal panel ──────────────────────────────────────────────────────────
// Real shells (node-pty on the server) rendered by xterm.js. Rendering uses the WebGL
// addon — on Apple Silicon that is the GPU, through Metal under the browser's ANGLE
// layer — and falls back to the DOM renderer if a WebGL context is unavailable or lost.
// Terminals outlive the page: a reload reattaches and replays recent output.

import { api, state, on } from './api.js';
import { $, h, icon, toast, menu, confirmDialog } from './ui.js';
import { setPanel, panelVisible } from './layout.js';
import { currentThemeDef, terminalTheme } from './themes.js';
import { getPrefs, EDITOR_FONTS } from './prefs.js';

const terms = new Map();   // id → { id, title, term, fit, ws, el, tab, exited }
let active = null;

// The terminal follows the color theme (Settings → Appearance) and the terminal
// preferences (Settings → Editor & files); its font is the editor's.
const themeFor = () => terminalTheme(currentThemeDef());
const termFont = () => (EDITOR_FONTS[getPrefs().editor.fontFamily] || EDITOR_FONTS.system).stack;

function wsUrl(id) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/terminal/${id}`;
}

function attach(t) {
  const ws = new WebSocket(wsUrl(t.id));
  t.ws = ws;
  ws.onopen = () => {
    t.retries = 0;
    sendSize(t);
  };
  ws.onmessage = (e) => {
    const s = typeof e.data === 'string' ? e.data : '';
    const k = s[0];
    if (k === 'o' || k === 'r') { t.term.write(s.slice(1)); typeWhenQuiet(t); }
    else if (k === 'x') {
      let code = null;
      try { code = JSON.parse(s.slice(1)).exit; } catch (err) { /* malformed */ }
      t.exited = true;
      t.term.write(`\r\n\x1b[2m[process exited${code != null ? ` with code ${code}` : ''} — press any key to close]\x1b[0m\r\n`);
      paintTabs();
    }
  };
  ws.onclose = (e) => {
    if (t.closing || t.exited) return;
    if (e.code === 4404 || e.code === 1008) { t.exited = true; t.term.write('\r\n\x1b[2m[terminal ended]\x1b[0m\r\n'); paintTabs(); return; }
    // Server restarting or network blip: reattach with backoff; the server replays output.
    t.retries = (t.retries || 0) + 1;
    if (t.retries > 8) { t.term.write('\r\n\x1b[31m[disconnected]\x1b[0m\r\n'); return; }
    setTimeout(() => { if (terms.has(t.id)) attach(t); }, Math.min(8000, 400 * 2 ** t.retries));
  };
}

/**
 * A command this app offers (installing an agent) is typed for the person, who presses Enter:
 * once the shell has said what it says at the start, and never with a line break in it.
 */
function typeWhenQuiet(t) {
  if (!t.typed) return;
  clearTimeout(t.typing);
  t.typing = setTimeout(() => {
    if (!t.typed || !t.ws || t.ws.readyState !== 1) return;
    t.ws.send(`i${t.typed}`);
    t.typed = null;
  }, 300);
}

// Keep the GPU renderer only while it renders at the display's pixel density. Some
// WebGL stacks size the framebuffer at 1x under a 2x glyph atlas after a resize —
// double-size, clipped text on a Retina screen — so every fit is checked, and the
// terminal falls back to the DOM renderer for good if the numbers stop adding up.
function verifyRenderer(t) {
  if (!t.webgl) return;
  const c = [...t.el.querySelectorAll('canvas')].find((x) => !x.className && parseFloat(x.style.width) > 0);
  if (!c) return;
  const want = Math.round(parseFloat(c.style.width) * window.devicePixelRatio);
  if (Math.abs(c.width - want) > 2) {
    try { t.webgl.dispose(); } catch (e) { /* already gone */ }
    t.webgl = null;
    t.renderer = 'dom';
    try { t.fit.fit(); } catch (e) { /* hidden */ }
  }
}

function refitTerm(t) {
  try { t.fit.fit(); } catch (e) { return; }
  requestAnimationFrame(() => requestAnimationFrame(() => verifyRenderer(t)));
}

function sendSize(t) {
  if (t.ws && t.ws.readyState === 1) t.ws.send(`s${t.term.cols},${t.term.rows}`);
}

function mount(info, { attachNow = true } = {}) {
  if (!window.Terminal) { toast('Terminal library failed to load', 'crit'); return null; }
  // xterm measures its character cell when it opens; inside a hidden element that
  // measures 0×0 and the terminal stays blank. Show this terminal before opening it.
  for (const other of terms.values()) other.el.hidden = true;
  const el = h('div', { class: 'term' });
  $('#term-host').append(el);
  $('#term-empty').hidden = true;
  const term = new window.Terminal({
    fontFamily: termFont(),
    fontSize: getPrefs().terminal.fontSize, lineHeight: 1.2, cursorBlink: getPrefs().terminal.cursorBlink,
    allowProposedApi: true, scrollback: 5000, macOptionIsMeta: true, theme: themeFor(),
  });
  const fit = new window.FitAddon.FitAddon();
  let webgl = null;
  term.loadAddon(fit);
  if (window.WebLinksAddon) term.loadAddon(new window.WebLinksAddon.WebLinksAddon((e, uri) => window.open(uri, '_blank', 'noopener')));
  term.open(el);
  try {
    if (window.WebglAddon) {
      const gl = new window.WebglAddon.WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      term.loadAddon(gl);
      webgl = gl;
    }
  } catch (e) { /* DOM renderer it is */ }
  try { fit.fit(); } catch (e) { /* panel not laid out yet — the ResizeObserver refits */ }
  const t = { id: info.id, title: info.title, profile: info.profile, term, fit, el, exited: !!info.exited, ws: null, webgl, renderer: webgl ? 'webgl' : 'dom' };
  term.onData((d) => {
    if (t.exited) { close(t.id); return; }
    if (t.ws && t.ws.readyState === 1) t.ws.send(`i${d}`);
  });
  term.onResize(() => sendSize(t));
  if (attachNow) {
    terms.set(t.id, t);
    attach(t);
  }
  return t;
}

function activate(id) {
  active = id;
  for (const t of terms.values()) t.el.hidden = t.id !== id;
  $('#term-empty').hidden = terms.size > 0;
  paintTabs();
  const t = terms.get(id);
  if (t) requestAnimationFrame(() => { refitTerm(t); t.term.focus(); });
}

function paintTabs() {
  $('#term-tabs').replaceChildren(...[...terms.values()].map((t) => {
    const x = h('span', { class: 'x', role: 'button', title: 'Close', 'aria-label': `Close ${t.title}` }, icon('x', 'sm'));
    x.addEventListener('click', (e) => { e.stopPropagation(); closeAsked(t); });
    const tab = h('button', { class: `tab ${t.id === active ? 'on' : ''}`, title: t.title },
      icon(t.profile === 'shell' ? 'terminal' : 'bot', 'sm'), h('span', { class: 't' }, t.exited ? `${t.title} (ended)` : t.title), x);
    tab.addEventListener('click', () => activate(t.id));
    return tab;
  }));
  $('#term-empty').hidden = terms.size > 0;
}

/** opts: profile, projectId, cwd, title; resume, accountDir, fromAccountDir for Claude Code; typed: a command to have ready. */
export async function openTerminal(opts = {}) {
  if (!panelVisible()) setPanel(true);
  // Build the view first and measure it, so the shell starts at the panel's real size.
  // A PTY started at a guessed width and resized a moment later makes zsh draw its
  // end-of-line marks (an inverse "%") and re-wrap the first prompt.
  const t = mount({ id: null, title: opts.title || (opts.profile === 'shell' || !opts.profile ? 'zsh' : 'claude'), profile: opts.profile || 'shell' }, { attachNow: false });
  if (!t) return;
  // eslint-disable-next-line no-control-regex -- everything from the first control character on is dropped
  t.typed = String(opts.typed || '').replace(/[\x00-\x1f\x7f][^]*/, '');
  await new Promise((r) => requestAnimationFrame(r));
  let dims = null;
  try { dims = t.fit.proposeDimensions(); } catch (e) { /* not laid out */ }
  try {
    const d = await api('/api/terminals', { method: 'POST', body: {
      profile: opts.profile || 'shell', projectId: opts.projectId === undefined ? state.projectId : opts.projectId, cwd: opts.cwd || null,
      cols: dims && dims.cols ? dims.cols : 100, rows: dims && dims.rows ? dims.rows : 28,
      resume: opts.resume || null, accountDir: opts.accountDir || null, fromAccountDir: opts.fromAccountDir || null, title: opts.title,
    } });
    t.id = d.terminal.id;
    t.title = d.terminal.title;
    terms.set(t.id, t);
    attach(t);
    activate(t.id);
  } catch (e) {
    t.term.dispose();
    t.el.remove();
    paintTabs();
    toast(`Could not open a terminal: ${e.message}`, 'crit');
  }
}

/** The tab's x: a terminal whose process is still running is closed only after the user agrees. */
async function closeAsked(t) {
  if (!t.exited && !(await confirmDialog('Close this terminal?', `"${t.title}" is still running. Closing it ends the shell and anything running in it.`, { confirm: 'Close terminal', danger: true }))) return;
  if (terms.has(t.id)) close(t.id);
}

async function close(id) {
  const t = terms.get(id);
  if (!t) return;
  t.closing = true;
  try { t.ws && t.ws.close(); } catch (e) { /* gone */ }
  api(`/api/terminals/${id}`, { method: 'DELETE' }).catch(() => {});
  t.term.dispose();
  t.el.remove();
  terms.delete(id);
  if (active === id) {
    const next = [...terms.keys()].pop();
    if (next) activate(next); else { active = null; paintTabs(); }
  } else paintTabs();
}

/** Reattach to terminals that survived a page reload. */
async function restore() {
  try {
    const d = await api('/api/terminals');
    if (!d.backend || !d.backend.ok) return;
    for (const info of d.terminals || []) mount(info);
    if (terms.size) activate([...terms.keys()].pop());
  } catch (e) { /* remote device: terminal not offered */ }
}

// Read-only hook for automated UI checks: the text currently on a terminal's screen.
window.__swarmTerminalRenderer = () => [...terms.values()].map((t) => t.renderer || 'pending');
window.__swarmTerminalText = () => [...terms.values()].map((t) => {
  const b = t.term.buffer.active; const out = [];
  for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) out.push(l.translateToString(true)); }
  return out.join('\n');
}).join('\n---\n');

export function initTerminal() {
  $('#btn-term-new').addEventListener('click', () => openTerminal({ profile: 'shell' }));
  $('#btn-term-claude').addEventListener('click', (e) => {
    const accts = (state.claude && state.claude.accounts) || [];
    if (accts.length < 2) return openTerminal({ profile: 'claude', title: 'claude', accountDir: state.claude && state.claude.defaultAccount });
    menu(e.currentTarget, [{ header: 'Claude Code on…' }, ...accts.map((a) => ({ label: a.label, icon: 'bot', onclick: () => openTerminal({ profile: 'claude', accountDir: a.dir, title: `claude · ${a.label}` }) }))]);
  });
  $('#btn-term-hide').addEventListener('click', () => setPanel(false));
  $('#btn-term-max').addEventListener('click', () => {
    const p = $('#panel');
    p.classList.toggle('max');
    $('#btn-term-max').replaceChildren(icon(p.classList.contains('max') ? 'minimize' : 'maximize', 'sm'));
    refit();
  });
  const refit = () => { const t = terms.get(active); if (t && !t.el.hidden) refitTerm(t); };
  new ResizeObserver(() => requestAnimationFrame(refit)).observe($('#term-host'));
  on('toggle-terminal', (force) => {
    const show = force === true ? true : !panelVisible();
    setPanel(show);
    if (show && terms.size === 0) openTerminal({ profile: 'shell' });
    else if (show) activate(active || [...terms.keys()].pop());
  });
  on('terminal-open', (opts) => openTerminal(opts));
  on('theme-changed', () => { for (const t of terms.values()) t.term.options.theme = themeFor(); });
  on('prefs-changed', ({ groups } = {}) => {
    if (groups && !groups.includes('terminal') && !groups.includes('editor')) return;
    const { fontSize, cursorBlink } = getPrefs().terminal;
    for (const t of terms.values()) {
      if (t.term.options.fontSize !== fontSize) t.term.options.fontSize = fontSize;
      if (t.term.options.fontFamily !== termFont()) t.term.options.fontFamily = termFont();
      t.term.options.cursorBlink = cursorBlink;
    }
    refit();
  });
  restore();
}

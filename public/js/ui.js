// ─── UI helpers ──────────────────────────────────────────────────────────────
// Every string that came from a model, a provider or a file goes in through
// textContent or DOMPurify — this page can open a shell, so an injected <img onerror>
// in a model reply would be remote code execution, not a cosmetic bug.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Element builder: h('div', { class: 'x', onclick }, 'text', child) — children are text-safe. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const SVG = 'http://www.w3.org/2000/svg';
export function icon(name, cls = '') {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', `ico ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  return el;
}

// ── Formatting ───────────────────────────────────────────────────────────────
export const fmtInt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '—');
export function fmtNum(n) {
  if (!Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}
export function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}
export function fmtUsd(v) {
  if (!Number.isFinite(v) || v === 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(v < 10 ? 3 : 2)}`;
}
export const fmtPct = (f, digits = 0) => (Number.isFinite(f) ? `${(f * 100).toFixed(digits)}%` : '—');
export function fmtAgo(t) {
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
export const plural = (n, word) => `${fmtInt(n)} ${word}${n === 1 ? '' : 's'}`;

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// ── Markdown ─────────────────────────────────────────────────────────────────
let markedReady = false;
function ensureMarked() {
  if (markedReady || !window.marked) return;
  window.marked.setOptions({ gfm: true, breaks: true });
  markedReady = true;
}

export function renderMarkdown(text) {
  ensureMarked();
  const raw = window.marked ? window.marked.parse(String(text || '')) : escapeHtml(text).replace(/\n/g, '<br>');
  const clean = window.DOMPurify ? window.DOMPurify.sanitize(raw, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'input', 'video', 'audio', 'source', 'track'], FORBID_ATTR: ['style', 'srcset', 'poster'] }) : escapeHtml(text);
  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  for (const a of tpl.content.querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  for (const img of tpl.content.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (!isRemoteUrl(src)) continue;
    // A model reply must not make the browser fetch from a third party on its own (tracking pixel, leaked data in the URL).
    img.replaceWith(blockedImage(src, img.getAttribute('alt') || ''));
  }
  return tpl.content;
}

/** True when loading `src` would contact another origin. Data and blob images, and same-origin paths, are local. */
export function isRemoteUrl(src, base = typeof location === 'undefined' ? 'http://localhost/' : location.href) {
  const s = String(src || '').trim();
  if (!s || /^(data:image\/|blob:)/i.test(s)) return false;
  try {
    const u = new URL(s, base);
    return u.origin !== new URL(base).origin;
  } catch (e) { return true; }
}

/**
 * Stands in for a remote image. The page CSP (img-src 'self' data: blob:) never lets this page fetch it,
 * so a click opens the image in its own tab, without opener or referrer. Only http and https open.
 */
function blockedImage(src, alt) {
  let host = src;
  let url = null;
  try { url = new URL(src, location.href); host = url.host; } catch (e) { /* show the raw value */ }
  const ok = !!url && (url.protocol === 'http:' || url.protocol === 'https:');
  const b = h('button', { class: 'btn sm img-blocked', type: 'button', title: ok ? `Open ${url.href} in a new tab` : `Not opened: ${src}`, disabled: !ok },
    `Image blocked (${host}).${ok ? ' Click to open in a new tab' : ''}${alt ? `: ${alt}` : ''}`);
  if (ok) b.addEventListener('click', () => { window.open(url.href, '_blank', 'noopener,noreferrer'); });
  return b;
}

/** Copy text. Browsers give the clipboard only to https and to this computer: from a phone it takes the older way. */
export async function copyText(text) {
  if (navigator.clipboard) { await navigator.clipboard.writeText(text); return; }
  const box = h('textarea', { readonly: true, style: { position: 'fixed', top: 0, opacity: 0 } });
  box.value = text;
  document.body.append(box);
  box.select();
  const done = document.execCommand('copy');
  box.remove();
  if (!done) throw new Error('The browser did not copy it.');
}

/** Highlight code blocks and give each a header with its language and a copy button. */
export function decorateCode(root) {
  for (const pre of root.querySelectorAll('pre')) {
    if (pre.dataset.decorated) continue;
    pre.dataset.decorated = '1';
    const code = pre.querySelector('code');
    if (!code) continue;
    const lang = ((code.className.match(/language-([\w+#-]+)/) || [])[1] || '').toLowerCase();
    if (window.hljs) {
      try {
        if (lang && window.hljs.getLanguage(lang)) window.hljs.highlightElement(code);
        else if (code.textContent.length < 20000) window.hljs.highlightElement(code);
      } catch (e) { /* plain text is fine */ }
    }
    const copy = h('button', { class: 'icon-btn sm', title: 'Copy code', 'aria-label': 'Copy code' }, icon('copy', 'sm'));
    copy.addEventListener('click', async () => {
      try {
        await copyText(code.textContent);
        copy.replaceChildren(icon('check', 'sm'));
        setTimeout(() => copy.replaceChildren(icon('copy', 'sm')), 1500);
      } catch (e) { toast('Copy failed — select the text instead', 'warn'); }
    });
    pre.prepend(h('div', { class: 'code-head' }, h('span', { class: 'lang' }, lang || 'code'), copy));
  }
}

export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Toasts, dialogs, menus ───────────────────────────────────────────────────
export function toast(message, kind = 'info', ms = 3800) {
  const host = $('#toasts');
  if (!host) return;
  const name = kind === 'good' ? 'check' : kind === 'crit' ? 'alert' : kind === 'warn' ? 'alert' : 'info';
  const el = h('div', { class: `toast ${kind}`, role: 'status' }, icon(name), h('div', {}, message));
  host.append(el);
  setTimeout(() => el.remove(), ms);
}

/** Modal dialog. Resolves with the value of the clicked action, or null on dismiss. */
export function dialog({ title, body, actions = [{ label: 'OK', value: true, primary: true }], wide = false, onMount }) {
  return new Promise((resolve) => {
    const close = (v) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } };
    const foot = h('div', { class: 'modal-foot' }, actions.map((a) => {
      const b = h('button', { class: `btn ${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}`, type: a.submit ? 'submit' : 'button' }, a.label);
      if (!a.submit) b.addEventListener('click', () => close(typeof a.value === 'function' ? a.value() : a.value));
      return b;
    }));
    const content = typeof body === 'string' ? h('p', { class: 'modal-desc' }, body) : body;
    const form = h('form', { class: 'modal-body' }, content, foot);
    const modal = h('div', { class: `modal ${wide ? 'modal-wide' : ''}`, role: 'dialog', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h3', {}, title), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onclick: () => close(null) }, icon('x'))),
      form);
    const overlay = h('div', { class: 'modal-overlay' }, modal);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(null); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submit = actions.find((a) => a.submit);
      if (!submit) return;
      const v = typeof submit.value === 'function' ? await submit.value() : submit.value;
      if (v !== undefined) close(v);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
    if (onMount) onMount(modal, close);
    const first = modal.querySelector('input, textarea, select');
    (first || foot.querySelector('.primary') || foot.lastChild)?.focus();
  });
}

export async function confirmDialog(title, message, { confirm = 'Continue', danger = false } = {}) {
  return !!(await dialog({ title, body: message, actions: [{ label: 'Cancel', value: false }, { label: confirm, value: true, primary: !danger, danger }] }));
}

export async function promptDialog(title, { label = '', value = '', placeholder = '', confirm = 'OK', hint = '' } = {}) {
  const input = h('input', { class: 'field', value, placeholder, autocomplete: 'off', spellcheck: 'false' });
  const body = h('div', {}, label ? h('label', { class: 'label' }, label) : null, input, hint ? h('p', { class: 'hint' }, hint) : null);
  const out = await dialog({ title, body, actions: [{ label: 'Cancel', value: null }, { label: confirm, primary: true, submit: true, value: () => input.value.trim() || undefined }] });
  return out || null;
}

let openMenu = null;
/** Context menu anchored to an element. items: [{ label, icon, onclick, danger, hint } | 'sep' | { header }] */
export function menu(anchor, items, { onclose } = {}) {
  if (openMenu) openMenu();
  const el = h('div', { class: 'menu', role: 'menu' }, items.map((it) => {
    if (it === 'sep') return h('div', { class: 'sep' });
    if (it.header) return h('div', { class: 'mh' }, it.header);
    return h('button', { class: `mi ${it.danger ? 'danger' : ''}`, role: 'menuitem', title: it.hint, onclick: () => { close(); it.onclick(); } },
      it.icon ? icon(it.icon, 'sm') : null, it.label);
  }));
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth; const hgt = el.offsetHeight;
  el.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left))}px`;
  el.style.top = `${r.bottom + hgt + 8 > window.innerHeight ? Math.max(8, r.top - hgt - 4) : r.bottom + 4}px`;
  const onDoc = (e) => { if (!el.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  function close() {
    el.remove(); document.removeEventListener('mousedown', onDoc, true); document.removeEventListener('keydown', onKey, true); openMenu = null;
    if (onclose) onclose();
  }
  setTimeout(() => { document.addEventListener('mousedown', onDoc, true); document.addEventListener('keydown', onKey, true); });
  openMenu = close;
  el.querySelector('.mi')?.focus();
  return close;
}

/** A floating tooltip that follows the pointer; content built with h(). */
export function tooltip() {
  const el = h('div', { class: 'tooltip', hidden: true });
  document.body.append(el);
  return {
    show(x, y, content) {
      el.replaceChildren(...[].concat(content));
      el.hidden = false;
      const w = el.offsetWidth; const hh = el.offsetHeight;
      el.style.left = `${Math.min(window.innerWidth - w - 8, x + 14)}px`;
      el.style.top = `${Math.max(8, Math.min(window.innerHeight - hh - 8, y - hh - 10))}px`;
    },
    hide() { el.hidden = true; },
    destroy() { el.remove(); },
  };
}

/** Grow a textarea with its content, up to max px. */
export function autosize(ta, max = 240) {
  const fit = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(max, ta.scrollHeight)}px`; };
  ta.addEventListener('input', fit);
  return fit;
}

/** Keep a scroller pinned to the bottom unless the user scrolled up to read. */
export function stickToBottom(scroller) {
  let pinned = true;
  let top = 0;
  const end = () => { scroller.scrollTop = scroller.scrollHeight; top = scroller.scrollTop; };
  const follow = () => { if (pinned) end(); };
  scroller.addEventListener('scroll', () => {
    const now = scroller.scrollTop;
    // Only moving up is leaving the end. The end also moves away by itself, when the terminal or a file opens beside the chat.
    pinned = scroller.scrollHeight - now - scroller.clientHeight < 80 || (pinned && now >= top);
    top = now;
  }, { passive: true });
  new ResizeObserver(follow).observe(scroller);
  return { follow, force() { pinned = true; end(); } };
}

export const storage = {
  get(k, d = null) { try { const v = localStorage.getItem(`swarm.${k}`); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(`swarm.${k}`, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};

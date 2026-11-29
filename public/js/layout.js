// ─── Workbench layout ────────────────────────────────────────────────────────
// Four pages, named in the sidebar: Chat, Files, Usage, Settings.
//
//   Chat      the conversation takes the whole stage.
//   Files     the explorer replaces the conversation list; open files appear as tabs
//             with the conversation beside them.
//   Usage     the dashboard, full width.
//   Settings  keys, accounts, agents, skills, tools and resources, full width.
//   (Tools)   an app from Settings → Tools, with the conversation beside it.
//
// This replaced an icon-only activity bar whose five icons each changed a different
// part of the screen (side panel, center tabs or the assistant's own tabs), so the
// same click did different things depending on what was already open.

import { $, $$, h, icon, storage } from './ui.js';
import { emit, on } from './api.js';

const root = document.documentElement;
const tabs = [];          // file tabs: { id, title, icon, onActivate, onClose, dirty, kind }
let activeTab = null;
let page = 'chat';
const mobile = window.matchMedia('(max-width: 760px)');

const FULL_PAGES = { usage: '#view-usage', settings: '#view-settings' };

// ── Theme ────────────────────────────────────────────────────────────────────
export function initTheme() {
  const saved = storage.get('theme', null);
  if (saved) root.dataset.theme = saved;
  paintTheme();
  $('#btn-theme').addEventListener('click', () => {
    root.dataset.theme = currentTheme() === 'light' ? 'dark' : 'light';
    storage.set('theme', root.dataset.theme);
    paintTheme();
    emit('theme-changed', root.dataset.theme);
  });
}

export function currentTheme() {
  return root.dataset.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
}

function paintTheme() {
  const light = currentTheme() === 'light';
  $('#btn-theme').replaceChildren(icon(light ? 'moon' : 'sun'));
  const link = $('#hljs-theme');
  if (link) link.href = `/vendor/hljs/styles/${light ? 'github' : 'github-dark'}.min.css`;
  document.querySelector('meta[name="theme-color"]').content = light ? '#f6f6f3' : '#111110';
}

// ── Pages ────────────────────────────────────────────────────────────────────
export const currentPage = () => page;

/**
 * Show a page. `section` is passed on to the page (e.g. Settings → 'keys').
 * Tools are opened by the tools module through openToolView().
 */
export function setPage(p, { section = null } = {}) {
  page = p;
  for (const b of $$('.sb-nav .nav-item')) b.classList.toggle('on', b.dataset.page === (p === 'tool' ? '' : p));
  // The sidebar list follows the page: the explorer for Files, conversations otherwise.
  for (const v of $$('#sidepanel .sp-view')) v.hidden = v.dataset.sp !== (p === 'files' ? 'files' : 'chat');
  storage.set('page', p === 'tool' ? 'chat' : p);
  paintStage();
  if (FULL_PAGES[p]) emit(`page-${p}`, { section });
  if (mobile.matches) $('#sidepanel').classList.add('collapsed');
  emit('page-changed', p);
}

/** Old destinations ('keys', 'claude', …) map onto the pages that now hold them. */
export function openView(view, opts = {}) {
  if (view === 'keys') return setPage('settings', { section: 'keys' });
  if (view === 'claude') return setPage('settings', { section: 'claude' });
  if (['agents', 'skills', 'tools', 'resources', 'account'].includes(view)) return setPage('settings', { section: view });
  if (['chat', 'files', 'usage', 'settings'].includes(view)) return setPage(view, opts);
  return undefined;
}

/** Which parts of the stage are visible for the current page. */
function paintStage() {
  const center = $('#center');
  const assistant = $('#assistant');
  const full = FULL_PAGES[page];
  const tool = page === 'tool';
  const files = page === 'files' && tabs.length > 0 && !mobile.matches;
  for (const v of $$('#center-body > .center-view')) v.hidden = true;
  if (full) $(full).hidden = false;
  else if (tool) $('#view-tool').hidden = false;
  else if (files) { const t = tabs.find((x) => x.id === activeTab); if (t && t.onActivate) t.onActivate(); }
  const centerShown = !!(full || tool || files);
  center.classList.toggle('empty', !centerShown);
  $('#center-tabs').hidden = !files;
  assistant.hidden = !!full;
  assistant.classList.toggle('full', !centerShown);
  document.querySelector('.resizer[data-resize="assist"]').hidden = !centerShown || !!full;
}

/** Show a tool (an app from Settings → Tools) with the conversation beside it. */
export function openToolView(build) {
  const host = $('#view-tool');
  host.replaceChildren(build());
  setPage('tool');
}

// ── File tabs (Files page) ───────────────────────────────────────────────────
export function openTab(tab) {
  let t = tabs.find((x) => x.id === tab.id);
  if (!t) { t = { ...tab }; tabs.push(t); }
  activeTab = t.id;
  renderTabs();
  if (page !== 'files') setPage('files');
  else paintStage();
  emit('tab-activated', t);
  return t;
}

export function activateTab(id) {
  const t = tabs.find((x) => x.id === id);
  if (!t) return;
  activeTab = id;
  renderTabs();
  paintStage();
  emit('tab-activated', t);
}

export async function closeTab(id) {
  const i = tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const t = tabs[i];
  if (t.onClose && (await t.onClose()) === false) return;
  tabs.splice(i, 1);
  if (activeTab === id) {
    activeTab = null;
    const next = tabs[i] || tabs[i - 1];
    if (next) activeTab = next.id;
  }
  renderTabs();
  paintStage();
}

export function setTabDirty(id, dirty) {
  const t = tabs.find((x) => x.id === id);
  if (t && t.dirty !== dirty) { t.dirty = dirty; renderTabs(); }
}

export function renameTab(id, newId, title) {
  const t = tabs.find((x) => x.id === id);
  if (!t) return;
  t.id = newId; t.title = title;
  if (activeTab === id) activeTab = newId;
  renderTabs();
}

export const tabExists = (id) => tabs.some((t) => t.id === id);
export const allTabs = () => tabs;

function renderTabs() {
  const bar = $('#center-tabs');
  bar.replaceChildren(...tabs.map((t) => {
    const close = h('span', { class: 'x', role: 'button', 'aria-label': `Close ${t.title}`, title: 'Close' }, icon('x', 'sm'));
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(t.id); });
    const el = h('button', { class: `tab ${t.id === activeTab ? 'on' : ''}`, role: 'tab', title: t.tooltip || t.title },
      t.icon ? icon(t.icon, 'sm') : null, h('span', { class: 't' }, t.title), t.dirty ? h('span', { class: 'dirty', title: 'Unsaved changes' }) : close);
    el.addEventListener('click', () => activateTab(t.id));
    el.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(t.id); });
    return el;
  }));
}

// ── Sidebar ──────────────────────────────────────────────────────────────────
export function toggleSidebar(force) {
  const panel = $('#sidepanel');
  const collapse = force === undefined ? !panel.classList.contains('collapsed') : !force;
  panel.classList.toggle('collapsed', collapse);
  if (!mobile.matches) storage.set('sideCollapsed', collapse);
}

// ── Resizable splits ─────────────────────────────────────────────────────────
function initResizers() {
  const sizes = storage.get('sizes', {});
  if (sizes.side) root.style.setProperty('--side-w', `${sizes.side}px`);
  if (sizes.assist) root.style.setProperty('--assist-w', `${sizes.assist}px`);
  if (sizes.panel) root.style.setProperty('--panel-h', `${sizes.panel}px`);
  for (const r of $$('.resizer')) {
    r.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const kind = r.dataset.resize;
      r.classList.add('dragging');
      r.setPointerCapture(e.pointerId);
      const startX = e.clientX; const startY = e.clientY;
      const start = { side: $('#sidepanel').offsetWidth, assist: $('#assistant').offsetWidth, panel: $('#panel').offsetHeight };
      const move = (ev) => {
        if (kind === 'side') sizes.side = Math.max(200, Math.min(420, start.side + ev.clientX - startX));
        if (kind === 'assist') sizes.assist = Math.max(320, Math.min(window.innerWidth * 0.7, start.assist - (ev.clientX - startX)));
        if (kind === 'panel') sizes.panel = Math.max(120, Math.min(window.innerHeight * 0.8, start.panel - (ev.clientY - startY)));
        root.style.setProperty(`--${kind === 'side' ? 'side-w' : kind === 'assist' ? 'assist-w' : 'panel-h'}`, `${sizes[kind]}px`);
        emit('layout-resized');
      };
      const up = () => {
        r.classList.remove('dragging');
        r.removeEventListener('pointermove', move);
        r.removeEventListener('pointerup', up);
        storage.set('sizes', sizes);
        emit('layout-resized');
      };
      r.addEventListener('pointermove', move);
      r.addEventListener('pointerup', up);
    });
  }
}

// ── Terminal panel visibility ────────────────────────────────────────────────
export function setPanel(visible) {
  $('#panel').hidden = !visible;
  $('#panel-resizer').hidden = !visible;
  $('#act-terminal').classList.toggle('on', visible);
  storage.set('panelOpen', visible);
  emit('panel-visibility', visible);
}
export const panelVisible = () => !$('#panel').hidden;

// ── Status bar ───────────────────────────────────────────────────────────────
export function setRouteStatus({ provider, model, state = 'ok', text }) {
  $('#sb-route-dot').className = `dot ${state === 'busy' ? 'warn' : state === 'err' ? 'crit' : provider ? 'good' : ''}`;
  $('#sb-route-text').textContent = text || (provider ? `${provider} · ${model}` : 'Ready');
}
export function setSpeedStatus(stats) {
  const el = $('#sb-speed');
  if (!stats || (!stats.ttftMs && !stats.tps)) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = `${stats.ttftMs ? `${stats.ttftMs} ms first token` : ''}${stats.tps ? ` · ${stats.tps} tok/s` : ''}`;
}

// ── Keyboard ─────────────────────────────────────────────────────────────────
function initKeys() {
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleSidebar(); }
    else if (e.ctrlKey && e.key === '`') { e.preventDefault(); emit('toggle-terminal'); }
    else if (mod && ['1', '2', '3'].includes(e.key)) { e.preventDefault(); setPage(['chat', 'files', 'usage'][Number(e.key) - 1]); }
    else if (mod && e.key === ',') { e.preventDefault(); setPage('settings'); }
    else if (mod && !e.shiftKey && e.key.toLowerCase() === 'n' && !e.altKey) { e.preventDefault(); emit('new-conversation'); }
    else if (mod && e.key.toLowerCase() === 'w' && activeTab && document.activeElement?.closest('#center')) { e.preventDefault(); closeTab(activeTab); }
  });
}

export function initLayout() {
  initTheme();
  initResizers();
  initKeys();
  for (const b of $$('.sb-nav .nav-item')) b.addEventListener('click', () => setPage(b.dataset.page));
  $('#btn-sidepanel').addEventListener('click', () => toggleSidebar());
  $('#act-terminal').addEventListener('click', () => emit('toggle-terminal'));
  $('#sb-terminal').addEventListener('click', () => emit('toggle-terminal'));
  $('#sb-keys').addEventListener('click', () => openView('keys'));
  $('#chip-usage').addEventListener('click', () => setPage('usage'));
  $('#btn-new-chat').addEventListener('click', () => emit('new-conversation'));
  // Phones: the sidebar is a drawer; tapping the stage closes it.
  document.querySelector('.stage').addEventListener('pointerdown', () => {
    if (mobile.matches && !$('#sidepanel').classList.contains('collapsed')) toggleSidebar(false);
  });
  // Narrowing to phone width folds the sidebar into its drawer, as a phone starts.
  mobile.addEventListener('change', () => { if (mobile.matches) $('#sidepanel').classList.add('collapsed'); paintStage(); });
  if (storage.get('sideCollapsed', false) || mobile.matches) $('#sidepanel').classList.add('collapsed');
  on('open-view', (v) => openView(v));
  renderTabs();
  const saved = storage.get('page', 'chat');
  setPage(['chat', 'files', 'usage', 'settings'].includes(saved) ? saved : 'chat');
}

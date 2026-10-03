// ─── Workbench layout ────────────────────────────────────────────────────────
// Activity bar → side panel views; center tabs (files, usage, keys) beside the
// assistant; a bottom terminal panel; resizable splits that remember their sizes.
// With nothing open in the center, the assistant takes the full width (the old layout
// pinned chat to a 400px column and left the rest of the window empty).

import { $, $$, h, icon, storage } from './ui.js';
import { emit, on } from './api.js';

const root = document.documentElement;
const tabs = [];          // { id, title, icon, onActivate, onClose, dirty }
let activeTab = null;
let mobile = window.matchMedia('(max-width: 760px)');

// ── Theme ────────────────────────────────────────────────────────────────────
export function initTheme() {
  const saved = storage.get('theme', null);
  if (saved) root.dataset.theme = saved;
  paintTheme();
  $('#btn-theme').addEventListener('click', () => {
    const current = root.dataset.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    root.dataset.theme = current === 'light' ? 'dark' : 'light';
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

// ── Activity bar & side panel ────────────────────────────────────────────────
let sideView = 'chat';
export function showSide(view, { toggle = true } = {}) {
  const panel = $('#sidepanel');
  if (toggle && view === sideView && !panel.classList.contains('collapsed')) {
    panel.classList.add('collapsed');
  } else {
    panel.classList.remove('collapsed');
    for (const v of $$('.sp-view', panel)) v.hidden = v.dataset.sp !== view;
    sideView = view;
  }
  storage.set('sideCollapsed', panel.classList.contains('collapsed'));
  for (const a of $$('.activitybar .act[data-view]')) a.classList.toggle('on', a.dataset.view === view && !panel.classList.contains('collapsed'));
}

export function setAssistantTab(tab) {
  for (const b of $$('#assistant-tabs button')) b.classList.toggle('on', b.dataset.assist === tab);
  $('#view-chat').hidden = tab !== 'chat';
  $('#view-claude').hidden = tab !== 'claude';
  storage.set('assistTab', tab);
  emit('assistant-tab', tab);
  if (mobile.matches) { $('#assistant').classList.add('mobile-show'); }
}

export function openView(view) {
  if (view === 'chat' || view === 'claude') {
    showSide(view, { toggle: !mobile.matches });
    setAssistantTab(view);
    if (mobile.matches) { $('#sidepanel').classList.add('collapsed'); activateMobileAssistant(); }
  } else if (view === 'files') {
    showSide('files', { toggle: !mobile.matches });
  } else {
    emit(`open-${view}`);
  }
}

function activateMobileAssistant() {
  activeTab = null;
  renderTabs();
}

// ── Center tabs ──────────────────────────────────────────────────────────────
export function openTab(tab) {
  let t = tabs.find((x) => x.id === tab.id);
  if (!t) { t = { ...tab }; tabs.push(t); }
  activateTab(t.id);
  return t;
}

export function activateTab(id) {
  const t = tabs.find((x) => x.id === id);
  if (!t) return;
  activeTab = id;
  renderTabs();
  for (const v of $$('#center-body > .center-view')) v.hidden = true;
  if (t.onActivate) t.onActivate();
  for (const a of $$('.activitybar .act[data-view]')) {
    if (a.dataset.view === 'usage' || a.dataset.view === 'keys') a.classList.toggle('on', t.kind === a.dataset.view);
  }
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
    if (next) activateTab(next.id);
  }
  renderTabs();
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
  const empty = tabs.length === 0 || (mobile.matches && !activeTab);
  $('#center').classList.toggle('empty', empty);
  $('#assistant').classList.toggle('full', empty);
  document.querySelector('.resizer[data-resize="assist"]').hidden = empty;
  if (!empty && mobile.matches) $('#assistant').classList.remove('mobile-show');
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
      const start = {
        side: $('#sidepanel').offsetWidth, assist: $('#assistant').offsetWidth, panel: $('#panel').offsetHeight,
      };
      const move = (ev) => {
        if (kind === 'side') sizes.side = Math.max(200, Math.min(520, start.side + ev.clientX - startX));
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
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); showSide(sideView); }
    else if (e.ctrlKey && e.key === '`') { e.preventDefault(); emit('toggle-terminal'); }
    else if (mod && ['1', '2', '3', '4', '5'].includes(e.key)) {
      e.preventDefault();
      openView(['chat', 'claude', 'files', 'usage', 'keys'][Number(e.key) - 1]);
    } else if (mod && e.key.toLowerCase() === 'w' && activeTab && document.activeElement?.closest('#center')) {
      e.preventDefault(); closeTab(activeTab);
    }
  });
}

export function initLayout() {
  initTheme();
  initResizers();
  initKeys();
  for (const a of $$('.activitybar .act[data-view]')) a.addEventListener('click', () => openView(a.dataset.view));
  for (const b of $$('#assistant-tabs button')) b.addEventListener('click', () => {
    setAssistantTab(b.dataset.assist);
    showSide(b.dataset.assist, { toggle: false });
  });
  $('#btn-sidepanel').addEventListener('click', () => showSide(sideView));
  $('#act-terminal').addEventListener('click', () => emit('toggle-terminal'));
  $('#sb-terminal').addEventListener('click', () => emit('toggle-terminal'));
  $('#sb-keys').addEventListener('click', () => openView('keys'));
  $('#chip-usage').addEventListener('click', () => openView('usage'));
  // Mobile: the side panel is a drawer; tapping the stage closes it.
  document.querySelector('.stage').addEventListener('pointerdown', () => {
    if (mobile.matches && !$('#sidepanel').classList.contains('collapsed')) showSide(sideView);
  });
  mobile.addEventListener('change', () => renderTabs());
  const assist = storage.get('assistTab', 'chat');
  setAssistantTab(assist);
  const startCollapsed = storage.get('sideCollapsed', false) || mobile.matches;
  showSide(assist, { toggle: false });
  if (startCollapsed) {
    $('#sidepanel').classList.add('collapsed');
    for (const a of $$('.activitybar .act[data-view]')) a.classList.remove('on');
    if (!mobile.matches) storage.set('sideCollapsed', true);
  }
  on('open-view', openView);
  renderTabs();
}

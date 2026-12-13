// ─── Extensions page ─────────────────────────────────────────────────────────
// Find, install and manage add-ons, as in VS Code, Antigravity or Sublime Text: color
// themes, coding agents, skills and tools (server/extensions). The list on the left
// searches Swarm's catalog and what you have installed, and "VS Code themes" searches
// Open VSX; the pane on the right shows one extension: what it adds, its README, and
// Install / Disable / Uninstall. Extensions can also be installed from a folder, a Git
// repository or a .vsix file.

import { api, emit, on } from './api.js';
import { $, h, icon, toast, menu, dialog, promptDialog, confirmDialog, renderMarkdown, storage, debounce } from './ui.js';
import { setPage, chooseTheme } from './layout.js';
import { setExtensionThemes, currentThemeDef, getTheme } from './themes.js';
import { themePreview } from './settings-page.js';
import { loadAgents } from './agents.js';

const FILTERS = [
  ['all', 'All'], ['installed', 'Installed'], ['Themes', 'Themes'], ['Agents', 'Agents'], ['Skills', 'Skills'], ['Tools', 'Tools'], ['openvsx', 'VS Code themes'],
];
const CATEGORY_ICON = { Themes: 'palette', Agents: 'bot', Skills: 'layers', Tools: 'wrench' };

let list = [];
let filter = storage.get('extFilter', 'all');
let query = '';
let selected = storage.get('extSelected', null);
let market = { q: null, results: [], loading: false, error: null };
let agentsById = new Map();

/** Load every extension and hand enabled themes to the theme system. Called at start-up. */
export async function loadExtensions() {
  try {
    const d = await api('/api/extensions');
    list = d.extensions || [];
    setExtensionThemes(d.themes || []);
  } catch (e) { list = []; }
  emit('themes-changed');
  return list;
}

const iconFor = (e) => CATEGORY_ICON[(e.categories || [])[0]] || 'puzzle';

function matches(e) {
  if (filter === 'installed' && !e.installed) return false;
  if (CATEGORY_ICON[filter] && !(e.categories || []).includes(filter)) return false;
  if (!query) return true;
  const hay = `${e.name} ${e.publisher} ${e.description} ${(e.categories || []).join(' ')} ${e.contributes.themes.map((t) => t.label).join(' ')} ${e.contributes.agents.map((a) => a.name).join(' ')}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

function stateBadge(e) {
  if (e.broken) return h('span', { class: 'badge crit' }, 'damaged');
  if (!e.installed) return null;
  return e.enabled ? h('span', { class: 'badge good' }, 'installed') : h('span', { class: 'badge' }, 'disabled');
}

/** A small square that says what an extension is: its first theme's colors, or an icon. */
function glyph(e, size = '') {
  const t = e.contributes && e.contributes.themes[0];
  if (t) {
    return h('span', { class: `ext-glyph swatch ${size}`, style: { background: t.colors.bg, borderColor: t.colors.surface2 || t.colors.bg }, 'aria-hidden': 'true' },
      h('i', { style: { background: t.colors.accent } }), h('i', { style: { background: (t.syntax && t.syntax.string) || t.colors.text } }), h('i', { style: { background: (t.syntax && t.syntax.keyword) || t.colors.accent } }));
  }
  return h('span', { class: `ext-glyph ${size}`, 'aria-hidden': 'true' }, icon(iconFor(e), size === 'lg' ? 'lg' : ''));
}

// ── Actions ──────────────────────────────────────────────────────────────────
async function afterChange(id, message) {
  await loadExtensions();
  // Agents and tools from extensions appear in their pickers right away.
  loadAgents().then((a) => { agentsById = new Map((a || []).map((x) => [x.id, x])); if (selected === id) renderDetail(); }).catch(() => {});
  emit('extensions-changed');
  if (message) toast(message, 'good');
  if (id) selected = id;
  render();
}

/**
 * Ask before anything is installed. `preview` is what the server says the add-on will run
 * ({ commands, tools }), or null when it cannot be known until the add-on is unpacked.
 */
async function confirmInstall(name, source, preview) {
  const commands = (preview && preview.commands) || [];
  const tools = (preview && preview.tools) || [];
  const list = (items) => h('ul', { class: 'ext-plain' }, items.map((x) => h('li', {}, h('code', {}, x))));
  const body = h('div', {},
    h('p', { class: 'modal-desc' }, `${name} comes from ${source}.`),
    commands.length ? h('div', {}, h('p', { class: 'hint' }, 'It adds coding agents. Each one runs this program on this computer when you pick it and send a message:'), list(commands)) : null,
    tools.length ? h('div', {}, h('p', { class: 'hint' }, 'It adds tools that open these addresses:'), list(tools)) : null,
    !preview ? h('p', { class: 'hint' }, 'What it adds is only known once it is unpacked. It may add coding agents that run programs; they are listed on its page, and you can disable or uninstall it there.')
      : !commands.length && !tools.length ? h('p', { class: 'hint' }, 'It adds no programs to run.') : null);
  return !!(await dialog({ title: `Install ${name}?`, body, actions: [{ label: 'Cancel', value: false }, { label: 'Install', value: true, primary: true }] }));
}

async function install(e, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Installing…'; }
  const reset = () => { if (btn) { btn.disabled = false; btn.textContent = 'Install'; } };
  try {
    const { preview } = await api(`/api/extensions/${encodeURIComponent(e.id)}/preview`);
    if (!(await confirmInstall(e.name, 'Swarm\'s catalog', preview))) return reset();
    await api(`/api/extensions/${encodeURIComponent(e.id)}/install`, { method: 'POST', body: { confirm: true } });
    await afterChange(e.id, `${e.name} installed.${e.contributes.themes.length ? ' Pick one of its themes to use it.' : ''}`);
  } catch (err) { toast(err.message, 'crit'); reset(); }
}

async function setEnabled(e, enabled) {
  try {
    await api(`/api/extensions/${encodeURIComponent(e.id)}/enable`, { method: 'POST', body: { enabled } });
    const wasShowing = !enabled && e.contributes.themes.some((t) => `${e.id}.${t.id}` === currentThemeDef().id);
    await afterChange(e.id, `${e.name} ${enabled ? 'enabled' : 'disabled'}.${wasShowing ? ` Back to ${currentThemeDef().label} for now.` : ''}`);
  } catch (err) { toast(err.message, 'crit'); }
}

async function uninstall(e) {
  const adds = summary(e);
  if (!(await confirmDialog(`Uninstall ${e.name}?`, `${adds ? `Its ${adds} leave Swarm. ` : ''}${e.builtin ? 'You can install it again from the catalog at any time.' : 'The copy in Swarm\'s data folder is deleted.'}`, { confirm: 'Uninstall', danger: true }))) return;
  try {
    const wasShowing = e.contributes.themes.some((t) => `${e.id}.${t.id}` === currentThemeDef().id);
    await api(`/api/extensions/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
    if (!e.builtin && selected === e.id) selected = null;
    await afterChange(e.builtin ? e.id : null, `${e.name} uninstalled.${wasShowing ? ` Back to ${currentThemeDef().label}.` : ''}`);
  } catch (err) { toast(err.message, 'crit'); }
}

function summary(e) {
  const c = e.contributes || { themes: [], agents: [], skills: [], tools: [] };
  const part = (n, one) => (n ? `${n} ${one}${n === 1 ? '' : 's'}` : null);
  return [part(c.themes.length, 'theme'), part(c.agents.length, 'agent'), part(c.skills.length, 'skill'), part(c.tools.length, 'tool')].filter(Boolean).join(', ');
}

async function chooseFolder() {
  const { pickFolderNative } = await import('./desktop.js');
  const native = await pickFolderNative();
  if (native) return native;
  if (native === null) return null;
  try { const d = await api('/api/system/pick-folder', { method: 'POST', body: {} }); if (d.folderPath) return d.folderPath; } catch (e) { /* not a Mac, or cancelled */ }
  return promptDialog('Install from a folder', { label: 'Folder', placeholder: '/Users/you/code/my-swarm-theme', confirm: 'Install',
    hint: 'A folder with a swarm-extension.json, or a VS Code color theme extension (a folder with package.json and its theme files).' });
}

async function installFrom(kind) {
  let body = null;
  let preview = null;
  let name = '';
  if (kind === 'folder') {
    const f = await chooseFolder();
    if (f) {
      try { ({ preview } = await api('/api/extensions/preview', { method: 'POST', body: { folder: f } })); } catch (e) { toast(e.message, 'crit', 7000); return; }
      body = { folder: f };
      name = preview.name;
    }
  }
  if (kind === 'git') {
    const g = await promptDialog('Install from Git', { label: 'Repository address', placeholder: 'https://github.com/you/swarm-theme', confirm: 'Next',
      hint: 'Swarm clones it (git must be installed) and installs it like a folder: a Swarm extension or a VS Code color theme.' });
    if (g) { body = { git: g }; name = 'This repository'; }
  }
  if (kind === 'vsix') return pickVsix();
  if (!body) return;
  if (!(await confirmInstall(name, body.folder || body.git, preview))) return;
  toast('Installing…');
  try {
    const d = await api('/api/extensions/install', { method: 'POST', body: { ...body, confirm: true } });
    await afterChange(d.extension.id, `${d.extension.name} installed.`);
  } catch (e) { toast(e.message, 'crit', 7000); }
}

function pickVsix() {
  const input = h('input', { type: 'file', accept: '.vsix,application/zip', hidden: true });
  input.addEventListener('change', async () => {
    const f = input.files && input.files[0];
    input.remove();
    if (!f) return;
    if (!(await confirmInstall(f.name, 'a .vsix file on this computer', null))) return;
    toast(`Installing ${f.name}…`);
    try {
      const res = await fetch(`/api/extensions/install-vsix?confirm=1&name=${encodeURIComponent(f.name)}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: await f.arrayBuffer(),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.success) throw new Error(d.error || `HTTP ${res.status}`);
      await afterChange(d.extension.id, `${d.extension.name} installed.`);
    } catch (e) { toast(e.message, 'crit', 7000); }
  });
  document.body.append(input);
  input.click();
}

// ── Open VSX ─────────────────────────────────────────────────────────────────
const searchMarket = debounce(async () => {
  const q = query;
  market = { ...market, q, loading: true, error: null };
  renderList();
  try {
    const d = await api(`/api/extensions/marketplace?q=${encodeURIComponent(q)}`);
    if (q !== query) return;
    market = { q, results: d.results || [], loading: false, error: null };
  } catch (e) { market = { q, results: [], loading: false, error: e.message }; }
  if (filter === 'openvsx') renderList();
}, 350);

async function installMarket(r, btn) {
  // Open VSX results are color themes, converted by Swarm: they add colors, never programs.
  if (!(await confirmInstall(r.displayName, 'Open VSX (open-vsx.org)', { commands: [], tools: [] }))) return;
  btn.disabled = true;
  btn.textContent = 'Installing…';
  try {
    const d = await api('/api/extensions/install', { method: 'POST', body: { openvsx: { namespace: r.namespace, name: r.name }, confirm: true } });
    r.installed = true;
    filter = 'installed';
    storage.set('extFilter', filter);
    await afterChange(d.extension.id, `${d.extension.name} installed. Pick one of its themes to use it.`);
  } catch (e) { toast(e.message, 'crit', 7000); btn.disabled = false; btn.textContent = 'Install'; }
}

// ── Rendering ────────────────────────────────────────────────────────────────
function render() {
  const view = $('#view-extensions');
  if (!view || view.hidden) return;
  if (!view.querySelector('.ext-page')) build(view);
  renderFilters();
  renderList();
  renderDetail();
}

function build(view) {
  const search = h('input', { class: 'field', id: 'ext-search', type: 'search', placeholder: 'Search extensions', 'aria-label': 'Search extensions', spellcheck: 'false', value: query });
  search.addEventListener('input', () => { query = search.value.trim(); if (filter === 'openvsx') searchMarket(); else renderList(); });
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; search.dispatchEvent(new Event('input')); } });
  const more = h('button', { class: 'btn sm', title: 'Install an extension from elsewhere', 'aria-haspopup': 'menu' }, icon('download', 'sm'), 'Install from…');
  more.addEventListener('click', () => menu(more, [
    { label: 'A folder on this computer…', icon: 'folder-open', onclick: () => installFrom('folder') },
    { label: 'A Git repository…', icon: 'globe', onclick: () => installFrom('git') },
    { label: 'A .vsix file…', icon: 'package', onclick: () => installFrom('vsix') },
    'sep',
    { label: 'How to make an extension', icon: 'info', onclick: () => window.open('https://github.com/Raul909/my_swarm_coder/blob/main/docs/extensions.md', '_blank', 'noopener') },
  ]));
  view.replaceChildren(h('div', { class: 'ext-page' },
    h('section', { class: 'ext-side', 'aria-label': 'Extensions' },
      h('div', { class: 'ext-side-head' }, h('h2', {}, 'Extensions'), h('span', { class: 'grow' }), more),
      h('div', { class: 'ext-search' }, icon('search', 'sm'), search),
      h('div', { class: 'ext-filters', id: 'ext-filters', role: 'tablist', 'aria-label': 'Show' }),
      h('div', { class: 'ext-list scroll-y', id: 'ext-list', role: 'listbox', 'aria-label': 'Extensions' })),
    h('section', { class: 'ext-detail scroll-y', id: 'ext-detail', 'aria-live': 'polite' })));
}

function renderFilters() {
  const host = $('#ext-filters');
  host.replaceChildren(...FILTERS.map(([id, label]) => {
    const n = id === 'installed' ? list.filter((e) => e.installed).length : null;
    const b = h('button', { class: `chip-btn ${filter === id ? 'on' : ''}`, role: 'tab', 'aria-selected': String(filter === id) }, label, n ? h('span', { class: 'n' }, String(n)) : null);
    b.addEventListener('click', () => {
      filter = id;
      storage.set('extFilter', filter);
      renderFilters();
      if (id === 'openvsx' && market.q !== query) searchMarket();
      renderList();
    });
    return b;
  }));
  $('#ext-search').placeholder = filter === 'openvsx' ? 'Search VS Code themes on Open VSX' : 'Search extensions';
}

function renderList() {
  const host = $('#ext-list');
  if (!host) return;
  if (filter === 'openvsx') return renderMarket(host);
  const shown = list.filter(matches);
  host.replaceChildren(...(shown.length ? shown.map((e) => {
    const on = e.id === selected;
    const action = !e.installed ? h('button', { class: 'btn sm primary', onclick: (ev) => { ev.stopPropagation(); install(e, ev.currentTarget); } }, 'Install') : stateBadge(e);
    const row = h('div', { class: `ext-item ${on ? 'on' : ''} ${e.installed && !e.enabled ? 'off' : ''}`, role: 'option', 'aria-selected': String(on), tabindex: 0 },
      glyph(e),
      h('div', { class: 'ext-text' },
        h('div', { class: 'ext-name' }, h('b', {}, e.name), h('span', { class: 'muted' }, e.publisher)),
        h('div', { class: 'ext-desc' }, e.broken ? e.broken : e.description || summary(e))),
      h('div', { class: 'ext-act' }, action));
    const open = () => { selected = e.id; storage.set('extSelected', selected); renderList(); renderDetail(); if (window.matchMedia('(max-width: 760px)').matches) $('#ext-detail').scrollIntoView({ behavior: 'smooth' }); };
    row.addEventListener('click', open);
    row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
    return row;
  }) : [h('p', { class: 'sp-empty' }, query ? `No extension matches "${query}".` : filter === 'installed' ? 'Nothing installed yet. Pick something from All.' : 'Nothing here.')]));
}

function renderMarket(host) {
  const rows = [h('p', { class: 'hint ext-note' }, 'Color themes made for VS Code, from Open VSX (open-vsx.org). Your search is sent there. Swarm converts a theme when it installs it.')];
  if (market.loading) rows.push(h('p', { class: 'sp-empty' }, 'Searching Open VSX…'));
  else if (market.error) rows.push(h('div', { class: 'notice crit' }, icon('alert'), h('div', { class: 'grow' }, market.error)));
  else if (!market.results.length) rows.push(h('p', { class: 'sp-empty' }, market.q == null ? '' : 'No themes found.'));
  for (const r of market.loading ? [] : market.results) {
    const btn = h('button', { class: 'btn sm primary' }, 'Install');
    btn.addEventListener('click', (ev) => { ev.stopPropagation(); installMarket(r, btn); });
    const img = r.icon ? h('img', { class: 'ext-glyph img', src: r.icon, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : h('span', { class: 'ext-glyph' }, icon('palette'));
    rows.push(h('div', { class: 'ext-item', role: 'option', tabindex: 0, title: r.page },
      img,
      h('div', { class: 'ext-text' },
        h('div', { class: 'ext-name' }, h('b', {}, r.displayName), h('span', { class: 'muted' }, r.namespace)),
        h('div', { class: 'ext-desc' }, r.description || ''),
        h('div', { class: 'ext-meta' }, `${Number(r.downloads).toLocaleString()} downloads · v${r.version}`, ' · ', h('a', { href: r.page, target: '_blank', rel: 'noopener' }, 'Open VSX page'))),
      h('div', { class: 'ext-act' }, r.installed ? h('span', { class: 'badge good' }, 'installed') : btn)));
  }
  host.replaceChildren(...rows);
}

function renderDetail() {
  const host = $('#ext-detail');
  if (!host) return;
  const e = list.find((x) => x.id === selected) || list.find(matches) || list[0];
  if (!e) { host.replaceChildren(h('p', { class: 'sp-empty' }, 'No extensions.')); return; }
  selected = e.id;
  const actions = [];
  if (!e.installed) actions.push(h('button', { class: 'btn primary', onclick: (ev) => install(e, ev.currentTarget) }, icon('download', 'sm'), 'Install'));
  else {
    if (!e.broken) actions.push(h('button', { class: 'btn', onclick: () => setEnabled(e, !e.enabled) }, e.enabled ? 'Disable' : 'Enable'));
    actions.push(h('button', { class: 'btn danger', onclick: () => uninstall(e) }, icon('trash', 'sm'), 'Uninstall'));
  }
  if (e.homepage) actions.push(h('a', { class: 'btn ghost', href: e.homepage, target: '_blank', rel: 'noopener' }, 'Website', icon('external', 'sm')));

  const c = e.contributes;
  const live = e.installed && e.enabled;
  const sections = [];
  if (c.themes.length) {
    const shown = currentThemeDef().id;
    sections.push(h('div', { class: 'ext-section' }, h('h3', {}, `Color theme${c.themes.length === 1 ? '' : 's'}`),
      h('div', { class: 'theme-grid' }, c.themes.map((t) => {
        const id = `${e.id}.${t.id}`;
        const on = id === shown;
        const card = h('button', { class: `theme-card ${on ? 'on' : ''}`, type: 'button', disabled: !live || undefined, title: live ? `Use ${t.label}` : 'Install and enable the extension to use it' },
          themePreview(t), h('span', { class: 'tc-name' }, t.label, on ? icon('check', 'sm') : null),
          h('span', { class: 'tc-sub' }, live ? (on ? 'In use' : `${t.type === 'light' ? 'Light' : 'Dark'} · click to use`) : (t.type === 'light' ? 'Light' : 'Dark')));
        card.addEventListener('click', () => { if (getTheme(id)) { chooseTheme(id); renderDetail(); } });
        return card;
      }))));
  }
  if (c.agents.length) {
    sections.push(h('div', { class: 'ext-section' }, h('h3', {}, 'Coding agents'), c.agents.map((a) => {
      const st = agentsById.get(`ext-${a.id}`);
      const status = !live ? null : !st ? h('span', { class: 'badge' }, 'checking…') : st.installed ? h('span', { class: 'badge good' }, st.version ? `ready · ${st.version}` : 'ready') : h('span', { class: 'badge warn' }, 'program not installed');
      return h('div', { class: 'card ext-contrib' },
        h('div', { class: 'card-head' }, icon('bot', 'lg'), h('div', { class: 'grow' }, h('h3', {}, a.name, ' ', status),
          h('div', { class: 'sub mono', style: { marginBottom: 0 } }, `${a.command} ${a.args.join(' ')}`))),
        a.install ? h('div', { class: 'copy-line' }, h('code', {}, a.install),
          h('button', { class: 'icon-btn sm', title: 'Copy', onclick: () => navigator.clipboard.writeText(a.install).then(() => toast('Copied. Paste it in a terminal.')) }, icon('copy', 'sm')),
          h('button', { class: 'btn sm', title: 'Open a terminal to run it', onclick: () => emit('toggle-terminal', true) }, icon('terminal', 'sm'), 'Terminal')) : null,
        a.note ? h('p', { class: 'hint', style: { margin: '8px 0 0' } }, a.note) : null,
        live ? h('p', { class: 'hint', style: { margin: '6px 0 0' } }, 'Choose it in the composer\'s agent picker.') : null);
    })));
  }
  if (c.skills.length) {
    sections.push(h('div', { class: 'ext-section' }, h('h3', {}, 'Skills'),
      h('p', { class: 'hint' }, live ? 'Turn them on under Skills in the composer.' : 'Install to use them under Skills in the composer.'),
      h('ul', { class: 'ext-plain' }, c.skills.map((s) => h('li', {}, s.split('/').pop())))));
  }
  if (c.tools.length) {
    sections.push(h('div', { class: 'ext-section' }, h('h3', {}, 'Tools'), c.tools.map((t) => h('div', { class: 'card ext-contrib' },
      h('div', { class: 'card-head' }, icon('wrench', 'lg'), h('div', { class: 'grow' }, h('h3', {}, t.name), h('div', { class: 'sub mono', style: { marginBottom: 0 } }, t.url)),
        live ? h('button', { class: 'btn sm', onclick: () => setPage('settings', { section: 'tools' }) }, 'Open in Tools') : null),
      t.note ? h('p', { class: 'hint', style: { margin: 0 } }, t.note) : null))));
  }

  const readme = h('div', { class: 'ext-readme body' });
  host.replaceChildren(
    h('div', { class: 'ext-head' }, glyph(e, 'lg'),
      h('div', { class: 'grow' },
        h('h2', {}, e.name, ' ', stateBadge(e)),
        h('div', { class: 'muted' }, [e.publisher, `v${e.version}`, e.license, e.builtin ? 'Swarm catalog' : e.source === 'openvsx' ? 'Open VSX' : e.source === 'git' ? 'Git' : e.source === 'vsix' ? '.vsix file' : 'Folder', e.convertedFrom ? `converted from ${e.convertedFrom}` : null].filter(Boolean).join(' · ')),
        h('p', { class: 'ext-lede' }, e.broken || e.description),
        h('div', { class: 'ext-actions' }, actions))),
    ...(e.categories || []).length ? [h('div', { class: 'ext-cats' }, e.categories.map((cat) => h('span', { class: 'badge' }, icon(CATEGORY_ICON[cat] || 'puzzle', 'sm'), cat)))] : [],
    ...sections,
    readme);
  if (!e.broken) {
    api(`/api/extensions/${encodeURIComponent(e.id)}`).then((d) => {
      if (selected !== e.id || !d.readme) return;
      readme.replaceChildren(h('h3', {}, 'Details'), renderMarkdown(d.readme));
    }).catch(() => {});
  }
}

export function initExtensions() {
  on('page-extensions', ({ section } = {}) => {
    const want = { themes: 'Themes', agents: 'Agents', skills: 'Skills', tools: 'Tools' }[section];
    if (want) { filter = want; storage.set('extFilter', filter); }
    render();
    if (!agentsById.size) loadAgents().then((a) => { agentsById = new Map((a || []).map((x) => [x.id, x])); renderDetail(); }).catch(() => {});
    const s = $('#ext-search');
    if (s && !window.matchMedia('(max-width: 760px)').matches) s.focus();
  });
  on('theme-changed', () => { if (!$('#view-extensions').hidden) renderDetail(); });
}

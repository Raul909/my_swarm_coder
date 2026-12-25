// ─── Extensions page ─────────────────────────────────────────────────────────
// Find, add and manage add-ons, as in VS Code, Antigravity or Sublime Text: color themes, coding
// agents, skills and tools (server/extensions). The list on the left searches Swarm's catalog and
// what you have, and "VS Code themes" searches Open VSX; the pane on the right shows one
// extension: what it adds, with the way to use each part, and its README.
//
// "Add" takes whatever you have: an address, owner/repo, the install command from a README, a
// folder, or a .vsix or .zip file. The server looks at it (look), the dialog says what it is
// (offer), and it is installed when you agree.

import { api, emit, on } from './api.js';
import { $, h, icon, toast, dialog, confirmDialog, renderMarkdown, storage, debounce, plural } from './ui.js';
import { setPage, chooseTheme } from './layout.js';
import { setExtensionThemes, currentThemeDef, getTheme } from './themes.js';
import { themePreview, agentCard } from './settings-page.js';
import { loadAgents, agentInfo, activeSkills, useSkills } from './agents.js';
import { chooseFolder } from './folders.js';

const FILTERS = [
  ['all', 'All'], ['installed', 'Installed'], ['Themes', 'Themes'], ['Agents', 'Agents'], ['Skills', 'Skills'], ['Tools', 'Tools'], ['openvsx', 'VS Code themes'],
];
const CATEGORY_ICON = { Themes: 'palette', Agents: 'bot', Skills: 'layers', Tools: 'wrench' };
const CATALOG = 'Swarm\'s catalog';
const SOURCES = { git: 'Git', vsix: 'a file', openvsx: 'Open VSX', folder: 'a folder' };   // where one came from, when its address is not known
const EXAMPLES = ['anthropics/skills', 'obra/superpowers', 'vercel-labs/agent-skills'];
/** A search that could be something to add: an address, owner/repo, a folder, or an install command with one of them in it. */
const ADDRESS = /^(?:https?:\/\/|git@|~[\\/]|\/|[a-z]:\\|(?:npx|git|gh|gemini|claude|code|codium)\s.*(?:\w\/\w|--install-extension)|[\w.-]+\/\S+$)/i;

let list = [];
let filter = storage.get('extFilter', 'all');
let query = '';
let selected = storage.get('extSelected', null);
let market = { q: null, results: [], loading: false, error: null };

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
  const hay = `${e.name} ${e.publisher} ${e.description} ${(e.categories || []).join(' ')} ${e.contributes.themes.map((t) => t.label).join(' ')} ${e.contributes.agents.map((a) => a.name).join(' ')} ${e.contributes.skills.join(' ')}`.toLowerCase();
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
  loadAgents();   // agents from extensions appear in the picker, and on this page, right away
  emit('extensions-changed');
  if (message) toast(message, 'good');
  if (id) selected = id;
  market.q = null;   // its rows say what is installed
  if (filter === 'openvsx') searchMarket();
  render();
}

/** What to do with it now that it is there. */
const nextStep = (e) => (e.contributes.themes.length ? ' Pick one of its themes to use it.' : e.contributes.skills.length ? ' Turn on the skills you want to use.' : '');

/**
 * Ask before anything is installed. `p` is what the server found: what the add-on brings, which
 * programs it would run, and where it comes from.
 */
async function confirmInstall(p, from) {
  const list = (items) => h('ul', { class: 'ext-plain ext-brings' }, items.map((x) => h('li', {}, x)));
  const code = (x) => h('code', {}, x);
  const part = (text, items) => (items.length ? h('div', { class: 'ext-part' }, h('p', { class: 'hint' }, text), list(items)) : null);
  const skills = p.skillList || [];
  const scripts = skills.some((s) => s.scripts);
  const had = p.replaces;
  const ask = { title: `Install ${p.name}?`, yes: 'Install' };
  if (had) Object.assign(ask, { title: `Update ${p.name}?`, yes: 'Update' });
  const body = h('div', {},
    p.description ? h('p', { class: 'modal-desc' }, p.description) : null,
    h('p', { class: 'hint' }, [p.publisher, versionOf(p), `from ${from || p.from || 'a file on this computer'}`].filter(Boolean).join(' · ')),
    had ? h('p', { class: 'hint' }, versionOf(had) && versionOf(had) !== versionOf(p) ? `It replaces ${versionOf(had)}, which you have now.` : 'You have it already. Its files are fetched again.') : null,
    part(`${plural(skills.length, 'skill')}: instructions that the models and agents in Swarm follow when you turn them on.${scripts ? ' Some bring scripts, which a coding agent may run.' : ''}`,
      skills.map((s) => h('span', {}, h('b', {}, s.name), s.scripts ? ` (${plural(s.scripts, 'script')})` : '', s.description ? h('span', { class: 'sub' }, s.description) : null))),
    part('Coding agents. Each runs this program on this computer when you pick it and send a message:', p.commands.map(code)),
    part('Tools, which open these addresses:', p.tools.map(code)),
    part(plural(p.themes, 'color theme'), p.themeNames || []),
    p.notice ? h('div', { class: 'notice info' }, icon('info'), h('div', { class: 'grow' }, p.notice)) : null,
    skills.length && from !== CATALOG ? h('p', { class: 'hint' }, 'An agent does what a skill says. Add skills from people you trust.') : null);
  return !!(await dialog({ title: ask.title, body, wide: skills.length > 0, actions: [{ label: 'Cancel', value: false }, { label: ask.yes, value: true, primary: true }] }));
}

async function install(e, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Installing…'; }
  const reset = () => { if (btn) { btn.disabled = false; btn.textContent = 'Install'; } };
  try {
    const { preview } = await api(`/api/extensions/${encodeURIComponent(e.id)}/preview`);
    if (!(await confirmInstall(preview, CATALOG))) return reset();
    await api(`/api/extensions/${encodeURIComponent(e.id)}/install`, { method: 'POST', body: { confirm: true } });
    await afterChange(e.id, `${e.name} installed.${nextStep(e)}`);
  } catch (err) { toast(err.message, 'crit'); reset(); }
}

/** Have the server fetch and read it: { token, preview }. `what` is a File, or text that names one. */
async function look(what) {
  if (!(what instanceof File)) return api('/api/extensions/inspect', { method: 'POST', body: { from: what } });
  const res = await fetch(`/api/extensions/inspect-file?name=${encodeURIComponent(what.name)}`, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: await what.arrayBuffer(),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.success) throw new Error(d.error || `HTTP ${res.status}`);
  return d;
}

/** Say what was found and install it if the person agrees. */
async function offer({ token, preview }) {
  if (!(await confirmInstall(preview))) return;
  try {
    const { extension: e } = await api('/api/extensions/install', { method: 'POST', body: { token, confirm: true } });
    showInstalled();
    await afterChange(e.id, `${e.name} ${preview.replaces ? 'updated' : 'installed'}.${preview.replaces ? '' : nextStep(e)}`);
  } catch (err) { toast(err.message, 'crit', 7000); }
}

function showInstalled() {
  filter = 'installed';
  storage.set('extFilter', filter);
  query = '';
  $('#ext-search').value = '';
}

/** From a button: it is busy while the server looks. */
async function add(what, btn) {
  const label = [...btn.childNodes];
  btn.disabled = true;
  btn.textContent = 'Looking…';
  try { await offer(await look(what)); } catch (e) { toast(e.message, 'crit', 9000); }
  btn.disabled = false;
  btn.replaceChildren(...label);
}

/** The one way in: type or paste what you have, or choose a folder or a file. */
async function openAdd(start = '') {
  const input = h('input', { class: 'field', id: 'ext-from', value: start, placeholder: 'owner/repo, an address, or a folder', autocomplete: 'off', spellcheck: 'false' });
  const file = h('input', { type: 'file', accept: '.vsix,.zip,application/zip', hidden: true });
  const problem = h('div', { class: 'notice crit', role: 'alert', hidden: true });
  let next = null;    // the dialog's own button
  let close = null;
  /** Undefined keeps the dialog open, with what went wrong in it. */
  const find = async (what) => {
    problem.hidden = true;
    next.disabled = true;
    next.textContent = 'Looking…';
    try { return await look(what); } catch (e) {
      problem.replaceChildren(icon('alert'), h('div', { class: 'grow' }, e.message));
      problem.hidden = false;
      return undefined;
    } finally { next.disabled = false; next.textContent = 'Next'; }
  };
  const use = async (what) => { const found = await find(what); if (found) close(found); };
  file.addEventListener('change', () => { if (file.files[0]) use(file.files[0]); file.value = ''; });
  const small = (ic, label, onclick) => h('button', { class: 'btn sm', type: 'button', onclick }, icon(ic, 'sm'), label);
  const own = (label, section) => h('button', { class: 'link-btn', type: 'button', onclick: () => { close(null); setPage('settings', { section }); } }, label);
  const body = h('div', {},
    h('p', { class: 'modal-desc' }, 'Paste the address of a repository or of one folder in it, or the whole install command from its README.'),
    h('label', { class: 'label', for: 'ext-from' }, 'Address, name or folder'), input,
    h('p', { class: 'hint' }, 'For example ', EXAMPLES.flatMap((x, i) => [i ? ', ' : '', h('button', { class: 'link-btn', type: 'button', onclick: () => { input.value = x; input.focus(); } }, x)])),
    h('div', { class: 'ext-ways' },
      small('folder-open', 'Choose a folder…', async () => {
        const folder = await chooseFolder({ title: 'Add from a folder', confirm: 'Choose', hint: 'A folder with skills, a VS Code color theme, or a Swarm extension.' });
        if (folder) { input.value = folder; use(folder); }
      }),
      small('package', 'Choose a .vsix or .zip file…', () => file.click())), file,
    problem,
    h('p', { class: 'hint' }, 'Works with collections of skills (SKILL.md), the skills of Claude Code plugins and Gemini CLI extensions, VS Code color themes, and Swarm extensions.'),
    h('p', { class: 'hint' }, 'Or make your own: ', own('an agent run by a command', 'agents'), ', ', own('a skill', 'skills'), ', ', own('a tool', 'tools'), ', or ',
      h('a', { href: 'https://github.com/Raul909/my_swarm_coder/blob/main/docs/extensions.md', target: '_blank', rel: 'noopener' }, 'an extension to share'), '.'));
  const found = await dialog({
    title: 'Add an extension', body,
    actions: [{ label: 'Cancel', value: null }, { label: 'Next', primary: true, submit: true, value: () => (input.value.trim() ? find(input.value.trim()) : undefined) }],
    onMount: (modal, done) => { close = done; next = modal.querySelector('.modal-foot .primary'); },
  });
  if (found) await offer(found);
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
    const at = `/api/extensions/${encodeURIComponent(e.id)}`;
    const gone = e.contributes.skills.length ? (await api(at)).skills.map((s) => s.id) : [];
    await api(at, { method: 'DELETE' });
    if (activeSkills().some((id) => gone.includes(id))) useSkills(activeSkills().filter((id) => !gone.includes(id)));
    if (!e.builtin && selected === e.id) selected = null;
    await afterChange(e.builtin ? e.id : null, `${e.name} uninstalled.${wasShowing ? ` Back to ${currentThemeDef().label}.` : ''}`);
  } catch (err) { toast(err.message, 'crit'); }
}

function summary(e) {
  const c = e.contributes || { themes: [], agents: [], skills: [], tools: [] };
  const part = (n, one) => (n ? `${n} ${one}${n === 1 ? '' : 's'}` : null);
  return [part(c.themes.length, 'theme'), part(c.agents.length, 'agent'), part(c.skills.length, 'skill'), part(c.tools.length, 'tool')].filter(Boolean).join(', ');
}

/** "v1.2.0", a date as it is, or nothing when the add-on gives no version. */
const versionOf = (e) => (!e.version || e.version === '0.0.0' ? '' : /^\d{4}-/.test(e.version) ? e.version : `v${e.version}`);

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
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; search.dispatchEvent(new Event('input')); }
    else if (e.key === 'Enter') $('#ext-add-this')?.click();
  });
  const more = h('button', { class: 'btn sm', id: 'ext-add', title: 'From an address, a folder or a file', onclick: () => openAdd() }, icon('plus', 'sm'), 'Add…');
  const page = h('div', { class: 'ext-page' },
    h('section', { class: 'ext-side', 'aria-label': 'Extensions' },
      h('div', { class: 'ext-side-head' }, h('h2', {}, 'Extensions'), h('span', { class: 'grow' }), more),
      h('div', { class: 'ext-search' }, icon('search', 'sm'), search),
      h('div', { class: 'ext-filters', id: 'ext-filters', role: 'tablist', 'aria-label': 'Show' }),
      h('div', { class: 'ext-list scroll-y', id: 'ext-list', role: 'listbox', 'aria-label': 'Extensions' })),
    h('section', { class: 'ext-detail scroll-y', id: 'ext-detail', 'aria-live': 'polite' }));
  // A file dropped anywhere on the page is added like one that was chosen.
  page.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  page.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) { e.preventDefault(); add(f, more); } });
  view.replaceChildren(page);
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
  $('#ext-search').placeholder = filter === 'openvsx' ? 'Search VS Code themes on Open VSX' : 'Search, or paste an address to add';
}

function renderList() {
  const host = $('#ext-list');
  if (!host) return;
  if (filter === 'openvsx') return renderMarket(host);
  const shown = list.filter(matches);
  const none = () => h('div', { class: 'sp-empty' }, query ? `No extension matches "${query}". ` : filter === 'installed' ? 'Nothing installed yet. Pick something from All, or add your own. ' : 'Nothing here. ',
    h('button', { class: 'btn sm', onclick: () => openAdd(query) }, icon('plus', 'sm'), 'Add…'));
  const rows = ADDRESS.test(query) ? [addRow()] : shown.length ? [] : [none()];
  host.replaceChildren(...rows, ...shown.map((e) => {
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
  }));
}

/** The search is an address: offer to add what is there. */
const addRow = () => h('div', { class: 'ext-item' },
  h('span', { class: 'ext-glyph', 'aria-hidden': 'true' }, icon('plus')),
  h('div', { class: 'ext-text' }, h('div', { class: 'ext-name' }, h('b', {}, 'Add from here')), h('div', { class: 'ext-desc' }, query)),
  h('div', { class: 'ext-act' }, h('button', { class: 'btn sm primary', id: 'ext-add-this', onclick: (ev) => add(query, ev.currentTarget) }, 'Add')));

function renderMarket(host) {
  const rows = [h('p', { class: 'hint ext-note' }, 'Color themes made for VS Code, from Open VSX (open-vsx.org). Your search is sent there. Swarm converts a theme when it installs it.')];
  if (market.loading) rows.push(h('p', { class: 'sp-empty' }, 'Searching Open VSX…'));
  else if (market.error) rows.push(h('div', { class: 'notice crit' }, icon('alert'), h('div', { class: 'grow' }, market.error)));
  else if (!market.results.length) rows.push(h('p', { class: 'sp-empty' }, market.q == null ? '' : 'No themes found.'));
  for (const r of market.loading ? [] : market.results) {
    const btn = h('button', { class: 'btn sm primary' }, 'Install');
    btn.addEventListener('click', (ev) => { ev.stopPropagation(); add(r.page, btn); });
    rows.push(h('div', { class: 'ext-item', role: 'option', tabindex: 0, title: r.page },
      h('span', { class: 'ext-glyph', 'aria-hidden': 'true' }, icon('palette')),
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
    if (e.from && ['git', 'openvsx', 'folder'].includes(e.source)) actions.push(h('button', { class: 'btn', title: `Fetch it again from ${e.from}`, onclick: (ev) => add(e.from, ev.currentTarget) }, icon('refresh', 'sm'), 'Update…'));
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
      const known = live && agentInfo(`ext-${a.id}`);
      if (known) return agentCard(known);
      return h('div', { class: 'card ext-contrib' },
        h('div', { class: 'card-head' }, icon('bot', 'lg'), h('div', { class: 'grow' }, h('h3', {}, a.name),
          h('div', { class: 'sub mono', style: { marginBottom: 0 } }, `${a.command} ${a.args.join(' ')}`))),
        a.note ? h('p', { class: 'hint', style: { margin: '8px 0 0' } }, a.note) : null);
    })));
  }
  // Their names and descriptions arrive with the README.
  const skills = h('div', { class: 'check-list ext-skills' }, c.skills.map((s) => h('div', { class: 'check-row' }, h('span', { class: 't' }, s.split('/').pop()))));
  if (c.skills.length) {
    sections.push(h('div', { class: 'ext-section' }, h('h3', {}, 'Skills'),
      h('p', { class: 'hint' }, live ? 'Turn on what this conversation should follow. Every model and agent in Swarm can use them.' : 'Install and enable the extension to use them, with any model or agent in Swarm.'),
      skills));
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
        h('div', { class: 'muted' }, [e.publisher, versionOf(e), e.license, e.convertedFrom ? `made for ${e.convertedFrom}` : null, `from ${e.builtin ? CATALOG : e.from || SOURCES[e.source]}`].filter(Boolean).join(' · ')),
        h('p', { class: 'ext-lede' }, e.broken || e.description),
        e.notice ? h('p', { class: 'hint' }, e.notice) : null,
        h('div', { class: 'ext-actions' }, actions))),
    ...(e.categories || []).length ? [h('div', { class: 'ext-cats' }, e.categories.map((cat) => h('span', { class: 'badge' }, icon(CATEGORY_ICON[cat] || 'puzzle', 'sm'), cat)))] : [],
    ...sections,
    readme);
  if (!e.broken) {
    api(`/api/extensions/${encodeURIComponent(e.id)}`).then((d) => {
      if (selected !== e.id) return;
      if (d.skills && d.skills.length) skills.replaceChildren(...d.skills.map((s) => skillRow(s, live)));
      if (d.readme) readme.replaceChildren(h('h3', {}, 'Details'), renderMarkdown(d.readme));
    }).catch(() => {});
  }
}

/** A skill, with a box that turns it on for the conversation on screen. */
function skillRow(s, live) {
  const box = h('input', { type: 'checkbox', checked: (live && activeSkills().includes(s.id)) || undefined, disabled: !live || undefined });
  box.addEventListener('change', () => useSkills(box.checked ? [...activeSkills(), s.id] : activeSkills().filter((id) => id !== s.id)));
  return h('label', { class: 'check-row' }, box, h('span', { class: 't' }, h('b', {}, s.name),
    h('span', { class: 'sub', title: s.description }, s.description), s.scripts ? h('span', { class: 'sub' }, `Brings ${plural(s.scripts, 'script')}, for coding agents`) : null));
}

export function initExtensions() {
  on('page-extensions', ({ section } = {}) => {
    const want = { themes: 'Themes', agents: 'Agents', skills: 'Skills', tools: 'Tools' }[section];
    if (want) { filter = want; storage.set('extFilter', filter); }
    render();
    const s = $('#ext-search');
    if (s && !window.matchMedia('(max-width: 760px)').matches) s.focus();
  });
  on('theme-changed', () => { if (!$('#view-extensions').hidden) renderDetail(); });
  // Only what shows an agent is painted again: the list is asked for often, and the page would jump.
  on('agents-loaded', () => { if (!$('#view-extensions').hidden && list.some((e) => e.id === selected && e.contributes.agents.length)) renderDetail(); });
}

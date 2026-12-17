// ─── Files: the explorer and folder details ──────────────────────────────────
// The sidebar tree loads one folder when it is opened (/api/projects/:id/dir), so every
// folder can be opened however deep it is, and dot folders (.github, .claude) and
// generated ones (node_modules, dist) can be looked at too: see server/files.js. What is
// shown follows Settings → Editor & files → File explorer.
//
// The center of the Files page shows a folder in detail: breadcrumbs, every entry with
// its kind, size and date (sortable), and totals for everything inside it. Any file or
// folder's Properties shows its full details.

import { api, state, emit, on, activeProject } from './api.js';
import { $, $$, h, icon, toast, menu, dialog, fmtAgo, storage, debounce } from './ui.js';
import { openTab, closeTab, renameTab, allTabs, currentPage } from './layout.js';
import { openFile, createEntry, renameEntry, deleteEntry } from './workspace.js';
import { getPrefs, setPrefs } from './prefs.js';

const openDirs = new Set(storage.get('openDirs', []));
const dirs = new Map();   // folder path → listing, for the current project
let rootFailed = false;   // the project folder itself could not be read
let treeGen = 0;          // bumped on every reload, so a slow listing never lands in a newer tree

// ── Formatting ───────────────────────────────────────────────────────────────
export function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
const fmtDate = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const items = (n) => (n == null ? '' : `${n.toLocaleString()} item${n === 1 ? '' : 's'}`);

// File icons are tinted by language family so a folder can be scanned at a glance.
const TINTS = {
  yellow: 'js mjs cjs jsx json jsonc', blue: 'ts tsx mts cts py pyi go c h cpp cc hpp cs dart sql md mdx',
  orange: 'html htm xml svg rs swift java kt kts toml', purple: 'css scss sass less php vue svelte astro',
  green: 'sh bash zsh fish ps1 yml yaml env', red: 'rb gemfile lock', pink: 'png jpg jpeg gif webp ico bmp avif heic',
};
const TINT_BY_EXT = new Map(Object.entries(TINTS).flatMap(([c, exts]) => exts.split(' ').map((e) => [e, c])));
function fileIcon(e) {
  const ext = e.ext || ((/^\.env/.test(e.name) && 'env') || '');
  return icon('file', `ft ${TINT_BY_EXT.has(ext) ? `ft-${TINT_BY_EXT.get(ext)}` : ''}`);
}
const entryIcon = (e, open = false) => (e.type === 'directory' ? icon(open ? 'folder-open' : 'files', 'ft-dir') : fileIcon(e));

function describe(e) {
  return [
    e.path || activeProject()?.name,
    [e.kind, e.type === 'directory' ? items(e.items) : fmtBytes(e.size)].filter(Boolean).join(' · '),
    e.mtime ? `Modified ${fmtDate(e.mtime)}` : null,
    e.ignored ? 'Generated or vendored: left out of folder totals and file search' : null,
    e.broken ? 'Broken link' : e.link ? 'Link' : null,
  ].filter(Boolean).join('\n');
}

const visible = (e) => { const x = getPrefs().explorer; return (x.showHidden || !e.hidden) && (x.showIgnored || !e.ignored); };

async function fetchDir(rel) {
  if (dirs.has(rel)) return dirs.get(rel);
  const d = await api(`/api/projects/${state.projectId}/dir?path=${encodeURIComponent(rel)}`);
  dirs.set(rel, d);
  return d;
}

/**
 * Files also come and go outside Swarm: a terminal, another editor, git. Read the folders on
 * screen again and repaint only when something is different.
 */
let checking = false;
async function checkForChanges() {
  if (checking || !state.projectId || document.hidden || currentPage() !== 'files') return;
  checking = true;
  const projectId = state.projectId;
  const gen = treeGen;
  try {
    if (rootFailed) { await loadTree(); return; }
    emit('files-check');
    let changed = false;
    for (const rel of [...dirs.keys()].slice(0, 40)) {
      let d = null;
      try { d = await api(`/api/projects/${projectId}/dir?path=${encodeURIComponent(rel)}`); } catch (e) { /* the folder went away */ }
      if (state.projectId !== projectId || gen !== treeGen) return;
      if (JSON.stringify(d) === JSON.stringify(dirs.get(rel))) continue;
      changed = true;
      if (d) dirs.set(rel, d); else dirs.delete(rel);
    }
    if (changed) {
      const tree = $('#file-tree');
      const { scrollTop } = tree.parentElement;
      const focused = tree.contains(document.activeElement) ? document.activeElement.dataset.path : null;
      await loadTree({ keepListings: true });
      requestAnimationFrame(() => {
        tree.parentElement.scrollTop = scrollTop;
        if (focused) [...tree.querySelectorAll('.tree-row')].find((r) => r.dataset.path === focused)?.focus({ preventScroll: true });
      });
    }
  } finally { checking = false; }
}

// ── Tree ─────────────────────────────────────────────────────────────────────
export async function loadTree({ keepListings = false } = {}) {
  const host = $('#file-tree');
  if (!keepListings) dirs.clear();
  const gen = ++treeGen;
  paintHeader();
  if (!state.projectId) {
    host.replaceChildren(h('p', { class: 'sp-empty' }, 'No folder open.'),
      h('button', { class: 'btn sm', onclick: () => import('./workspace.js').then((w) => w.openFolder()) }, icon('folder-open', 'sm'), 'Open folder…'));
    return;
  }
  try {
    const d = await fetchDir('');
    if (gen !== treeGen) return;
    rootFailed = false;
    const shown = d.entries.filter(visible);
    host.replaceChildren(...shown.map((e) => treeNode(e, 0, gen)),
      ...(d.truncated ? [h('p', { class: 'sp-empty' }, `Showing the first ${d.entries.length.toLocaleString()} of ${d.total.toLocaleString()} entries.`)] : []),
      ...(shown.length ? [] : [h('p', { class: 'sp-empty' }, d.entries.length ? 'Everything here is hidden by the explorer settings.' : 'This folder is empty.')]));
  } catch (e) {
    if (gen !== treeGen) return;
    rootFailed = true;
    host.replaceChildren(h('p', { class: 'sp-empty' }, e.message));
  }
  if (gen === treeGen) refreshFolderView();
}

function treeNode(e, depth, gen) {
  const isDir = e.type === 'directory';
  const showDetails = getPrefs().explorer.showDetails;
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': `Actions for ${e.name}`, tabindex: -1 }, icon('more', 'sm'));
  const row = h('div', {
    class: `tree-row${e.ignored ? ' dim' : ''}${e.hidden ? ' hid' : ''}`, style: { paddingLeft: `${6 + depth * 12}px` },
    title: describe(e), role: 'treeitem', tabindex: 0, 'aria-level': depth + 1, 'aria-expanded': isDir ? 'false' : undefined,
  },
  isDir ? icon('chev-right', 'chev') : h('span', { class: 'chev-gap' }),
  entryIcon(e),
  h('span', { class: 't' }, e.name),
  showDetails ? h('span', { class: 'tmeta' }, isDir ? (e.items == null ? '' : String(e.items)) : fmtBytes(e.size)) : null,
  h('span', { class: 'acts' }, more));
  row.dataset.path = e.path;
  row.dataset.type = e.type;
  more.addEventListener('click', (ev) => { ev.stopPropagation(); entryMenu(more, e); });
  row.addEventListener('contextmenu', (ev) => { ev.preventDefault(); entryMenu(row, e); });
  if (!isDir) {
    row.addEventListener('click', () => openFile(e.path));
    row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openFile(e.path); });
    return row;
  }
  const kids = h('div', { role: 'group', hidden: true });
  let built = false;
  const expand = async () => {
    kids.hidden = false;
    row.classList.add('open');
    row.setAttribute('aria-expanded', 'true');
    row.querySelector('.ft-dir').replaceWith(entryIcon(e, true));
    openDirs.add(e.path);
    storage.set('openDirs', [...openDirs].slice(-300));
    if (built) return;
    built = true;
    kids.replaceChildren(h('div', { class: 'tree-row muted', style: { paddingLeft: `${24 + depth * 12}px` } }, 'Loading…'));
    try {
      const d = await fetchDir(e.path);
      if (gen !== treeGen) return;
      const shown = d.entries.filter(visible);
      kids.replaceChildren(...shown.map((c) => treeNode(c, depth + 1, gen)),
        ...(d.truncated ? [h('div', { class: 'tree-row muted', style: { paddingLeft: `${24 + depth * 12}px` } }, `First ${d.entries.length.toLocaleString()} of ${d.total.toLocaleString()} shown`)] : []),
        ...(shown.length ? [] : [h('div', { class: 'tree-row muted', style: { paddingLeft: `${24 + depth * 12}px` } }, d.entries.length ? 'Only hidden items' : 'Empty')]));
    } catch (err) {
      built = false;
      kids.replaceChildren(h('div', { class: 'tree-row muted', style: { paddingLeft: `${24 + depth * 12}px` } }, err.message));
    }
  };
  const collapse = () => {
    kids.hidden = true;
    row.classList.remove('open');
    row.setAttribute('aria-expanded', 'false');
    row.querySelector('.ft-dir').replaceWith(entryIcon(e, false));
    openDirs.delete(e.path);
    storage.set('openDirs', [...openDirs].slice(-300));
  };
  row._expand = expand;
  row._collapse = collapse;
  row.addEventListener('click', () => (kids.hidden ? expand() : collapse()));
  row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') (kids.hidden ? expand() : collapse()); });
  row.addEventListener('dblclick', () => openFolderView(e.path));
  if (openDirs.has(e.path)) expand();
  return h('div', {}, row, kids);
}

/** Arrow keys move through the visible rows; right and left open and close folders. */
function treeKeys(ev) {
  const row = ev.target.closest('.tree-row[tabindex]');
  if (!row) return;
  const rows = $$('#file-tree .tree-row[tabindex], #file-results .tree-row[tabindex]').filter((r) => r.offsetParent !== null);
  const i = rows.indexOf(row);
  if (ev.key === 'ArrowDown' && rows[i + 1]) { ev.preventDefault(); rows[i + 1].focus(); }
  else if (ev.key === 'ArrowUp' && rows[i - 1]) { ev.preventDefault(); rows[i - 1].focus(); }
  else if (ev.key === 'ArrowRight' && row._expand && !row.classList.contains('open')) { ev.preventDefault(); row._expand(); }
  else if (ev.key === 'ArrowLeft' && row._collapse && row.classList.contains('open')) { ev.preventDefault(); row._collapse(); }
}

function collapseAll() {
  openDirs.clear();
  storage.set('openDirs', []);
  loadTree();
}

/** Open the folders above a path, then highlight it. */
async function reveal(rel) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) openDirs.add(parts.slice(0, i).join('/'));
  clearFilter();
  await loadTree();
  // Folders expand asynchronously; wait for the row to exist.
  for (let tries = 0; tries < 20; tries++) {
    const row = $$('#file-tree .tree-row').find((r) => r.dataset.path === rel);
    if (row) { row.scrollIntoView({ block: 'center' }); row.focus(); return; }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function paintHeader() {
  const p = activeProject();
  const title = $('#explorer-title');
  title.textContent = p ? p.name : 'Explorer';
  title.title = p ? `${p.folderPath}\nShow this folder's details` : '';
}

// ── Filter ───────────────────────────────────────────────────────────────────
let findGen = 0;
const runFind = debounce(async (q) => {
  const gen = ++findGen;
  const host = $('#file-results');
  if (!q) { host.hidden = true; $('#file-tree').hidden = false; return; }
  host.hidden = false;
  $('#file-tree').hidden = true;
  host.replaceChildren(h('p', { class: 'sp-empty' }, 'Searching…'));
  try {
    const d = await api(`/api/projects/${state.projectId}/find?q=${encodeURIComponent(q)}`);
    if (gen !== findGen) return;
    const rows = d.results.filter(visible).map((r) => {
      const dir = r.path.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : '';
      const row = h('div', { class: 'tree-row result', role: 'option', tabindex: 0, title: r.path },
        entryIcon(r), h('span', { class: 't' }, r.name, dir ? h('span', { class: 'tdir' }, dir) : null));
      const go = () => (r.type === 'directory' ? (reveal(r.path), openFolderView(r.path)) : openFile(r.path));
      row.addEventListener('click', go);
      row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
      row.addEventListener('contextmenu', (ev) => { ev.preventDefault(); entryMenu(row, r); });
      return row;
    });
    host.replaceChildren(...(rows.length ? rows : [h('p', { class: 'sp-empty' }, `Nothing named "${q}".`)]),
      ...(d.partial ? [h('p', { class: 'sp-empty' }, 'Large folder: only part of it was searched. Type more of the name.')] : []));
  } catch (e) { if (gen === findGen) host.replaceChildren(h('p', { class: 'sp-empty' }, e.message)); }
}, 200);

function clearFilter() {
  const input = $('#file-filter');
  if (input && input.value) { input.value = ''; runFind(''); }
}

// ── Menus and properties ─────────────────────────────────────────────────────
function entryMenu(anchor, e) {
  const isDir = e.type === 'directory';
  const root = activeProject().folderPath;
  const win = /^([a-z]:|\\\\)/i.test(root);
  const full = `${root.replace(/[\\/]$/, '')}${win ? '\\' : '/'}${win ? e.path.replace(/\//g, '\\') : e.path}`;
  menu(anchor, [
    ...(isDir ? [
      { label: 'Show folder details', icon: 'list', onclick: () => openFolderView(e.path) },
      { label: 'New file here', icon: 'file-plus', onclick: () => createEntry(false, `${e.path}/`) },
      { label: 'New folder here', icon: 'folder-plus', onclick: () => createEntry(true, `${e.path}/`) },
    ] : [
      { label: 'Open', icon: 'file', onclick: () => openFile(e.path) },
    ]),
    { label: 'Properties', icon: 'info', onclick: () => showProperties(e.path) },
    'sep',
    { label: 'Rename / move', icon: 'pencil', onclick: () => renameEntry(e.path) },
    { label: 'Copy path', icon: 'copy', onclick: () => navigator.clipboard.writeText(full).then(() => toast('Path copied')) },
    { label: 'Copy relative path', icon: 'copy', onclick: () => navigator.clipboard.writeText(e.path).then(() => toast('Relative path copied')) },
    ...(state.auth.loopback ? [{ label: revealLabel(), icon: 'external', onclick: () => revealInOs(e.path) }] : []),
    'sep',
    { label: 'Delete', icon: 'trash', danger: true, onclick: () => deleteEntry(e.path) },
  ]);
}

const revealLabel = () => (navigator.platform.includes('Mac') ? 'Show in Finder' : navigator.platform.includes('Win') ? 'Show in File Explorer' : 'Show in file manager');

async function revealInOs(rel) {
  try { await api(`/api/projects/${state.projectId}/reveal`, { method: 'POST', body: { path: rel } }); } catch (e) { toast(e.message, 'crit'); }
}

export async function showProperties(rel) {
  let d;
  try { d = (await api(`/api/projects/${state.projectId}/stat?path=${encodeURIComponent(rel)}`)).entry; } catch (e) { return toast(e.message, 'crit'); }
  const isDir = d.type === 'directory';
  const rows = [
    ['Name', d.name],
    ['Kind', d.kind],
    ['Location', d.absolute],
    isDir ? ['Contains', items(d.items)] : ['Size', d.size == null ? '—' : `${fmtBytes(d.size)} (${d.size.toLocaleString()} bytes)`],
    !isDir && d.lines != null ? ['Lines', d.lines.toLocaleString()] : null,
    !isDir && d.binary ? ['Content', 'Binary'] : null,
    ['Modified', `${fmtDate(d.mtime)} (${fmtAgo(d.mtime)})`],
    d.birthtime ? ['Created', fmtDate(d.birthtime)] : null,
    ['Permissions', h('span', { class: 'mono' }, d.permissions)],
    d.link ? ['Link to', d.target || 'unreadable'] : null,
  ].filter(Boolean);
  const body = h('dl', { class: 'props' }, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
  const out = await dialog({
    title: d.name || activeProject()?.name || 'Properties', body,
    actions: [
      { label: 'Copy path', value: 'copy' },
      isDir ? { label: 'Show details', value: 'folder' } : { label: 'Open', value: 'open', primary: !d.binary },
      { label: 'Close', value: null, primary: isDir || d.binary },
    ],
  });
  if (out === 'copy') navigator.clipboard.writeText(d.absolute).then(() => toast('Path copied'));
  if (out === 'open') openFile(rel);
  if (out === 'folder') openFolderView(rel);
}

function viewMenu(anchor) {
  const x = getPrefs().explorer;
  const flip = (key) => () => setPrefs({ explorer: { [key]: !x[key] } });
  menu(anchor, [
    { header: 'Show' },
    { label: `${x.showHidden ? '✓ ' : ''}Hidden files (.github, .env…)`, icon: 'eye', onclick: flip('showHidden') },
    { label: `${x.showIgnored ? '✓ ' : ''}Generated folders (node_modules…)`, icon: 'layers', onclick: flip('showIgnored') },
    { label: `${x.showDetails ? '✓ ' : ''}Sizes and item counts`, icon: 'list', onclick: flip('showDetails') },
    'sep',
    { label: 'Folder details', icon: 'info', onclick: () => openFolderView('') },
    { label: 'Collapse all folders', icon: 'chevrons-up', onclick: collapseAll },
    ...(state.auth.loopback && state.projectId ? [{ label: revealLabel(), icon: 'external', onclick: () => revealInOs('') }] : []),
    { label: 'Explorer settings…', icon: 'sliders', onclick: () => import('./layout.js').then((l) => l.setPage('settings', { section: 'editor' })) },
  ]);
}

// ── Folder details (center of the Files page) ────────────────────────────────
const FOLDER_TAB = 'folder';
let folderPath = '';
let sort = storage.get('folderSort', { key: 'name', dir: 1 });
let folderGen = 0;

/** Show a folder in detail, in the Files page's center. One tab, reused as you move around. */
export function openFolderView(rel = '') {
  if (!state.projectId) return;
  folderPath = rel;
  const title = rel ? rel.split('/').pop() : activeProject().name;
  openTab({ id: FOLDER_TAB, kind: 'folder', title, tooltip: rel || activeProject().folderPath, icon: 'files', onActivate: () => renderFolder() });
  renameTab(FOLDER_TAB, FOLDER_TAB, title);
}

function refreshFolderView() {
  if (allTabs().some((t) => t.id === FOLDER_TAB) && !$('#view-folder').hidden) renderFolder();
}

async function renderFolder() {
  const view = $('#view-folder');
  view.hidden = false;
  const gen = ++folderGen;
  const p = activeProject();
  if (!p) return;
  const crumbs = [{ name: p.name, path: '' }, ...folderPath.split('/').filter(Boolean).map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') }))];
  const bar = h('div', { class: 'editor-bar folder-bar' },
    h('nav', { class: 'crumbs', 'aria-label': 'Folder path' }, crumbs.flatMap((c, i) => [
      i ? icon('chev-right', 'sm') : null,
      h('button', { class: `crumb ${i === crumbs.length - 1 ? 'on' : ''}`, onclick: () => openFolderView(c.path), title: c.path || p.folderPath }, i === 0 ? icon('folder-open', 'sm') : null, c.name),
    ])),
    folderPath ? h('button', { class: 'btn sm', title: 'Up one folder', onclick: () => openFolderView(folderPath.split('/').slice(0, -1).join('/')) }, icon('arrow-up', 'sm'), 'Up') : null,
    h('button', { class: 'btn sm', title: 'New file in this folder', onclick: () => createEntry(false, folderPath ? `${folderPath}/` : '') }, icon('file-plus', 'sm'), 'New file'),
    h('button', { class: 'btn sm', title: 'New folder in this folder', onclick: () => createEntry(true, folderPath ? `${folderPath}/` : '') }, icon('folder-plus', 'sm'), 'New folder'),
    state.auth.loopback ? h('button', { class: 'icon-btn sm', title: revealLabel(), onclick: () => revealInOs(folderPath) }, icon('external', 'sm')) : null,
    h('button', { class: 'icon-btn sm', title: 'Read the folder again', onclick: () => { dirs.delete(folderPath); renderFolder(); } }, icon('refresh', 'sm')));
  const body = h('div', { class: 'page-inner folder-inner' }, h('p', { class: 'hint' }, 'Reading the folder…'));
  view.replaceChildren(bar, h('div', { class: 'page' }, body));
  const crumbBar = bar.querySelector('.crumbs');
  crumbBar.scrollLeft = crumbBar.scrollWidth;   // a long path keeps the current folder in view

  let d;
  try { dirs.delete(folderPath); d = await fetchDir(folderPath); } catch (e) {
    if (gen === folderGen) body.replaceChildren(h('div', { class: 'notice crit' }, icon('alert'), h('div', { class: 'grow' }, e.message),
      h('button', { class: 'btn sm', onclick: () => openFolderView('') }, 'Go to the top')));
    return;
  }
  if (gen !== folderGen) return;
  const shown = d.entries.filter(visible);
  const hiddenCount = d.entries.length - shown.length;
  const nDirs = shown.filter((e) => e.type === 'directory').length;
  const nFiles = shown.length - nDirs;
  const totals = h('p', { class: 'folder-sub' }, 'Adding up everything inside…');
  body.replaceChildren(
    h('div', { class: 'folder-head' },
      h('h2', {}, crumbs[crumbs.length - 1].name),
      h('span', { class: 'muted' }, [
        `${nDirs.toLocaleString()} folder${nDirs === 1 ? '' : 's'}, ${nFiles.toLocaleString()} file${nFiles === 1 ? '' : 's'}`,
        hiddenCount ? ` · ${hiddenCount} hidden by the explorer settings` : '',
        d.truncated ? ` · first ${d.entries.length.toLocaleString()} of ${d.total.toLocaleString()}` : '',
      ].join(''))),
    totals,
    shown.length ? entriesTable(shown) : h('div', { class: 'card' }, h('p', { class: 'sub', style: { margin: 0 } }, d.entries.length ? 'Everything here is hidden by the explorer settings (Settings → Editor & files).' : 'This folder is empty.')),
    h('div', { class: 'folder-extra', id: 'folder-extra' }));

  try {
    const s = await api(`/api/projects/${state.projectId}/summary?path=${encodeURIComponent(folderPath)}`);
    if (gen !== folderGen) return;
    totals.replaceChildren(...[
      `Everything inside: ${s.files.toLocaleString()} file${s.files === 1 ? '' : 's'} in ${s.folders.toLocaleString()} folder${s.folders === 1 ? '' : 's'}, ${fmtBytes(s.bytes)}${s.partial ? ' (so far: a very large folder)' : ''}.`,
      s.newest ? [' Last change: ', h('button', { class: 'link-btn', onclick: () => openFile(s.newest.path) }, s.newest.path), `, ${fmtAgo(s.newest.mtime)}.`] : '',
      s.skippedCount ? h('span', { class: 'muted' }, ` Not counted: ${s.skipped.slice(0, 4).join(', ')}${s.skippedCount > 4 ? ` and ${s.skippedCount - 4} more` : ''}.`) : '',
    ].flat());
    const extra = $('#folder-extra');
    if (!extra) return;
    if (s.kinds.length) {
      extra.append(h('div', { class: 'card' }, h('h3', {}, 'By kind'),
        h('table', { class: 'data' }, h('thead', {}, h('tr', {}, h('th', {}, 'Kind'), h('th', { class: 'r' }, 'Files'), h('th', { class: 'r' }, 'Size'), h('th', { class: 'r' }, 'Share'))),
          h('tbody', {}, s.kinds.slice(0, 10).map((k) => h('tr', {}, h('td', {}, k.kind), h('td', { class: 'r' }, k.files.toLocaleString()),
            h('td', { class: 'r' }, fmtBytes(k.bytes)), h('td', { class: 'r' }, s.bytes ? `${Math.round((k.bytes / s.bytes) * 100)}%` : '—')))))));
    }
    if (s.largest.length) {
      extra.append(h('div', { class: 'card' }, h('h3', {}, 'Largest files'),
        h('table', { class: 'data' }, h('tbody', {}, s.largest.map((f) => h('tr', {},
          h('td', { class: 'wrap' }, h('button', { class: 'link-btn', title: f.path, onclick: () => openFile(f.path) }, f.path)),
          h('td', { class: 'r' }, fmtBytes(f.size))))))));
    }
  } catch (e) { if (gen === folderGen) totals.textContent = ''; }
}

function entriesTable(list) {
  const cols = [['name', 'Name'], ['kind', 'Kind'], ['size', 'Size'], ['mtime', 'Modified']];
  const val = (e, k) => (k === 'size' ? (e.type === 'directory' ? -1 : e.size || 0) : k === 'mtime' ? e.mtime || 0 : String(e[k] || '').toLowerCase());
  const sorted = [...list].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;   // folders first, always
    const x = val(a, sort.key); const y = val(b, sort.key);
    return (x < y ? -1 : x > y ? 1 : a.name.localeCompare(b.name, undefined, { numeric: true })) * sort.dir;
  });
  const head = h('tr', {}, cols.map(([k, label]) => {
    const on = sort.key === k;
    const th = h('th', { class: `sortable ${k === 'size' ? 'r' : ''}`, 'aria-sort': on ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none' },
      h('button', { class: 'th-btn', onclick: () => { sort = { key: k, dir: on ? -sort.dir : 1 }; storage.set('folderSort', sort); renderFolder(); } },
        label, on ? h('span', { class: 'sort-arrow' }, sort.dir > 0 ? '↑' : '↓') : null));
    return th;
  }), h('th', {}, ''));
  const rows = sorted.map((e) => {
    const isDir = e.type === 'directory';
    const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': `Actions for ${e.name}` }, icon('more', 'sm'));
    const tr = h('tr', { class: `entry${e.ignored ? ' dim' : ''}`, tabindex: 0, title: describe(e) },
      h('td', { class: 'name' }, h('span', { class: 'name-in' }, entryIcon(e), h('span', { class: 'nm' }, e.name), e.link ? h('span', { class: 'badge' }, 'link') : null)),
      h('td', { class: 'muted' }, e.kind),
      h('td', { class: 'r' }, isDir ? items(e.items) : fmtBytes(e.size)),
      h('td', { class: 'muted', title: fmtDate(e.mtime) }, e.mtime ? fmtAgo(e.mtime) : '—'),
      h('td', { class: 'r acts-cell' }, more));
    const go = () => (isDir ? openFolderView(e.path) : openFile(e.path));
    tr.addEventListener('click', (ev) => { if (!ev.target.closest('.icon-btn')) go(); });
    tr.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
    tr.addEventListener('contextmenu', (ev) => { ev.preventDefault(); entryMenu(tr, e); });
    more.addEventListener('click', () => entryMenu(more, e));
    return tr;
  });
  return h('div', { class: 'card table-card' }, h('div', { class: 'table-wrap' }, h('table', { class: 'data entries' }, h('thead', {}, head), h('tbody', {}, rows))));
}

// ── Wiring ───────────────────────────────────────────────────────────────────
export function initExplorer() {
  $('#btn-new-file').addEventListener('click', () => createEntry(false));
  $('#btn-new-folder').addEventListener('click', () => createEntry(true));
  $('#btn-refresh-tree').addEventListener('click', loadTree);
  $('#btn-collapse-tree').addEventListener('click', collapseAll);
  $('#btn-explorer-view').addEventListener('click', (e) => viewMenu(e.currentTarget));
  $('#explorer-title').addEventListener('click', () => openFolderView(''));
  $('#file-tree').addEventListener('keydown', treeKeys);
  $('#file-results').addEventListener('keydown', treeKeys);
  const filter = $('#file-filter');
  filter.addEventListener('input', () => runFind(state.projectId ? filter.value.trim() : ''));
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); clearFilter(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); $('#file-results .tree-row')?.focus(); }
  });
  on('files-changed', () => loadTree());
  window.addEventListener('focus', checkForChanges);
  document.addEventListener('visibilitychange', checkForChanges);
  setInterval(checkForChanges, 4000);
  on('project-changed', () => {
    clearFilter();
    if (allTabs().some((t) => t.id === FOLDER_TAB)) closeTab(FOLDER_TAB);
    folderPath = '';
    loadTree().then(() => { if (currentPage() === 'files' && state.projectId) openFolderView(''); });
  });
  // Listings are kept: only what is shown changes.
  on('prefs-changed', ({ groups } = {}) => { if (!groups || groups.includes('explorer')) loadTree({ keepListings: true }); });
  // The Files page with nothing open shows the folder itself, not an empty stage.
  on('page-changed', (p) => { if (p === 'files' && state.projectId && !allTabs().length) openFolderView(folderPath); });
}

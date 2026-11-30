// ─── Projects, chats, explorer, editor, preview ──────────────────────────────

import { api, state, emit, on, activeProject } from './api.js';
import { $, $$, h, icon, toast, menu, dialog, confirmDialog, promptDialog, fmtAgo, storage, escapeHtml } from './ui.js';
import { openTab, closeTab, setTabDirty, tabExists, renameTab, allTabs } from './layout.js';
import { getPrefs } from './prefs.js';

// ── Projects ─────────────────────────────────────────────────────────────────
export async function loadProjects() {
  try {
    const d = await api('/api/projects');
    state.projects = d.projects || [];
  } catch (e) { state.projects = []; }
  const saved = storage.get('projectId', null);
  if (state.projectId == null && saved && state.projects.some((p) => p.id === saved)) state.projectId = saved;
  if (state.projectId && !state.projects.some((p) => p.id === state.projectId)) state.projectId = null;
  paintProject();
  return state.projects;
}

function paintProject() {
  const p = activeProject();
  $('#project-name').textContent = p ? p.name : 'Open a folder';
  $('#btn-project').title = p ? p.folderPath : 'Open a folder to work in';
  $('#btn-project').classList.toggle('empty', !p);
  $('#explorer-title').textContent = p ? p.name : 'Explorer';
}

export async function selectProject(id) {
  if (id === state.projectId) return;
  // Unsaved editor changes belong to the old project.
  const dirty = allTabs().filter((t) => t.kind === 'file' && t.dirty);
  if (dirty.length && !(await confirmDialog('Discard unsaved changes?', `${dirty.length} open file${dirty.length === 1 ? ' has' : 's have'} unsaved changes in ${activeProject()?.name}.`, { confirm: 'Discard', danger: true }))) return;
  for (const t of [...allTabs()].filter((x) => x.kind === 'file')) { t.dirty = false; await closeTab(t.id); }
  docs.clear();
  state.projectId = id || null;
  state.chatId = null;
  storage.set('projectId', state.projectId);
  paintProject();
  state.agentSessionId = null;
  emit('project-changed', activeProject());
  await Promise.all([loadChats({ select: true }), loadTree()]);
}

export async function addProject(folderPath) {
  try {
    const d = await api('/api/projects', { method: 'POST', body: { folderPath, name: folderPath.split(/[\\/]/).filter(Boolean).pop() } });
    await loadProjects();
    await selectProject(d.project.id);
    toast(`Reading ${d.project.name} so answers can use its code…`);
    api(`/api/projects/${d.project.id}/reindex`, { method: 'POST', body: {} })
      .then(() => toast(`${d.project.name} is ready`, 'good')).catch(() => {});
  } catch (e) { toast(e.message, 'crit'); }
}

export async function openFolder() {
  // The desktop app's own folder chooser (macOS and Windows).
  const { pickFolderNative } = await import('./desktop.js');
  const native = await pickFolderNative();
  if (native) return addProject(native);
  if (native === null) return undefined;   // the chooser was cancelled
  // In a browser: the server's Finder dialog on macOS; a typed path everywhere else.
  try {
    const d = await api('/api/system/pick-folder', { method: 'POST', body: {} });
    if (d.folderPath) return addProject(d.folderPath);
  } catch (e) { /* not macOS, cancelled, or remote */ }
  const p = await promptDialog('Open folder', { label: 'Folder path', placeholder: '/Users/you/code/my-app', confirm: 'Open', hint: 'The folder becomes a project: its files are indexed so answers can use your codebase.' });
  if (p) addProject(p);
}

export function projectMenu(anchor) {
  // Nothing to choose between yet: go straight to the folder chooser.
  if (!state.projects.length) return openFolder();
  menu(anchor, [
    { header: 'Recent folders' },
    ...state.projects.map((p) => ({ label: `${p.id === state.projectId ? '✓ ' : ''}${p.name}`, icon: 'files', onclick: () => selectProject(p.id) })),
    'sep',
    { label: 'Open folder…', icon: 'folder-open', onclick: openFolder },
    ...(state.projectId ? [
      { label: 'Read the code again', icon: 'refresh', onclick: async () => { toast(`Reading ${activeProject().name} again…`); await api(`/api/projects/${state.projectId}/reindex`, { method: 'POST', body: {} }).catch((e) => toast(e.message, 'crit')); toast('Up to date', 'good'); } },
      { label: 'Close folder', icon: 'x', onclick: () => selectProject(null) },
      { label: 'Remove from recent', icon: 'trash', danger: true, onclick: async () => {
        if (!(await confirmDialog('Remove from recent folders?', `"${activeProject().name}" and its conversations leave Swarm. Files on disk are not touched.`, { confirm: 'Remove', danger: true }))) return;
        await api(`/api/projects/${state.projectId}`, { method: 'DELETE' });
        await selectProject(null); await loadProjects();
      } },
    ] : []),
  ]);
}

// ── Chats ────────────────────────────────────────────────────────────────────
export async function ensureGlobalSession() {
  state.sessionId = storage.get('sessionId', null);
  if (state.sessionId) {
    try { await api(`/api/session/${state.sessionId}`); return; } catch (e) { state.sessionId = null; }
  }
  try {
    const d = await api('/api/session', { method: 'POST', body: { mode: 'simple', model: 'auto' } });
    state.sessionId = d.session.id;
    storage.set('sessionId', state.sessionId);
  } catch (e) { /* offline */ }
}

/**
 * The sidebar's conversation list: chats (Auto / Multi-agent) and agent conversations
 * for this project, newest first. `select` re-opens the current one (after a project
 * switch or at start-up); a plain refresh leaves what is on screen alone, so a finished
 * answer keeps its live stats instead of being re-rendered from stored history.
 */
export async function loadChats({ select = false } = {}) {
  const list = $('#chat-list');
  if (!state.projectId) {
    list.replaceChildren(h('p', { class: 'sp-empty' }, 'Conversations are kept per folder. Open one above and answers can use its code, and coding agents can work in it.'));
    if (select) emit('chat-selected', null);
    return;
  }
  const agents = await import('./agents.js');
  let chats = [];
  let sessions = [];
  [chats, sessions] = await Promise.all([
    api(`/api/projects/${state.projectId}/chats`).then((d) => d.chats || []).catch(() => []),
    agents.listAgentSessions(),
  ]);
  state.chats = chats;
  const rows = [
    ...chats.map((c) => ({ kind: 'chat', at: c.updatedAt || 0, c })),
    ...sessions.map((a) => ({ kind: 'agent', at: a.updatedAt || 0, a })),
  ].sort((x, y) => y.at - x.at);
  if (select && !state.agentSessionId && !state.chatId && chats.length) state.chatId = [...chats].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0].id;
  list.replaceChildren(...(rows.length ? rows.map((r) => (r.kind === 'chat' ? chatRow(r.c) : agentRow(r.a, agents)))
    : [h('p', { class: 'sp-empty' }, 'No conversations yet. Ask something below to start one.')]));
  if (select) {
    if (state.agentSessionId && sessions.some((a) => a.id === state.agentSessionId)) emit('agent-session-selected', state.agentSessionId);
    else { state.agentSessionId = null; emit('chat-selected', state.chatId); }
  }
}

function markOn(row) { for (const r of $$('#chat-list .list-item')) r.classList.toggle('on', r === row); }

function chatRow(c) {
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': 'Conversation actions' }, icon('more', 'sm'));
  const row = h('div', { class: `list-item ${!state.agentSessionId && c.id === state.chatId ? 'on' : ''}`, role: 'button', tabindex: 0 },
    icon('chat', 'sm'),
    h('span', { class: 't' }, c.title || 'Untitled', h('span', { class: 'sub' }, `${c.messageCount || (c.history || []).length || 0} messages · ${fmtAgo(c.updatedAt)}`)),
    h('span', { class: 'acts' }, more));
  const select = () => { state.chatId = c.id; state.agentSessionId = null; markOn(row); emit('chat-selected', c.id); emit('open-view', 'chat'); };
  row.addEventListener('click', select);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter') select(); });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    menu(more, [
      { label: 'Rename', icon: 'pencil', onclick: async () => {
        const t = await promptDialog('Rename conversation', { value: c.title || '', confirm: 'Rename' });
        if (t) { await api(`/api/projects/${state.projectId}/chats/${c.id}`, { method: 'PATCH', body: { title: t } }); loadChats(); }
      } },
      { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
        if (!(await confirmDialog('Delete conversation?', `"${c.title || 'Untitled'}" and its history will be deleted.`, { confirm: 'Delete', danger: true }))) return;
        await api(`/api/projects/${state.projectId}/chats/${c.id}`, { method: 'DELETE' });
        if (state.chatId === c.id) { state.chatId = null; emit('chat-selected', null); }
        loadChats();
      } },
    ]);
  });
  return row;
}

function agentRow(a, agents) {
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': 'Conversation actions' }, icon('more', 'sm'));
  const name = (agents.agentCatalog().find((x) => x.id === a.agent) || {}).name || a.agent;
  const row = h('div', { class: `list-item ${a.id === state.agentSessionId ? 'on' : ''}`, role: 'button', tabindex: 0 },
    icon(a.status === 'running' ? 'refresh' : 'bot', `sm ${a.status === 'running' ? 'spin' : ''}`),
    h('span', { class: 't' }, a.title, h('span', { class: 'sub' }, `${name} · ${a.turns || 0} turn${a.turns === 1 ? '' : 's'} · ${fmtAgo(a.updatedAt)}`)),
    h('span', { class: 'acts' }, more));
  const select = () => { markOn(row); emit('agent-session-selected', a.id); emit('open-view', 'chat'); };
  row.addEventListener('click', select);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter') select(); });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    menu(more, [
      { label: 'Rename', icon: 'pencil', onclick: async () => {
        const t = await promptDialog('Rename conversation', { value: a.title || '', confirm: 'Rename' });
        if (t) { await agents.renameAgentSession(a.id, t); loadChats(); }
      } },
      { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
        if (!(await confirmDialog('Delete conversation?', `"${a.title}" leaves the list. Files the agent changed stay changed.`, { confirm: 'Delete', danger: true }))) return;
        await agents.deleteAgentSession(a.id);
        if (!state.agentSessionId) emit('chat-selected', state.chatId);
        loadChats();
      } },
    ]);
  });
  return row;
}

export async function newChat() {
  if (!state.projectId) {
    const d = await api('/api/session', { method: 'POST', body: { mode: 'simple', model: 'auto' } });
    state.sessionId = d.session.id;
    storage.set('sessionId', state.sessionId);
    emit('chat-selected', null);
    return;
  }
  // The chat is created with the first message (ensureChat), so an empty "New chat"
  // never piles up in the list.
  state.chatId = null;
  state.agentSessionId = null;
  emit('chat-selected', null);
  loadChats();
}

/** Called by chat before the first message in a project with no chat selected. */
export async function ensureChat(firstMessage) {
  if (!state.projectId || state.chatId) return;
  const title = firstMessage.length > 48 ? `${firstMessage.slice(0, 48)}…` : firstMessage;
  const d = await api(`/api/projects/${state.projectId}/chats`, { method: 'POST', body: { title } });
  state.chatId = d.chat.id;
  loadChats();
}

// ── Explorer ─────────────────────────────────────────────────────────────────
const openDirs = new Set(storage.get('openDirs', []));
export async function loadTree() {
  const host = $('#file-tree');
  if (!state.projectId) {
    host.replaceChildren(h('p', { class: 'sp-empty' }, 'No folder open.'), h('button', { class: 'btn sm', onclick: openFolder }, icon('folder-open', 'sm'), 'Open folder…'));
    return;
  }
  try {
    const d = await api(`/api/projects/${state.projectId}/tree`);
    host.replaceChildren(...(d.tree || []).map((n) => treeNode(n, 0)));
    if (!(d.tree || []).length) host.append(h('p', { class: 'sp-empty' }, 'This folder is empty.'));
  } catch (e) { host.replaceChildren(h('p', { class: 'sp-empty' }, `Could not read the folder: ${e.message}`)); }
}

function treeNode(n, depth) {
  const isDir = n.type === 'directory';
  const acts = h('span', { class: 'acts' }, h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': 'File actions', onclick: (e) => { e.stopPropagation(); fileMenu(e.currentTarget, n); } }, icon('more', 'sm')));
  const row = h('div', { class: `tree-row ${isDir && openDirs.has(n.path) ? 'open' : ''}`, style: { paddingLeft: `${6 + depth * 12}px` }, title: n.path, role: 'treeitem', tabindex: 0 },
    isDir ? icon('chev-right', 'chev') : h('span', { style: { width: '12px', flex: 'none' } }),
    icon(isDir ? 'files' : 'file'),
    h('span', { class: 't' }, n.name), acts);
  if (!isDir) {
    row.addEventListener('click', () => openFile(n.path));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter') openFile(n.path); });
    row.dataset.path = n.path;
    return row;
  }
  const kids = h('div', { hidden: !openDirs.has(n.path) });
  let built = false;
  const build = () => { if (!built) { built = true; kids.append(...(n.children || []).map((c) => treeNode(c, depth + 1))); } };
  if (openDirs.has(n.path)) build();
  const toggle = () => {
    const open = kids.hidden;
    kids.hidden = !open;
    row.classList.toggle('open', open);
    if (open) { build(); openDirs.add(n.path); } else openDirs.delete(n.path);
    storage.set('openDirs', [...openDirs].slice(-200));
  };
  row.addEventListener('click', toggle);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter') toggle(); });
  return h('div', {}, row, kids);
}

function fileMenu(anchor, n) {
  menu(anchor, [
    ...(n.type === 'directory' ? [
      { label: 'New file here', icon: 'file-plus', onclick: () => createEntry(false, `${n.path}/`) },
      { label: 'New folder here', icon: 'folder-plus', onclick: () => createEntry(true, `${n.path}/`) },
      'sep',
    ] : []),
    { label: 'Rename / move', icon: 'pencil', onclick: () => renameEntry(n.path) },
    { label: 'Copy path', icon: 'copy', onclick: () => navigator.clipboard.writeText(`${activeProject().folderPath}/${n.path}`).then(() => toast('Path copied')) },
    'sep',
    { label: 'Delete', icon: 'trash', danger: true, onclick: () => deleteEntry(n.path) },
  ]);
}

async function createEntry(isDir, prefix = '') {
  if (!state.projectId) return toast('Open a project first', 'warn');
  const rel = await promptDialog(isDir ? 'New folder' : 'New file', { value: prefix, placeholder: isDir ? 'src/components' : 'src/utils/helper.js', confirm: 'Create' });
  if (!rel) return;
  try {
    await api(`/api/projects/${state.projectId}/file`, { method: 'POST', body: { path: rel, isDir } });
    await loadTree();
    if (!isDir) openFile(rel);
  } catch (e) { toast(e.message, 'crit'); }
}

async function renameEntry(rel) {
  const next = await promptDialog('Rename / move', { value: rel, confirm: 'Rename' });
  if (!next || next === rel) return;
  try {
    await api(`/api/projects/${state.projectId}/file`, { method: 'PATCH', body: { path: rel, newPath: next } });
    for (const [p, d] of [...docs]) {
      if (p === rel || p.startsWith(`${rel}/`)) {
        const np = next + p.slice(rel.length);
        docs.delete(p); docs.set(np, d);
        renameTab(`file:${p}`, `file:${np}`, np.split('/').pop());
      }
    }
    await loadTree();
  } catch (e) { toast(e.message, 'crit'); }
}

async function deleteEntry(rel) {
  if (!(await confirmDialog('Delete?', `"${rel}" will be permanently deleted from disk.`, { confirm: 'Delete', danger: true }))) return;
  try {
    await api(`/api/projects/${state.projectId}/file?path=${encodeURIComponent(rel)}`, { method: 'DELETE' });
    for (const p of [...docs.keys()]) {
      if (p === rel || p.startsWith(`${rel}/`)) { const t = allTabs().find((x) => x.id === `file:${p}`); if (t) t.dirty = false; await closeTab(`file:${p}`); docs.delete(p); }
    }
    await loadTree();
  } catch (e) { toast(e.message, 'crit'); }
}

// ── Editor ───────────────────────────────────────────────────────────────────
let cm = null;
const docs = new Map();   // path → { doc, gen }
let currentPath = null;

const MODE_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: { name: 'javascript', jsx: true },
  ts: 'text/typescript', tsx: 'text/typescript-jsx', json: 'application/json',
  py: 'python', rb: 'ruby', rs: 'rust', go: 'go', swift: 'swift', css: 'css', scss: 'text/x-scss',
  html: 'htmlmixed', htm: 'htmlmixed', xml: 'xml', svg: 'xml', vue: 'htmlmixed',
  c: 'text/x-csrc', h: 'text/x-csrc', cpp: 'text/x-c++src', cc: 'text/x-c++src', hpp: 'text/x-c++src',
  java: 'text/x-java', kt: 'text/x-kotlin', cs: 'text/x-csharp', m: 'text/x-objectivec',
  sh: 'shell', bash: 'shell', zsh: 'shell', sql: 'sql', md: 'markdown', yml: 'yaml', yaml: 'yaml', toml: 'toml',
};
function modeFor(p) {
  const base = p.split('/').pop() || '';
  if (/^dockerfile/i.test(base)) return 'dockerfile';
  if (/^\.?env/i.test(base)) return 'shell';
  return MODE_BY_EXT[(base.includes('.') ? base.split('.').pop() : '').toLowerCase()] || null;
}

// Settings → Editor & files: font and size are CSS variables (prefs.applyPrefsCss);
// the rest are CodeMirror options.
function editorOptions() {
  const e = getPrefs().editor;
  return {
    lineNumbers: e.lineNumbers, styleActiveLine: e.highlightActiveLine, lineWrapping: e.wordWrap,
    tabSize: e.tabSize, indentUnit: e.tabSize, indentWithTabs: !e.insertSpaces,
  };
}

function ensureEditor() {
  if (cm || !window.CodeMirror) return cm;
  cm = window.CodeMirror($('#editor-host'), {
    ...editorOptions(), matchBrackets: true, viewportMargin: 50,
    extraKeys: {
      'Cmd-S': saveCurrent, 'Ctrl-S': saveCurrent,
      Tab: (c) => {
        if (c.somethingSelected()) return c.indentSelection('add');
        const { tabSize, insertSpaces } = getPrefs().editor;
        return c.replaceSelection(insertSpaces ? ' '.repeat(tabSize - (c.getCursor().ch % tabSize)) : '\t');
      },
    },
  });
  cm.on('cursorActivity', paintEditorInfo);
  cm.on('blur', () => { if (getPrefs().editor.autoSave === 'onFocusChange' && currentPath) saveDoc(currentPath, { quiet: true }); });
  return cm;
}

/** The editor bar's right side: language, lines, and where the cursor is. */
function paintEditorInfo() {
  const el = $('#editor-info');
  if (!el || !cm || !currentPath) return;
  const c = cm.getCursor();
  const sel = cm.getSelection().length;
  el.textContent = `${languageOf(currentPath)} · ${cm.lineCount().toLocaleString()} lines · Ln ${c.line + 1}, Col ${c.ch + 1}${sel ? ` (${sel} selected)` : ''}`;
}

function languageOf(rel) {
  const m = modeFor(rel);
  const name = typeof m === 'object' && m ? m.name : m;
  return { javascript: 'JavaScript', 'text/typescript': 'TypeScript', 'text/typescript-jsx': 'TypeScript', 'application/json': 'JSON',
    python: 'Python', ruby: 'Ruby', rust: 'Rust', go: 'Go', swift: 'Swift', css: 'CSS', 'text/x-scss': 'SCSS', htmlmixed: 'HTML',
    xml: 'XML', 'text/x-csrc': 'C', 'text/x-c++src': 'C++', 'text/x-java': 'Java', 'text/x-kotlin': 'Kotlin', 'text/x-csharp': 'C#',
    'text/x-objectivec': 'Objective-C', shell: 'Shell', sql: 'SQL', markdown: 'Markdown', yaml: 'YAML', toml: 'TOML', dockerfile: 'Dockerfile',
  }[name] || 'Plain text';
}

export async function openFile(rel) {
  if (!state.projectId) return;
  const id = `file:${rel}`;
  if (!docs.has(rel)) {
    let content;
    try { content = (await api(`/api/projects/${state.projectId}/file?path=${encodeURIComponent(rel)}`)).content; } catch (e) { return toast(e.message, 'crit'); }
    if (!ensureEditor()) return toast('Editor failed to load', 'crit');
    const doc = window.CodeMirror.Doc(content || '', modeFor(rel));
    const entry = { doc, gen: doc.changeGeneration(), timer: null };
    doc.on('change', () => {
      setTabDirty(id, !doc.isClean(entry.gen));
      if (getPrefs().editor.autoSave === 'afterDelay') {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => saveDoc(rel, { quiet: true }), 1000);
      }
    });
    docs.set(rel, entry);
  }
  openTab({
    id, kind: 'file', title: rel.split('/').pop(), tooltip: rel, icon: 'file',
    onActivate: () => showDoc(rel),
    onClose: async () => {
      const e = docs.get(rel);
      const t = allTabs().find((x) => x.id === id);
      if (t && t.dirty && !(await confirmDialog('Discard changes?', `"${rel}" has unsaved changes.`, { confirm: 'Discard', danger: true }))) return false;
      docs.delete(rel);
      if (currentPath === rel) currentPath = null;
      return e ? true : true;
    },
  });
  for (const r of $$('#file-tree .tree-row')) r.classList.toggle('on', r.dataset.path === rel);
}

function showDoc(rel) {
  const e = docs.get(rel);
  if (!e || !ensureEditor()) return;
  $('#view-editor').hidden = false;
  currentPath = rel;
  cm.swapDoc(e.doc);
  $('#editor-path').textContent = rel;
  const ext = (rel.split('.').pop() || '').toLowerCase();
  $('#btn-run-file').hidden = !['py', 'js', 'mjs', 'cjs'].includes(ext);
  paintEditorInfo();
  setTimeout(() => { cm.refresh(); cm.focus(); }, 0);
}

const saveCurrent = () => (currentPath ? saveDoc(currentPath) : undefined);

async function saveDoc(rel, { quiet = false } = {}) {
  const e = docs.get(rel);
  if (!e || !state.projectId || e.doc.isClean(e.gen)) { if (!quiet && e) flashState('Saved'); return; }
  clearTimeout(e.timer);
  try {
    await api(`/api/projects/${state.projectId}/file`, { method: 'PUT', body: { path: rel, content: e.doc.getValue() } });
    e.gen = e.doc.changeGeneration();
    setTabDirty(`file:${rel}`, false);
    if (rel === currentPath) flashState(quiet ? 'Auto-saved' : 'Saved');
  } catch (err) { toast(`Save failed: ${err.message}`, 'crit'); }
}

function flashState(text) {
  $('#editor-state').textContent = text;
  setTimeout(() => { if ($('#editor-state').textContent === text) $('#editor-state').textContent = ''; }, 1500);
}

async function runCurrent() {
  if (!currentPath) return;
  const ext = (currentPath.split('.').pop() || '').toLowerCase();
  const language = ext === 'py' ? 'python' : 'javascript';
  showPreview({ title: `Run · ${currentPath.split('/').pop()}`, tab: 'output' });
  const out = $('#preview-output');
  out.replaceChildren(h('span', { class: 'muted' }, 'Running…'));
  try {
    const d = await api('/api/execute', { method: 'POST', body: { language, code: docs.get(currentPath).doc.getValue() } });
    renderExec(d.result);
  } catch (e) { renderExec({ error: e.message }); }
}

function renderExec(r) {
  const out = $('#preview-output');
  const parts = [];
  if (r.stdout) parts.push(h('pre', { class: 'exec-stdout' }, r.stdout));
  if (r.stderr) parts.push(h('pre', { class: 'exec-stderr' }, r.stderr));
  if (r.error) parts.push(h('div', { class: 'exec-error' }, r.error));
  for (const src of r.images || []) if (/^data:image\/png;base64,/.test(src)) parts.push(h('img', { class: 'exec-image', src, alt: 'Figure' }));
  if (r.limits) parts.push(h('p', { class: 'hint' }, `Sandboxed: ${r.limits.memoryLimitMb ? `${r.limits.memoryLimitMb} MB memory ceiling, ` : ''}${r.limits.timeoutMs / 1000}s timeout`));
  out.replaceChildren(...(parts.length ? parts : [h('span', { class: 'muted' }, 'No output.')]));
}

// ── Preview panel ────────────────────────────────────────────────────────────
export function showPreview({ title = 'Preview', html = null, tab = 'render' } = {}) {
  const panel = $('#preview-panel');
  panel.hidden = false;
  $('#preview-title').textContent = title;
  if (html != null) {
    $('#preview-frame').srcdoc = html;
    const code = $('#preview-code code');
    code.textContent = html;
    code.className = 'language-html';
    if (window.hljs) { code.removeAttribute('data-highlighted'); try { window.hljs.highlightElement(code); } catch (e) { /* plain */ } }
  }
  $('#preview-tabs [data-pv="output"]').hidden = tab !== 'output' && $('#preview-output').childElementCount === 0;
  setPreviewTab(tab);
}

function setPreviewTab(tab) {
  for (const b of $$('#preview-tabs button')) b.classList.toggle('on', b.dataset.pv === tab);
  $('#preview-frame').hidden = tab !== 'render';
  $('#preview-output').hidden = tab !== 'output';
  $('#preview-code').hidden = tab !== 'code';
  if (tab === 'output') $('#preview-tabs [data-pv="output"]').hidden = false;
}

export function initWorkspace() {
  $('#btn-project').addEventListener('click', (e) => projectMenu(e.currentTarget));
  on('open-folder', () => openFolder());
  on('conversations-changed', () => loadChats());
  $('#btn-new-file').addEventListener('click', () => createEntry(false));
  $('#btn-new-folder').addEventListener('click', () => createEntry(true));
  $('#btn-refresh-tree').addEventListener('click', loadTree);
  $('#btn-save-file').addEventListener('click', saveCurrent);
  $('#btn-run-file').addEventListener('click', runCurrent);
  $('#preview-close').addEventListener('click', () => { $('#preview-panel').hidden = true; });
  for (const b of $$('#preview-tabs button')) b.addEventListener('click', () => setPreviewTab(b.dataset.pv));
  on('layout-resized', () => cm && cm.refresh());
  on('theme-changed', () => cm && cm.refresh());
  on('prefs-changed', ({ groups } = {}) => {
    if (!cm || (groups && !groups.includes('editor'))) return;
    for (const [k, v] of Object.entries(editorOptions())) if (cm.getOption(k) !== v) cm.setOption(k, v);
    cm.refresh();
  });
  window.addEventListener('beforeunload', (e) => {
    if (allTabs().some((t) => t.kind === 'file' && t.dirty)) { e.preventDefault(); e.returnValue = ''; }
  });
}

export { escapeHtml };

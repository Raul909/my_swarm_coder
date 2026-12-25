// ─── Projects, the conversation list, editor, preview ────────────────────────

import { api, state, emit, on, activeProject } from './api.js';
import { $, $$, h, icon, toast, menu, dialog, confirmDialog, promptDialog, fmtAgo, plural, storage, escapeHtml } from './ui.js';
import { openTab, closeTab, setTabDirty, renameTab, allTabs } from './layout.js';
import { getPrefs } from './prefs.js';
import { chooseFolder } from './folders.js';
import { agentName, agentIcon } from './agents.js';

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

/**
 * Work in another folder, or in none (null), and open its latest conversation; `keep` leaves the
 * one on screen. A turn that runs goes on: it belongs to its conversation, which keeps its folder.
 * False when the person stayed because of unsaved changes.
 */
export async function selectProject(id, { keep = false } = {}) {
  if (id === state.projectId) return true;
  // Unsaved editor changes belong to the old project.
  const dirty = allTabs().filter((t) => t.kind === 'file' && t.dirty);
  if (dirty.length && !(await confirmDialog('Discard unsaved changes?', `${dirty.length} open file${dirty.length === 1 ? ' has' : 's have'} unsaved changes in ${activeProject()?.name}.`, { confirm: 'Discard', danger: true }))) return false;
  for (const t of [...allTabs()].filter((x) => x.kind === 'file')) { t.dirty = false; await closeTab(t.id); }
  docs.clear();
  state.projectId = id || null;
  storage.set('projectId', state.projectId);
  paintProject();
  emit('project-changed', activeProject());   // the explorer reloads on this
  await loadChats({ select: !keep });
  return true;
}

/** Make a folder a project and work in it. The project's id, or null when that did not happen. */
export async function addProject(folderPath, { keep = false } = {}) {
  try {
    const d = await api('/api/projects', { method: 'POST', body: { folderPath } });
    await loadProjects();
    if (!(await selectProject(d.project.id, { keep }))) return null;
    // Opened before: the server looks for changes by itself.
    if (!d.project.existing || d.project.index.status !== 'ready') {
      toast(`Reading ${d.project.name} so answers can use its code…`);
      watchIndex(d.project.id);
    }
    return d.project.id;
  } catch (e) { toast(e.message, 'crit'); return null; }
}

/** Say when the server has finished reading a folder, and how much of it. */
async function watchIndex(id) {
  for (;;) {
    let p;
    try { p = (await api(`/api/projects/${id}`)).project; } catch (e) { return; }   // removed, or the server stopped
    const { status, files, total, error } = p.index;
    if (status === 'error') { toast(`${p.name}: ${error}`, 'crit', 9000); return; }
    if (status === 'ready') {
      const n = (x) => `${x.toLocaleString()} file${x === 1 ? '' : 's'}`;
      toast(!files ? `${p.name} is open. It has no code or text files to read yet.`
        : total > files ? `${p.name} is ready: read the ${n(files)} that matter most, of ${total.toLocaleString()}`
          : `${p.name} is ready: ${n(files)} read`, 'good');
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Let the person choose a folder and work in it. The project's id, or null. */
export async function openFolder({ keep = false, hint = 'The folder becomes a project: its files are read so answers can use your code.' } = {}) {
  const p = await chooseFolder({ hint });
  return p ? addProject(p, { keep }) : null;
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
      { label: 'Read the code again', icon: 'refresh', onclick: async () => {
        const { id, name } = activeProject();
        toast(`Reading ${name} again…`);
        try { await api(`/api/projects/${id}/reindex`, { method: 'POST', body: {} }); watchIndex(id); } catch (e) { toast(e.message, 'crit'); }
      } },
      { label: 'Close folder', icon: 'x', onclick: () => selectProject(null) },
      { label: 'Remove from recent', icon: 'trash', danger: true, onclick: async () => {
        if (!(await confirmDialog('Remove from recent folders?', `"${activeProject().name}" and its conversations leave Swarm. Files on disk are not touched.`, { confirm: 'Remove', danger: true }))) return;
        await api(`/api/projects/${state.projectId}`, { method: 'DELETE' });
        await selectProject(null); await loadProjects();
      } },
    ] : []),
  ]);
}

// ── Conversations ────────────────────────────────────────────────────────────
/** The one conversation without a folder that versions before 1.5 kept joins the others. */
export async function bringOldSession() {
  const id = storage.get('sessionId', null);
  if (!id) return;
  const old = await api(`/api/session/${id}`).catch(() => null);
  if (old && (old.session.history || []).length) await api('/api/agents/sessions', { method: 'POST', body: { fromChat: id } }).catch(() => {});
  storage.set('sessionId', null);
}

/** A chat from before 1.5 becomes a conversation when it is first used. */
async function idOf(row) {
  if (row.id) return row.id;
  return (await api('/api/agents/sessions', { method: 'POST', body: { projectId: state.projectId, fromChat: row.fromChat } })).session.id;
}

/**
 * The sidebar's list: the conversations of the open folder, or the ones without a folder, newest
 * first. `select` also opens one: the one that was on screen, else the newest.
 */
export async function loadChats({ select = false } = {}) {
  const { projectId } = state;
  const [all, chats] = await Promise.all([
    api('/api/agents/sessions').then((d) => d.sessions || []).catch(() => null),
    projectId ? api(`/api/projects/${projectId}/chats`).then((d) => d.chats || []).catch(() => []) : [],
  ]);
  if (projectId !== state.projectId) return;   // another folder was opened meanwhile
  if (all) watchOthers(all);
  const mine = (all || []).filter((s) => (s.projectId || null) === projectId);
  const brought = new Set(mine.map((s) => s.fromChat));
  const rows = [
    ...mine,
    ...chats.filter((c) => !brought.has(c.id)).map((c) => ({ fromChat: c.id, title: c.title || 'Untitled', agent: 'auto', turns: Math.ceil((c.messageCount || 0) / 2), updatedAt: c.updatedAt || 0 })),
  ].sort((x, y) => y.updatedAt - x.updatedAt);

  const list = $('#chat-list');
  const focused = document.activeElement && list.contains(document.activeElement) ? document.activeElement.closest('.list-item').dataset.id : null;
  list.replaceChildren(...(rows.length ? rows.map(chatRow) : [h('p', { class: 'sp-empty' }, projectId
    ? 'No conversations yet. Ask something below to start one.'
    : 'No conversations yet. Open a folder above and answers can use its code, and coding agents can work in it.')]));
  if (focused) [...list.children].find((r) => r.dataset.id === focused)?.focus();

  if (select) {
    const row = rows.find((r) => r.id && r.id === state.conversationId) || rows[0];
    emit('conversation-open', row ? await idOf(row).catch(() => null) : null);
  }
}

const others = new Set();   // conversations that work while another one is on screen
let again = 0;
/** Look again soon while something works off screen, and say when it is done. */
function watchOthers(all) {
  const before = new Set(others);
  others.clear();
  for (const s of all) {
    if (s.id === state.conversationId) continue;
    if (s.status === 'running') others.add(s.id);
    else if (before.has(s.id)) {
      const failed = s.outcome === 'failed';
      toast(h('div', {}, `${agentName(s.agent)} ${failed ? 'could not finish' : 'is done'}: ${s.title} `, h('button', { class: 'btn sm', onclick: (e) => { e.currentTarget.closest('.toast').remove(); showConversation(s); } }, 'Show')), failed ? 'crit' : 'good', 9000);
      if (s.projectId === state.projectId) emit('files-changed');
      emit('usage-changed');
    }
  }
  clearTimeout(again);
  if (others.size) again = setTimeout(loadChats, 3000);
  emit('conversations-loaded', all);
}

/** Open a conversation from anywhere: its folder comes along. */
async function showConversation(s) {
  if (!(await selectProject(s.projectId || null, { keep: true }))) return;
  emit('open-view', 'chat');
  emit('conversation-open', s.id);
}

function markOn() {
  for (const r of $$('#chat-list .list-item')) r.classList.toggle('on', !!state.conversationId && r.dataset.id === state.conversationId);
}

function chatRow(c) {
  const running = c.status === 'running';
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': 'Conversation actions' }, icon('more', 'sm'));
  const row = h('div', { class: `list-item ${c.id && c.id === state.conversationId ? 'on' : ''}`, role: 'button', tabindex: 0, dataset: { id: c.id || '' } },
    icon(running ? 'refresh' : agentIcon(c.agent), `sm ${running ? 'spin' : ''}`),
    h('span', { class: 't' }, c.title, h('span', { class: 'sub' }, running ? `${agentName(c.agent)} is working` : `${agentName(c.agent)} · ${plural(c.turns || 0, 'turn')} · ${fmtAgo(c.updatedAt)}`)),
    h('span', { class: 'acts' }, more));
  /** What the menu does, on the conversation; a chat from before 1.5 becomes one first. */
  const act = (fn) => async () => { try { await fn(await idOf(c)); } catch (e) { toast(e.message, 'crit'); } loadChats(); };
  const open = act((id) => { emit('conversation-open', id); emit('open-view', 'chat'); });
  row.addEventListener('click', open);
  row.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === row) open(); });
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    menu(more, [
      ...(running ? [{ label: 'Stop', icon: 'stop', onclick: act((id) => api(`/api/agents/sessions/${id}/stop`, { method: 'POST', body: {} })) }] : []),
      { label: 'Rename', icon: 'pencil', onclick: async () => {
        const title = await promptDialog('Rename conversation', { value: c.title, confirm: 'Rename' });
        if (title) act(async (id) => { await api(`/api/agents/sessions/${id}`, { method: 'PATCH', body: { title } }); emit('conversation-renamed', { id, title }); })();
      } },
      { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
        if (!(await confirmDialog('Delete conversation?', `"${c.title}" and its history will be deleted. Files an agent changed stay as they are.`, { confirm: 'Delete', danger: true }))) return;
        act(async (id) => { await api(`/api/agents/sessions/${id}`, { method: 'DELETE' }); if (id === state.conversationId) emit('conversation-open', null); })();
      } },
    ]);
  });
  return row;
}

// ── File operations ──────────────────────────────────────────────────────────
// Used by the explorer and the folder details (js/explorer.js). Open editor tabs follow a
// rename and close when their file goes; the explorer reloads on 'files-changed'.
export async function createEntry(isDir, prefix = '') {
  if (!state.projectId) return toast('Open a project first', 'warn');
  const rel = await promptDialog(isDir ? 'New folder' : 'New file', { value: prefix, placeholder: isDir ? 'src/components' : 'src/utils/helper.js', confirm: 'Create' });
  if (!rel) return;
  try {
    const d = await api(`/api/projects/${state.projectId}/file`, { method: 'POST', body: { path: rel, isDir } });
    emit('files-changed');
    if (!isDir) openFile(d.path);
  } catch (e) { toast(e.message, 'crit'); }
}

export async function renameEntry(rel) {
  const typed = await promptDialog('Rename / move', { value: rel, confirm: 'Rename' });
  if (!typed || typed === rel) return;
  try {
    const next = (await api(`/api/projects/${state.projectId}/file`, { method: 'PATCH', body: { path: rel, newPath: typed } })).path;
    for (const [p, d] of [...docs]) {
      if (p === rel || p.startsWith(`${rel}/`)) {
        const np = next + p.slice(rel.length);
        docs.delete(p); docs.set(np, d);
        renameTab(`file:${p}`, `file:${np}`, np.split('/').pop());
      }
    }
    emit('files-changed');
  } catch (e) { toast(e.message, 'crit'); }
}

export async function deleteEntry(rel) {
  if (!(await confirmDialog('Delete?', `"${rel}" will be permanently deleted from disk.`, { confirm: 'Delete', danger: true }))) return;
  try {
    await api(`/api/projects/${state.projectId}/file?path=${encodeURIComponent(rel)}`, { method: 'DELETE' });
    for (const p of [...docs.keys()]) {
      if (p === rel || p.startsWith(`${rel}/`)) { const t = allTabs().find((x) => x.id === `file:${p}`); if (t) t.dirty = false; await closeTab(`file:${p}`); docs.delete(p); }
    }
    emit('files-changed');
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

// The editor works with \n; a save puts back the line endings the file came with.
const eolOf = (text) => ((text.match(/\r\n/g) || []).length * 2 > (text.match(/\n/g) || []).length ? '\r\n' : '\n');

/** Open files without unsaved changes follow the file on disk: an agent or another program may have written it. */
async function syncOpenDocs() {
  const projectId = state.projectId;
  for (const [rel, e] of [...docs]) {
    if (e.saving || !e.doc.isClean(e.gen)) continue;
    try {
      const { entry } = await api(`/api/projects/${projectId}/stat?path=${encodeURIComponent(rel)}`);
      if (entry.mtime === e.mtime) continue;
      const file = await api(`/api/projects/${projectId}/file?path=${encodeURIComponent(rel)}`);
      if (docs.get(rel) !== e || e.saving || !e.doc.isClean(e.gen)) continue;   // typed into, or closed, meanwhile
      const cursor = e.doc.getCursor();
      const scroll = rel === currentPath ? cm.getScrollInfo() : null;
      e.doc.setValue(file.content);
      e.doc.setCursor(cursor);
      if (scroll) cm.scrollTo(scroll.left, scroll.top);
      Object.assign(e, { gen: e.doc.changeGeneration(), mtime: file.mtime, eol: eolOf(file.content) });
      clearTimeout(e.timer);
      setTabDirty(`file:${rel}`, false);
    } catch (err) { /* deleted or unreadable: the text stays, and a save says what is wrong */ }
  }
}

export async function openFile(rel) {
  if (!state.projectId) return;
  const id = `file:${rel}`;
  if (!docs.has(rel)) {
    let file;
    try { file = await api(`/api/projects/${state.projectId}/file?path=${encodeURIComponent(rel)}`); } catch (e) { return toast(e.message, 'crit'); }
    if (!ensureEditor()) return toast('Editor failed to load', 'crit');
    const doc = window.CodeMirror.Doc(file.content || '', modeFor(rel));
    // mtime is what the file looked like when loaded: a save sends it back as baseMtime so the server can refuse to overwrite a newer file.
    const entry = { doc, gen: doc.changeGeneration(), timer: null, mtime: file.mtime ?? null, eol: eolOf(file.content || ''), saving: false, resave: false, conflicted: false };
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
  for (const r of $$('#file-tree .tree-row, #file-results .tree-row')) r.classList.toggle('on', r.dataset.path === rel);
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
  if (e.saving) { e.resave = true; return; }
  // After "Keep editing" on a conflict, only an explicit Save asks again.
  if (quiet && e.conflicted) return;
  // Take the text and its change generation together, before the await: whatever is typed
  // while the request is in flight is newer than what was saved and must stay unsaved.
  const projectId = state.projectId;
  const gen = e.doc.changeGeneration();
  const content = e.doc.getValue(e.eol);
  const body = { path: rel, content };
  if (e.mtime != null) body.baseMtime = e.mtime;
  e.saving = true;
  try {
    const d = await api(`/api/projects/${projectId}/file`, { method: 'PUT', body });
    e.mtime = d.mtime ?? e.mtime;
    e.gen = gen;
    e.conflicted = false;
    if (docs.get(rel) === e) {
      setTabDirty(`file:${rel}`, !e.doc.isClean(gen));
      if (rel === currentPath) flashState(quiet ? 'Auto-saved' : 'Saved');
    }
  } catch (err) {
    if (err.status === 409 && err.body && err.body.code === 'CONFLICT') await resolveConflict(rel, e, projectId, err.body.mtime);
    else toast(`Save failed: ${err.message}`, 'crit');
  } finally {
    e.saving = false;
    if (e.resave) { e.resave = false; saveDoc(rel, { quiet: true }); }
  }
}

/** The file changed on disk (an agent, a terminal, another editor) after it was opened here. */
async function resolveConflict(rel, e, projectId, diskMtime) {
  e.conflicted = true;
  const choice = await dialog({
    title: 'File changed on disk',
    body: `"${rel}" was changed outside the editor since you opened it. Saving now would overwrite that newer version.`,
    actions: [{ label: 'Keep editing', value: 'keep', primary: true }, { label: 'Reload from disk', value: 'reload', danger: true }, { label: 'Overwrite', value: 'overwrite', danger: true }],
  });
  if (docs.get(rel) !== e) return;
  if (choice === 'reload') {
    try {
      const d = await api(`/api/projects/${projectId}/file?path=${encodeURIComponent(rel)}`);
      e.doc.setValue(d.content || '');
      e.eol = eolOf(d.content || '');
      e.doc.markClean();
      e.gen = e.doc.changeGeneration();
      e.mtime = d.mtime ?? diskMtime;
      e.conflicted = false;
      setTabDirty(`file:${rel}`, false);
    } catch (err) { toast(`Reload failed: ${err.message}`, 'crit'); }
  } else if (choice === 'overwrite') {
    e.mtime = diskMtime;
    e.conflicted = false;
    e.saving = false;
    await saveDoc(rel);
  }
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
  on('files-changed', syncOpenDocs);
  on('files-check', syncOpenDocs);
  on('conversation-shown', () => { markOn(); loadChats(); });
  // Back at the computer: a phone may have gone on with one of them.
  window.addEventListener('focus', () => loadChats());
  on('auth-changed', async () => {
    const before = state.projectId;
    await loadProjects();
    if (state.projectId !== before) emit('project-changed', activeProject());
    loadChats({ select: true });
  });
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

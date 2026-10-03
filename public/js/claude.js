// ─── Claude Code ─────────────────────────────────────────────────────────────
// The user's own Claude Code, working in the project: every tool call, edit and command
// streamed as it happens, exact cost per turn, sessions that resume across reloads —
// and across Claude accounts, with the conversation carried over.

import { api, stream, state, emit, on, activeProject } from './api.js';
import { $, h, icon, toast, menu, dialog, confirmDialog, promptDialog, renderMarkdown, decorateCode, fmtInt, fmtNum, fmtMs, fmtUsd, fmtPct, fmtAgo, autosize, stickToBottom, storage } from './ui.js';
import { setRouteStatus } from './layout.js';

let status = null;
let sessions = [];
let current = null;          // session object
let busy = false;
let controller = null;
let accounts = [];
let pin;

const box = () => $('#cc-messages');
const short = (p) => (current && p && p.startsWith(`${current.cwd}/`) ? p.slice(current.cwd.length + 1) : p);
const acctLabel = (dir) => {
  const a = accounts.find((x) => x.dir === dir);
  if (!a) return dir ? dir.split('/').pop() : 'default';
  return a.status && a.status.email ? `${a.label} (${a.status.email})` : a.label;
};

// ── Loading ──────────────────────────────────────────────────────────────────
export async function loadClaude() {
  try { status = await api('/api/claude/status'); } catch (e) { status = null; }
  state.claude = status || { installed: false };
  // The intro is first drawn before status arrives; redraw it now that we know whether
  // Claude Code is installed (it said "not installed" on every first load).
  if (!current && (!box().firstChild || box().querySelector('.welcome'))) box().replaceChildren(intro());
  paintComposerOptions();
  await Promise.all([loadSessions(), loadAccounts(), loadHistory()]);
  paintChip();
}

function paintComposerOptions() {
  const modeSel = $('#cc-mode');
  const modelSel = $('#cc-model');
  const modes = (status && status.permissionModes) || { acceptEdits: 'Edit files' };
  modeSel.replaceChildren(...Object.entries(modes).map(([k, v]) => h('option', { value: k, title: v }, v.split(' — ')[0])));
  modelSel.replaceChildren(...((status && status.models) || ['default']).map((m) => h('option', { value: m }, m === 'default' ? 'Default model' : m[0].toUpperCase() + m.slice(1))));
  modeSel.value = (current && current.permissionMode) || storage.get('ccMode', 'acceptEdits');
  modelSel.value = (current && current.model) || storage.get('ccModel', 'default');
}

async function loadSessions() {
  try { sessions = (await api('/api/claude/sessions')).sessions || []; } catch (e) { sessions = []; }
  const list = $('#cc-session-list');
  if (!status || !status.installed) {
    list.replaceChildren(h('p', { class: 'sp-empty' }, 'Claude Code is not installed on this computer. Install it, sign in once in a terminal, then come back.'),
      h('a', { class: 'btn sm', href: 'https://claude.com/claude-code', target: '_blank', rel: 'noopener' }, icon('external', 'sm'), 'Get Claude Code'));
    return;
  }
  const mine = sessions.filter((s) => !state.projectId || s.projectId === state.projectId || !s.projectId);
  list.replaceChildren(...(mine.length ? mine.map(sessionRow) : [h('p', { class: 'sp-empty' }, 'No sessions yet. Describe a task below and Claude Code starts working in this project.')]));
  if (!current) {
    const saved = storage.get('ccSession', null);
    const pick = mine.find((s) => s.id === saved) || null;
    if (pick) openSession(pick.id);
    else paintHead();
  }
}

function sessionRow(s) {
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': 'Session actions' }, icon('more', 'sm'));
  const row = h('div', { class: `list-item ${current && current.id === s.id ? 'on' : ''}`, role: 'button', tabindex: 0 },
    icon(s.status === 'running' ? 'refresh' : 'bot', `sm ${s.status === 'running' ? 'spin' : ''}`),
    h('span', { class: 't' }, s.title, h('span', { class: 'sub' }, `${s.turns || 0} turn${s.turns === 1 ? '' : 's'} · ${fmtUsd(s.totals ? s.totals.costUsd : 0)} · ${fmtAgo(s.updatedAt)}`)),
    h('span', { class: 'acts' }, more));
  row.addEventListener('click', () => openSession(s.id));
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    menu(more, [
      { label: 'Rename', icon: 'pencil', onclick: async () => { const t = await promptDialog('Rename session', { value: s.title, confirm: 'Rename' }); if (t) { await api(`/api/claude/sessions/${s.id}`, { method: 'PATCH', body: { title: t } }); loadSessions(); } } },
      { label: 'Continue in terminal', icon: 'terminal', onclick: () => openInTerminal(s) },
      'sep',
      { label: 'Delete', icon: 'trash', danger: true, onclick: async () => {
        if (!(await confirmDialog('Delete session?', `"${s.title}" leaves the panel. Claude Code's own transcript stays on disk and can still be resumed from History.`, { confirm: 'Delete', danger: true }))) return;
        await api(`/api/claude/sessions/${s.id}`, { method: 'DELETE' });
        if (current && current.id === s.id) { current = null; storage.set('ccSession', null); box().replaceChildren(intro()); paintHead(); }
        loadSessions();
      } },
    ]);
  });
  return row;
}

// ── Accounts ─────────────────────────────────────────────────────────────────
async function loadAccounts() {
  const list = $('#cc-account-list');
  if (!status || !status.installed) { list.replaceChildren(); return; }
  try { accounts = (await api('/api/claude/accounts')).accounts || []; } catch (e) { accounts = []; }
  list.replaceChildren(...accounts.map(accountRow));
  paintHead();
  paintChip();
}

function limitMeter(label, w) {
  if (!w || !Number.isFinite(w.utilization)) return null;
  const f = w.utilization;
  return h('div', { class: `meter ${f >= 0.9 ? 'crit' : f >= 0.7 ? 'warn' : ''}` },
    h('div', { class: 'row' }, h('span', {}, label), h('span', { class: 'num' }, fmtPct(f), w.resetsAt ? h('span', { class: 'muted' }, ` · resets ${new Date(w.resetsAt * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`) : null)),
    h('div', { class: 'track' }, h('i', { style: { width: `${Math.min(100, f * 100)}%` } })));
}

function accountRow(a) {
  const st = a.status || {};
  const windows = (a.limits && a.limits.unifiedWindows) || {};
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': 'Account actions' }, icon('more', 'sm'));
  const row = h('div', { class: 'list-item', style: { flexDirection: 'column', alignItems: 'stretch', cursor: 'default' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
      h('span', { class: `dot ${st.loggedIn ? 'good' : st.loggedIn === false ? 'warn' : ''}` }),
      h('span', { class: 't' }, a.label, a.isDefault ? h('span', { class: 'badge accent', style: { marginLeft: '6px' } }, 'default') : null,
        h('span', { class: 'sub' }, st.loggedIn ? `${st.email || 'signed in'}${st.plan ? ` · ${st.plan}` : ''}` : st.loggedIn === false ? 'Not signed in' : 'Checking…')),
      more),
    limitMeter('5-hour window', windows.five_hour),
    limitMeter('7-day window', windows.seven_day),
    st.loggedIn === false ? h('button', { class: 'btn sm', style: { marginTop: '6px' }, onclick: () => loginAccount(a.dir) }, icon('user', 'sm'), 'Sign in to this account') : null);
  more.addEventListener('click', () => menu(more, [
    ...(!a.isDefault ? [{ label: 'Make default', icon: 'check', onclick: async () => { await api('/api/claude/accounts', { method: 'PATCH', body: { dir: a.dir, makeDefault: true } }); loadAccounts(); } }] : []),
    ...(current ? [{ label: 'Use for this session', icon: 'repeat', onclick: () => switchAccount(a.dir) }] : []),
    { label: st.loggedIn ? 'Sign in again' : 'Sign in', icon: 'user', onclick: () => loginAccount(a.dir) },
    { label: 'Rename', icon: 'pencil', onclick: async () => { const t = await promptDialog('Rename account', { value: a.label, confirm: 'Rename' }); if (t) { await api('/api/claude/accounts', { method: 'PATCH', body: { dir: a.dir, label: t } }); loadAccounts(); } } },
    { label: 'Refresh status', icon: 'refresh', onclick: async () => { await api('/api/claude/accounts?fresh=1'); loadAccounts(); } },
    ...(!a.isHome ? ['sep', { label: 'Remove from list', icon: 'trash', danger: true, onclick: async () => {
      if (!(await confirmDialog('Remove account?', `"${a.label}" leaves this list. Its config folder (${a.dir}) and login stay on disk.`, { confirm: 'Remove', danger: true }))) return;
      await api('/api/claude/accounts', { method: 'DELETE', body: { dir: a.dir } }); loadAccounts();
    } }] : []),
  ]));
  return row;
}

async function addAccount() {
  const name = await promptDialog('Add a Claude account', {
    label: 'Name', placeholder: 'work', confirm: 'Add and sign in',
    hint: 'Each account gets its own Claude Code config folder. A terminal opens with Claude Code\'s sign-in; finish it in your browser, then this list updates.',
  });
  if (!name) return;
  try {
    const d = await api('/api/claude/accounts', { method: 'POST', body: { label: name } });
    await loginAccount(d.account.dir);
    loadAccounts();
  } catch (e) { toast(e.message, 'crit'); }
}

function loginAccount(dir) {
  emit('terminal-open', { profile: 'claude-login', accountDir: dir, title: `sign in · ${acctLabel(dir)}` });
  toast('Finish signing in from the terminal (a browser window opens). Then use Refresh status.', 'info', 7000);
  // Pick up the new login without the user having to ask.
  let tries = 0;
  const poll = setInterval(async () => {
    tries++;
    try {
      const d = await api('/api/claude/accounts?fresh=1');
      const a = (d.accounts || []).find((x) => x.dir === dir);
      if (a && a.status && a.status.loggedIn) { clearInterval(poll); toast(`Signed in: ${a.status.email || a.label}`, 'good'); loadAccounts(); }
    } catch (e) { /* keep polling */ }
    if (tries > 40) clearInterval(poll);
  }, 6000);
}

async function switchAccount(dir) {
  if (!current) return;
  try {
    const d = await api(`/api/claude/sessions/${current.id}`, { method: 'PATCH', body: { accountDir: dir } });
    current = { ...current, ...d.session };
    paintHead();
    toast(`Next turn runs on ${acctLabel(dir)} — the conversation comes along.`, 'good');
  } catch (e) { toast(e.message, 'crit'); }
}

function paintChip() {
  const chip = $('#chip-claude');
  const rl = accounts.map((a) => a.limits).filter(Boolean)[0] || (status && status.rateLimit);
  const w = rl && rl.unifiedWindows && rl.unifiedWindows.five_hour;
  if (!w || !Number.isFinite(w.utilization)) { chip.hidden = true; return; }
  chip.hidden = false;
  $('#chip-claude-pct').textContent = fmtPct(w.utilization);
  chip.title = `Claude subscription: ${fmtPct(w.utilization)} of the 5-hour window used`;
}

// ── History (Claude Code's own store, all accounts) ──────────────────────────
async function loadHistory() {
  const list = $('#cc-history-list');
  if (!status || !status.installed) { list.replaceChildren(); return; }
  const proj = activeProject();
  if (!proj) { list.replaceChildren(h('p', { class: 'sp-empty' }, 'Open a project to see its Claude Code sessions, including ones started in a terminal.')); return; }
  let rows = [];
  try { rows = (await api(`/api/claude/history?projectId=${encodeURIComponent(proj.id)}`)).sessions || []; } catch (e) { /* none */ }
  const known = new Set(sessions.map((s) => s.claudeSessionId).filter(Boolean));
  rows = rows.filter((r) => !known.has(r.sessionId));
  list.replaceChildren(...(rows.length ? rows.slice(0, 15).map((r) => {
    const row = h('button', { class: 'list-item', title: r.title },
      icon('history', 'sm'), h('span', { class: 't' }, r.title, h('span', { class: 'sub' }, `${r.accountLabel} · ${fmtAgo(r.mtime)}`)));
    row.addEventListener('click', () => menu(row, [
      { label: 'Continue in this panel', icon: 'bot', onclick: () => adoptHistory(r) },
      { header: 'Continue in a terminal on…' },
      ...accounts.filter((a) => a.status && a.status.loggedIn).map((a) => ({
        label: `${a.label}${a.dir === r.accountDir ? ' (original)' : ''}`, icon: 'terminal',
        onclick: () => emit('terminal-open', { profile: 'claude', resume: r.sessionId, accountDir: a.dir, fromAccountDir: r.accountDir, projectId: proj.id, title: `claude · ${r.title.slice(0, 24)}` }),
      })),
    ]));
    return row;
  }) : [h('p', { class: 'sp-empty' }, 'No other Claude Code sessions for this folder.')]));
}

async function adoptHistory(r) {
  try {
    const d = await api('/api/claude/sessions', { method: 'POST', body: {
      projectId: state.projectId, title: r.title.slice(0, 80), resumeSessionId: r.sessionId, fromAccountDir: r.accountDir,
      permissionMode: $('#cc-mode').value, model: $('#cc-model').value,
    } });
    await loadSessions();
    openSession(d.session.id);
    toast('Picked up — your next message continues that conversation.', 'good');
  } catch (e) { toast(e.message, 'crit'); }
}

// ── Session view ─────────────────────────────────────────────────────────────
function intro() {
  const proj = activeProject();
  if (!status || !status.installed) {
    return h('div', { class: 'column welcome', style: { marginTop: '8vh' } }, h('h1', {}, 'Claude Code is not installed'),
      h('p', {}, 'Install Claude Code, sign in once, and it can work in your projects from here — reading, editing and running commands.'),
      h('a', { class: 'btn primary', href: 'https://claude.com/claude-code', target: '_blank', rel: 'noopener' }, icon('external', 'sm'), 'Get Claude Code'));
  }
  return h('div', { class: 'column welcome', style: { marginTop: '6vh' } },
    h('h1', {}, proj ? `Claude Code in ${proj.name}` : 'Claude Code'),
    h('p', {}, proj ? 'Describe a task. Claude Code reads the code, edits files and runs commands in this folder — every step appears here as it happens.' : 'Open a project folder first — Claude Code works inside a folder.'),
    h('div', { class: 'welcome-actions' },
      h('button', { class: 'action-card', onclick: () => emit('terminal-open', { profile: 'claude', projectId: state.projectId, accountDir: status.defaultAccount, title: 'claude' }) }, icon('terminal'), h('div', {}, h('b', {}, 'Interactive in a terminal'), h('span', {}, 'The full Claude Code interface, in this project.'))),
      h('button', { class: 'action-card', onclick: addAccount }, icon('repeat'), h('div', {}, h('b', {}, 'Add another Claude account'), h('span', {}, 'Switch accounts mid-conversation without losing context.')))));
}

function paintHead() {
  const head = $('#cc-head');
  if (!current) {
    head.replaceChildren(h('span', { class: 'title' }, 'New session'), h('span', { class: 'muted' }, activeProject() ? activeProject().folderPath : 'no folder'));
    head.hidden = !status || !status.installed;
    return;
  }
  head.hidden = false;
  const acctSel = h('select', { class: 'field', title: 'Claude account for the next turn', 'aria-label': 'Claude account' },
    accounts.map((a) => h('option', { value: a.dir, selected: (current.accountDir || (status && status.defaultAccount)) === a.dir || undefined }, `${a.label}${a.status && a.status.loggedIn === false ? ' (signed out)' : ''}`)),
    h('option', { value: '__add' }, 'Add account…'));
  acctSel.addEventListener('change', () => {
    if (acctSel.value === '__add') { acctSel.value = current.accountDir || status.defaultAccount; addAccount(); return; }
    switchAccount(acctSel.value);
  });
  const effort = h('select', { class: 'field', title: 'Reasoning effort', 'aria-label': 'Effort' },
    ((status && status.efforts) || ['default']).map((e) => h('option', { value: e, selected: current.effort === e || undefined }, e === 'default' ? 'Effort: default' : `Effort: ${e}`)));
  effort.addEventListener('change', () => api(`/api/claude/sessions/${current.id}`, { method: 'PATCH', body: { effort: effort.value } }).then((d) => { current = { ...current, ...d.session }; }));
  const auto = h('input', { type: 'checkbox', checked: !!current.autoSwitch || undefined });
  auto.addEventListener('change', () => api(`/api/claude/sessions/${current.id}`, { method: 'PATCH', body: { autoSwitch: auto.checked } }).then((d) => { current = { ...current, ...d.session }; }));
  const t = current.totals || {};
  head.replaceChildren(
    h('span', { class: 'title', title: current.cwd }, current.title),
    acctSel, effort,
    accounts.length > 1 ? h('label', { class: 'switch', title: 'When this account hits its usage limit, continue on the next signed-in account' }, auto, h('span', { class: 'track' }), 'Auto-switch') : null,
    h('span', { class: 'grow' }),
    h('span', { class: 'cc-stats' }, h('span', {}, h('b', {}, fmtUsd(t.costUsd || 0)), ' spent'), h('span', {}, h('b', {}, fmtNum((t.inputTokens || 0) + (t.cacheReadTokens || 0) + (t.cacheWriteTokens || 0))), ' in · ', h('b', {}, fmtNum(t.outputTokens || 0)), ' out')),
    h('button', { class: 'icon-btn', title: 'Continue this session interactively in a terminal', onclick: () => openInTerminal(current) }, icon('terminal')));
}

function openInTerminal(s) {
  if (!s.claudeSessionId) return toast('Send a first message — then the session can continue in a terminal.', 'warn');
  const dir = s.accountDir || (status && status.defaultAccount);
  emit('terminal-open', { profile: 'claude', resume: s.claudeSessionId, accountDir: dir, fromAccountDir: s.lastAccountDir, projectId: s.projectId, cwd: s.cwd, title: `claude · ${s.title.slice(0, 20)}` });
}

async function openSession(id) {
  try {
    const d = await api(`/api/claude/sessions/${id}`);
    current = d.session;
    storage.set('ccSession', id);
    paintComposerOptions();
    paintHead();
    renderTranscript(d.transcript || []);
    for (const r of $('#cc-session-list').querySelectorAll('.list-item')) r.classList.remove('on');
    loadSessions();
  } catch (e) { toast(e.message, 'crit'); }
}

// Tool cards keyed by tool_use id, so results land on the right card.
let cards = new Map();
let textEl = null;
let textBuf = '';
let frame = 0;

function renderTranscript(events) {
  box().replaceChildren();
  cards = new Map();
  textEl = null; textBuf = '';
  if (!events.length) { box().append(intro()); return; }
  for (const ev of events) handle(ev, { replay: true });
  flushText(true);
  pin.force();
}

function toolSummary(name, input = {}) {
  switch (name) {
    case 'Read': return short(input.file_path || '');
    case 'Write': return `${short(input.file_path || '')} · ${fmtInt(String(input.content || '').split('\n').length)} lines`;
    case 'Edit': case 'MultiEdit': return short(input.file_path || '');
    case 'Bash': return input.description ? `${input.command} — ${input.description}` : input.command;
    case 'Glob': return `${input.pattern}${input.path ? ` in ${short(input.path)}` : ''}`;
    case 'Grep': return `${input.pattern}${input.glob ? ` (${input.glob})` : ''}${input.path ? ` in ${short(input.path)}` : ''}`;
    case 'WebFetch': return input.url;
    case 'WebSearch': return input.query;
    case 'Task': case 'Agent': return input.description || input.subagent_type || '';
    case 'TodoWrite': return `${(input.todos || []).length} items`;
    case 'NotebookEdit': return short(input.notebook_path || '');
    default: return JSON.stringify(input).slice(0, 140);
  }
}

function toolBody(name, input = {}) {
  if ((name === 'Edit' || name === 'MultiEdit')) {
    const edits = name === 'MultiEdit' ? input.edits || [] : [input];
    const pre = h('pre', { class: 'diff' });
    for (const e of edits) {
      for (const l of String(e.old_string || '').split('\n')) pre.append(h('span', { class: 'del' }, `- ${l}\n`));
      for (const l of String(e.new_string || '').split('\n')) pre.append(h('span', { class: 'add' }, `+ ${l}\n`));
    }
    return pre;
  }
  if (name === 'Write') return h('pre', {}, String(input.content || '').slice(0, 4000));
  if (name === 'Bash') return h('pre', {}, `$ ${input.command}`);
  if (name === 'TodoWrite') return h('pre', {}, (input.todos || []).map((t) => `${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '›' : '○'} ${t.content}`).join('\n'));
  return h('pre', {}, JSON.stringify(input, null, 2).slice(0, 4000));
}

const TOOL_ICONS = { Read: 'file', Write: 'file-plus', Edit: 'pencil', MultiEdit: 'pencil', Bash: 'terminal', Glob: 'search', Grep: 'search', WebFetch: 'globe', WebSearch: 'globe', Task: 'bot', Agent: 'bot', TodoWrite: 'list', NotebookEdit: 'pencil' };

function flushText(final = false) {
  if (frame) { cancelAnimationFrame(frame); frame = 0; }
  if (!textEl) return;
  textEl.body.replaceChildren(renderMarkdown(textBuf));
  if (final) { decorateCode(textEl.body); textEl = null; textBuf = ''; }
}

function appendText(t) {
  if (!textEl) {
    const body = h('div', { class: 'body' });
    const el = h('div', { class: 'msg assistant column' }, body);
    box().append(el);
    textEl = { el, body };
    textBuf = '';
  }
  textBuf += t;
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; flushText(false); pin.follow(); });
}

function handle(ev, { replay = false } = {}) {
  switch (ev.type) {
    case 'user_prompt':
      flushText(true);
      box().append(h('div', { class: 'msg user column' }, h('div', { class: 'bubble' }, ev.text)));
      break;
    case 'text':
      if (!ev.parent) appendText(ev.text);
      break;
    case 'assistant_text':
      if (!ev.parent) { appendText(ev.text); if (replay) flushText(true); }
      break;
    case 'tool_use': {
      flushText(true);
      const st = h('span', { class: 'state run' }, icon(replay ? 'check' : 'refresh', replay ? '' : 'spin'));
      const det = h('details', { class: `tool column ${ev.parent ? 'nested' : ''}` },
        h('summary', {}, icon(TOOL_ICONS[ev.name] || 'wrench', 'sm'), h('span', { class: 'name' }, ev.name), h('span', { class: 'arg' }, toolSummary(ev.name, ev.input)), st),
        toolBody(ev.name, ev.input));
      box().append(det);
      cards.set(ev.id, { det, st });
      break;
    }
    case 'tool_result': {
      const c = cards.get(ev.toolUseId);
      if (!c) break;
      c.st.className = `state ${ev.isError ? 'err' : 'ok'}`;
      c.st.replaceChildren(icon(ev.isError ? 'x' : 'check'));
      if (ev.text) c.det.append(h('pre', {}, ev.text.length > 6000 ? `${ev.text.slice(0, 6000)}\n… (${fmtInt(ev.text.length - 6000)} more characters)` : ev.text));
      if (ev.isError) c.det.open = true;
      break;
    }
    case 'result': {
      flushText(true);
      const u = ev.usage || {};
      const parts = [
        h('span', { title: 'Exact cost reported by Claude Code' }, h('b', {}, fmtUsd(ev.costUsd || 0))),
        h('span', { title: 'Input incl. cache reads/writes · output' }, `${fmtNum((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0))} in · ${fmtNum(u.output_tokens || 0)} out`),
        u.cache_read_input_tokens ? h('span', { title: 'Served from the prompt cache' }, `${fmtNum(u.cache_read_input_tokens)} cached`) : null,
        h('span', {}, fmtMs(ev.durationMs)),
        h('span', {}, `${ev.numTurns || 0} step${ev.numTurns === 1 ? '' : 's'}`),
      ];
      box().append(h('div', { class: 'turn-end column' }, parts));
      if (ev.isError) box().append(h('div', { class: 'notice crit column' }, icon('alert'), h('div', { class: 'grow' }, ev.result || 'Claude Code reported an error.')));
      if ((ev.permissionDenials || []).length && !replay) {
        const tools = [...new Set(ev.permissionDenials.map((d) => d.tool))].join(', ');
        box().append(h('div', { class: 'notice warn column' }, icon('lock'), h('div', { class: 'grow' }, `Not allowed under the current permissions: ${tools}.`),
          h('button', { class: 'btn sm', onclick: () => retryWithMode('acceptEdits') }, 'Allow edits & retry'),
          h('button', { class: 'btn sm', onclick: () => retryWithMode('auto') }, 'Auto mode & retry')));
      }
      break;
    }
    case 'account_switch':
      box().append(h('div', { class: 'notice info column' }, icon('repeat'), h('div', { class: 'grow' }, ev.carried ? `Switched to ${acctLabel(ev.to)} — conversation carried over.` : `Switched to ${acctLabel(ev.to)}.`)));
      break;
    case 'limit': {
      const alts = ev.alternatives || [];
      box().append(h('div', { class: 'notice warn column' }, icon('alert'), h('div', { class: 'grow' }, `${acctLabel(ev.account)} hit its usage limit.${alts.length ? '' : ' Add another Claude account to keep going.'}`),
        ...alts.slice(0, 2).map((a) => h('button', { class: 'btn sm', onclick: async () => { await switchAccount(a.dir); resend('Continue where you left off.'); } }, `Continue on ${a.label}`)),
        alts.length ? null : h('button', { class: 'btn sm', onclick: addAccount }, 'Add account')));
      break;
    }
    case 'rate_limit':
      if (!replay) { status = { ...(status || {}), rateLimit: ev.info }; paintChip(); }
      break;
    case 'agent_error':
      flushText(true);
      box().append(h('div', { class: 'notice crit column' }, icon('alert'), h('div', { class: 'grow' }, ev.message)));
      break;
    case 'stopped':
      flushText(true);
      box().append(h('div', { class: 'notice column' }, icon('stop'), h('div', { class: 'grow' }, 'Stopped.')));
      break;
    default:
      break;
  }
  if (!replay) pin.follow();
}

async function retryWithMode(mode) {
  if (mode === 'bypassPermissions' && !(await confirmDialog('Give Claude Code full access?', 'Every tool runs without asking, including shell commands.', { confirm: 'Allow everything', danger: true }))) return;
  $('#cc-mode').value = mode;
  await api(`/api/claude/sessions/${current.id}`, { method: 'PATCH', body: { permissionMode: mode } });
  resend('Permissions updated — please continue with the task.');
}

function resend(text) {
  $('#cc-input').value = text;
  send();
}

// ── Sending ──────────────────────────────────────────────────────────────────
function setBusy(b) {
  busy = b;
  const btn = $('#cc-send');
  btn.classList.toggle('stop', b);
  btn.replaceChildren(icon(b ? 'stop' : 'send'));
  btn.title = b ? 'Stop' : 'Run (Enter)';
  btn.disabled = !b && !$('#cc-input').value.trim();
}

async function ensureSession(text) {
  if (current) return current;
  const proj = activeProject();
  let cwd = proj ? proj.folderPath : null;
  if (!cwd) {
    cwd = await promptDialog('Which folder should Claude Code work in?', { placeholder: '/Users/you/code/my-app', confirm: 'Start', hint: 'Tip: open a project folder first and this is filled in for you.' });
    if (!cwd) return null;
  }
  const d = await api('/api/claude/sessions', { method: 'POST', body: {
    projectId: proj ? proj.id : null, cwd, title: text.slice(0, 60), model: $('#cc-model').value, permissionMode: $('#cc-mode').value,
  } });
  current = d.session;
  storage.set('ccSession', current.id);
  box().replaceChildren();
  paintHead();
  loadSessions();
  return current;
}

async function send() {
  const input = $('#cc-input');
  const text = input.value.trim();
  if (!text || busy) return;
  if (!status || !status.installed) return toast('Claude Code is not installed on this computer.', 'warn');
  const session = await ensureSession(text).catch((e) => { toast(e.message, 'crit'); return null; });
  if (!session) return;
  input.value = '';
  input.dispatchEvent(new Event('input'));
  if (box().querySelector('.welcome')) box().replaceChildren();
  setBusy(true);
  controller = new AbortController();
  setRouteStatus({ text: `Claude Code working in ${session.title}`, state: 'busy' });
  try {
    await stream(`/api/claude/sessions/${session.id}/messages`, { prompt: text }, (ev) => {
      if (ev.type === 'turn_done') { current = { ...current, ...ev.session }; paintHead(); }
      else if (ev.type !== 'heartbeat') handle(ev);
    }, { signal: controller.signal });
  } catch (e) {
    if (e.name !== 'AbortError') handle({ type: 'agent_error', message: e.message });
  } finally {
    flushText(true);
    setBusy(false);
    controller = null;
    setRouteStatus({ provider: 'claude', model: 'Claude Code' });
    loadSessions();
    loadAccounts();
    emit('usage-changed');
  }
}

async function stop() {
  if (current) await api(`/api/claude/sessions/${current.id}/stop`, { method: 'POST', body: {} }).catch(() => {});
}

export function newSession() {
  current = null;
  storage.set('ccSession', null);
  box().replaceChildren(intro());
  paintHead();
  loadSessions();
  $('#cc-input').focus();
}

export function initClaude() {
  pin = stickToBottom(box());
  box().append(intro());
  const input = $('#cc-input');
  const fit = autosize(input);
  input.addEventListener('input', () => { if (!busy) $('#cc-send').disabled = !input.value.trim(); fit(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
  });
  $('#cc-send').addEventListener('click', () => (busy ? stop() : send()));
  $('#btn-new-cc').addEventListener('click', newSession);
  $('#btn-add-claude-account').addEventListener('click', addAccount);
  $('#btn-cc-history-refresh').addEventListener('click', loadHistory);
  $('#chip-claude').addEventListener('click', () => emit('open-view', 'claude'));
  $('#cc-mode').addEventListener('change', async (e) => {
    let mode = e.target.value;
    if (mode === 'bypassPermissions' && !(await confirmDialog('Give Claude Code full access?', 'Every tool — including shell commands — runs without asking. Use only in a folder you are happy to have changed.', { confirm: 'Allow everything', danger: true }))) {
      mode = (current && current.permissionMode) || 'acceptEdits';
      e.target.value = mode;
      return;
    }
    storage.set('ccMode', mode);
    if (current) api(`/api/claude/sessions/${current.id}`, { method: 'PATCH', body: { permissionMode: mode } }).then((d) => { current = { ...current, ...d.session }; });
  });
  $('#cc-model').addEventListener('change', (e) => {
    storage.set('ccModel', e.target.value);
    if (current) api(`/api/claude/sessions/${current.id}`, { method: 'PATCH', body: { model: e.target.value } }).then((d) => { current = { ...current, ...d.session }; });
  });
  on('project-changed', () => { current = null; box().replaceChildren(intro()); loadSessions(); loadHistory(); paintHead(); });
  on('assistant-tab', (t) => { if (t === 'claude') { loadAccounts(); loadHistory(); } });
}

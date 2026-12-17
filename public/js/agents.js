// ─── Who answers: the picker, and agent conversations ────────────────────────
// The composer's picker chooses who handles the next message:
//   Auto          the model that fits the request (server-side task routing)
//   Multi-agent   planner → specialists → critic → aggregator
//   an agent      Claude Code, OpenCode, Gemini CLI, Codex or one you added, working in
//                 the project folder
// Picking a different agent mid-conversation hands the conversation over: the server
// gives the new agent what was said so far (server/agents/sessions.js). Picking an
// agent while reading a chat starts an agent conversation that carries the chat along.

import { api, stream, state, emit, on, activeProject } from './api.js';
import { $, $$, h, icon, toast, menu, dialog, confirmDialog, renderMarkdown, decorateCode, fmtNum, fmtInt, fmtMs, fmtUsd, stickToBottom, storage } from './ui.js';
import { setRouteStatus, setPage } from './layout.js';
import { claudeAccounts, acctLabel, addAccount, noteRateLimit, onClaudeAccounts, loadAccounts } from './claude.js';

const MODEL_CHOICES = {
  auto: { name: 'Auto', icon: 'zap', hint: 'Swarm chooses an AI model for each message. Right for most questions.' },
  moa: { name: 'Multi-agent', icon: 'layers', hint: 'Several models work on one request: one plans, others do the parts, one checks. Slower, for bigger tasks.' },
};
const PERMISSIONS = [['plan', 'Plan only'], ['edit', 'Edit files'], ['full', 'Full access']];

let catalog = [];
let current = null;        // the agent conversation on screen (session object), or null
let busy = false;
let running = null;        // { id } of the session whose turn is in flight; kept apart from `current`, which follows what is on screen
let controller = null;
let pin;
let skillsCache = null;

const box = () => $('#agent-messages');
export const isAgent = (id) => !!id && !MODEL_CHOICES[id];
export const agentBusy = () => busy;
const agentInfo = (id) => catalog.find((a) => a.id === id) || null;
const agentName = (id) => (MODEL_CHOICES[id] ? MODEL_CHOICES[id].name : (agentInfo(id) || {}).name || id);

// ── Catalog ──────────────────────────────────────────────────────────────────
export async function loadAgents() {
  try { catalog = (await api('/api/agents')).agents || []; } catch (e) { catalog = []; }
  if (isAgent(state.agent) && !agentInfo(state.agent)) state.agent = 'auto';
  paintPicker();
  return catalog;
}
export const agentCatalog = () => catalog;

// ── Picker and the controls that depend on it ────────────────────────────────
export function selectAgent(id, { quiet = false } = {}) {
  if (isAgent(id)) {
    const a = agentInfo(id);
    if (!a) return;
    if (!a.installed || !a.ready) {
      toast(a.note || `${a.name} is not ready yet.`, 'warn', 7000);
      setPage('settings', { section: 'agents' });
      return;
    }
  }
  state.agent = id;
  storage.set('agent', id);
  paintPicker();
  if (!quiet) emit('agent-changed', id);
  $('#chat-input').focus();
}

function paintPicker() {
  const id = state.agent || 'auto';
  $('#agent-label').textContent = agentName(id);
  $('#agent-picker').title = MODEL_CHOICES[id] ? `${agentName(id)}: ${MODEL_CHOICES[id].hint}` : `${agentName(id)} reads and edits files in your project folder.`;
  $('#agent-icon').replaceChildren();
  $('#agent-icon').innerHTML = `<use href="#i-${MODEL_CHOICES[id] ? MODEL_CHOICES[id].icon : 'bot'}"/>`;
  const agent = isAgent(id);
  $('#perm-select').hidden = !agent;
  $('#fast-wrap').hidden = id !== 'moa';
  if (agent) paintAgentModels(id);
  else emit('paint-model-select');
  $('#chat-input').placeholder = agent ? `Tell ${agentName(id)} what to do in this project…` : 'Ask anything, or describe what to build…';
  $('#composer-note').textContent = agent ? `${agentName(id)} works in ${activeProject() ? activeProject().name : 'your project folder'}` : '';
  paintSkillsButton();
}

function paintAgentModels(id) {
  const a = agentInfo(id) || {};
  const sel = $('#model-select');
  sel.title = `The model ${agentName(id)} uses`;
  const keep = storage.get(`agentModel.${id}`, null);
  const models = (a.models || []).filter((m) => m !== 'default');
  sel.replaceChildren(
    h('option', { value: '' }, a.defaultModel ? `Default (${a.defaultModel})` : 'Default model'),
    ...models.map((m) => h('option', { value: m }, m)));
  sel.value = keep && [...sel.options].some((o) => o.value === keep) ? keep : '';
  const perm = $('#perm-select');
  perm.replaceChildren(...PERMISSIONS.map(([v, label]) => h('option', { value: v }, label)));
  perm.value = (current && current.agent === id && current.permission) || storage.get('agentPerm', 'edit');
}

/** The model the next agent turn should use ('' = the agent's own default, or the preferred one). */
function chosenModel(id) {
  const v = $('#model-select').value;
  if (v) return v;
  const a = agentInfo(id) || {};
  return a.defaultModel || '';
}

function openPicker(anchor) {
  const items = [
    { header: 'Models' },
    { label: 'Auto: the best model for each request', icon: 'zap', hint: MODEL_CHOICES.auto.hint, onclick: () => selectAgent('auto') },
    { label: 'Multi-agent: plan, specialists, review', icon: 'layers', hint: MODEL_CHOICES.moa.hint, onclick: () => selectAgent('moa') },
    'sep',
    { header: 'Coding agents (work in your project folder)' },
    ...catalog.map((a) => ({
      label: `${a.name}${!a.installed ? ' · not installed' : !a.ready ? ' · needs setup' : ''}`,
      icon: a.ready ? 'bot' : 'alert',
      onclick: () => selectAgent(a.id),
    })),
    'sep',
    { label: 'Add or manage agents…', icon: 'plus', onclick: () => setPage('settings', { section: 'agents' }) },
  ];
  menu(anchor, items);
}

// ── Skills ───────────────────────────────────────────────────────────────────
async function loadSkills() {
  try {
    const q = state.projectId ? `?projectId=${encodeURIComponent(state.projectId)}` : '';
    skillsCache = (await api(`/api/skills${q}`)).skills || [];
  } catch (e) { skillsCache = []; }
  return skillsCache;
}

/** Skills for the next message: the agent conversation's own, else the chat default. */
export function activeSkills() {
  if (current && isAgent(state.agent)) return current.skills || [];
  return storage.get('skills', []);
}

function paintSkillsButton() {
  const n = activeSkills().length;
  $('#skills-label').textContent = n ? `Skills · ${n}` : 'Skills';
  $('#skills-btn').classList.toggle('on', n > 0);
}

async function chooseSkills() {
  const list = await loadSkills();
  const on = new Set(activeSkills());
  if (!list.length) {
    const go = await dialog({ title: 'Skills', body: 'No skills yet. Skills are instructions an agent or model follows, such as your review checklist or house style. Create one, or add a folder of SKILL.md files.', actions: [{ label: 'Close', value: false }, { label: 'Open Skills', value: true, primary: true }] });
    if (go) setPage('settings', { section: 'skills' });
    return;
  }
  const boxes = list.map((s) => {
    const cb = h('input', { type: 'checkbox', checked: on.has(s.id) || undefined, value: s.id });
    return h('label', { class: 'check-row' }, cb, h('span', { class: 't' }, h('b', {}, s.name), h('span', { class: 'sub' }, `${s.description || ''}${s.description ? ' · ' : ''}${s.source}`)));
  });
  const ok = await dialog({
    title: 'Skills for this conversation', wide: true,
    body: h('div', { class: 'check-list' }, boxes),
    actions: [{ label: 'Manage skills', value: 'manage' }, { label: 'Cancel', value: null }, { label: 'Use these', value: 'save', primary: true }],
  });
  if (ok === 'manage') { setPage('settings', { section: 'skills' }); return; }
  if (ok !== 'save') return;
  const ids = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
  if (current && isAgent(state.agent)) {
    const d = await api(`/api/agents/sessions/${current.id}`, { method: 'PATCH', body: { skills: ids } }).catch((e) => toast(e.message, 'crit'));
    if (d) current = d.session;
  }
  storage.set('skills', ids);
  paintSkillsButton();
}

// ── Conversation header ──────────────────────────────────────────────────────
export function paintAgentHead() {
  const head = $('#convo-head');
  if (!current) return;
  const t = current.totals || {};
  const claudeUsed = !!current.claudeSession || current.agent === 'claude' || state.agent === 'claude';
  const accts = claudeAccounts();
  let acctSel = null;
  let auto = null;
  if (claudeUsed && accts.length) {
    const active = (current.claudeSession && current.claudeSession.accountDir) || (current.claude && current.claude.accountDir) || (accts.find((a) => a.isDefault) || {}).dir;
    acctSel = h('select', { class: 'field', title: 'Claude account for Claude Code turns. Switching keeps the conversation.', 'aria-label': 'Claude account' },
      accts.map((a) => h('option', { value: a.dir, selected: a.dir === active || undefined }, `Claude: ${a.label}${a.status && a.status.loggedIn === false ? ' (signed out)' : ''}`)),
      h('option', { value: '__add' }, 'Add a Claude account…'));
    acctSel.addEventListener('change', async () => {
      if (acctSel.value === '__add') { acctSel.value = active; await addAccount(); return; }
      const d = await api(`/api/agents/sessions/${current.id}`, { method: 'PATCH', body: { claudeAccountDir: acctSel.value } }).catch((e) => toast(e.message, 'crit'));
      if (d) { current = d.session; toast(`Claude Code continues on ${acctLabel(acctSel.value)}, with the whole conversation.`, 'good'); }
    });
    if (accts.length > 1) {
      const cb = h('input', { type: 'checkbox', checked: !!((current.claudeSession && current.claudeSession.autoSwitch) || (current.claude && current.claude.autoSwitch)) || undefined });
      cb.addEventListener('change', async () => {
        const d = await api(`/api/agents/sessions/${current.id}`, { method: 'PATCH', body: { claudeAutoSwitch: cb.checked } }).catch((e) => toast(e.message, 'crit'));
        if (d) current = d.session;
      });
      auto = h('label', { class: 'switch', title: 'When a Claude account reaches its usage limit, continue on the next signed-in one' }, cb, h('span', { class: 'track' }), 'Auto-switch');
    }
  }
  const cs = current.claudeSession;
  head.replaceChildren(...[
    h('span', { class: 'title', title: current.cwd }, current.title),
    h('span', { class: 'badge' }, icon('bot', 'sm'), agentName(current.agent)),
    acctSel, auto,
    h('span', { class: 'grow' }),
    h('span', { class: 'cc-stats', title: 'This conversation so far' },
      h('span', {}, h('b', {}, fmtNum(t.inputTokens || 0)), ' in · ', h('b', {}, fmtNum(t.outputTokens || 0)), ' out'),
      t.costUsd ? h('span', {}, h('b', {}, fmtUsd(t.costUsd)), ' spent') : null),
    cs && cs.claudeSessionId ? h('button', { class: 'icon-btn', title: 'Continue the Claude Code side interactively in a terminal', onclick: () => emit('terminal-open', { profile: 'claude', resume: cs.claudeSessionId, accountDir: cs.accountDir, fromAccountDir: cs.lastAccountDir, projectId: current.projectId, cwd: current.cwd, title: `claude · ${current.title.slice(0, 20)}` }) }, icon('terminal')) : null].filter(Boolean));
}

// ── Showing a conversation ───────────────────────────────────────────────────
export function showAgentView(show) {
  box().hidden = !show;
  $('#messages').hidden = show;
}

export async function openAgentSession(id) {
  try {
    const d = await api(`/api/agents/sessions/${id}`);
    current = d.session;
    state.agentSessionId = current.id;
    storage.set('agentSession', current.id);
    if (agentInfo(current.agent)) { state.agent = current.agent; storage.set('agent', current.agent); }
    showAgentView(true);
    paintPicker();
    paintAgentHead();
    renderTranscript(d.transcript || []);
  } catch (e) {
    toast(e.message, 'crit');
    closeAgentSession();
  }
}

/** Leave the agent conversation (the chat view takes over). */
export function closeAgentSession() {
  current = null;
  state.agentSessionId = null;
  storage.set('agentSession', null);
  showAgentView(false);
  paintSkillsButton();
}

/** Start fresh with the selected agent: an empty agent view, created on first send. */
export function newAgentConversation() {
  current = null;
  state.agentSessionId = null;
  storage.set('agentSession', null);
  showAgentView(true);
  box().replaceChildren(intro());
  $('#convo-head').replaceChildren(h('span', { class: 'title' }, 'New conversation'), h('span', { class: 'badge' }, icon('bot', 'sm'), agentName(state.agent)));
  paintSkillsButton();
}

function intro() {
  const proj = activeProject();
  const a = agentInfo(state.agent) || {};
  return h('div', { class: 'column welcome', style: { marginTop: '8vh' } },
    h('h1', {}, proj ? `${a.name || 'An agent'} in ${proj.name}` : (a.name || 'Coding agent')),
    h('p', {}, proj
      ? 'Describe a task. The agent reads the code, edits files and runs commands in this folder; every step appears here. Switch agents from the picker at any time and the next one picks up where this one stopped.'
      : 'Open a project folder first. Agents work inside a folder.'),
    proj ? null : h('button', { class: 'btn primary', onclick: () => emit('open-folder') }, icon('folder-open', 'sm'), 'Open a folder'));
}

// ── Rendering events ─────────────────────────────────────────────────────────
let cards = new Map();
let textEl = null;
let textBuf = '';
let frame = 0;
let lastSpeaker = null;
let turnUsage = null;
let turnStart = 0;

const short = (p) => (current && p && [`${current.cwd}/`, `${current.cwd}\\`].some((d) => String(p).startsWith(d)) ? String(p).slice(current.cwd.length + 1) : p);

function renderTranscript(events) {
  box().replaceChildren();
  cards = new Map();
  textEl = null; textBuf = ''; lastSpeaker = null;
  if (!events.length) { box().append(intro()); return; }
  for (const ev of events) handle(ev, { replay: true });
  flushText(true);
  pin.force();
}

const TOOL_ICONS = { read: 'file', write: 'file-plus', edit: 'pencil', multiedit: 'pencil', bash: 'terminal', glob: 'search', grep: 'search', list: 'files', webfetch: 'globe', websearch: 'globe', task: 'bot', agent: 'bot', todowrite: 'list', notebookedit: 'pencil' };

function toolSummary(name, input = {}, title = '') {
  const n = String(name || '').toLowerCase();
  const file = input.file_path || input.filePath || input.path || input.notebook_path;
  switch (n) {
    case 'read': case 'edit': case 'multiedit': case 'notebookedit': return short(file || title || '');
    case 'write': return `${short(file || '')} · ${fmtInt(String(input.content || '').split('\n').length)} lines`;
    case 'bash': return input.description ? `${input.command} (${input.description})` : (input.command || title);
    case 'glob': return `${input.pattern || ''}${input.path ? ` in ${short(input.path)}` : ''}`;
    case 'grep': return `${input.pattern || ''}${input.glob ? ` (${input.glob})` : ''}${input.path ? ` in ${short(input.path)}` : ''}`;
    case 'webfetch': return input.url || title;
    case 'websearch': return input.query || title;
    case 'task': case 'agent': return input.description || input.subagent_type || title;
    case 'todowrite': return `${(input.todos || []).length} items`;
    default: return title || JSON.stringify(input).slice(0, 140);
  }
}

function toolBody(name, input = {}) {
  const n = String(name || '').toLowerCase();
  if (n === 'edit' || n === 'multiedit') {
    const edits = n === 'multiedit' ? input.edits || [] : [input];
    const pre = h('pre', { class: 'diff' });
    for (const e of edits) {
      for (const l of String(e.old_string ?? e.oldString ?? '').split('\n')) pre.append(h('span', { class: 'del' }, `- ${l}\n`));
      for (const l of String(e.new_string ?? e.newString ?? '').split('\n')) pre.append(h('span', { class: 'add' }, `+ ${l}\n`));
    }
    return pre;
  }
  if (n === 'write') return h('pre', {}, String(input.content || '').slice(0, 4000));
  if (n === 'bash') return h('pre', {}, `$ ${input.command || ''}`);
  if (n === 'todowrite') return h('pre', {}, (input.todos || []).map((t) => `${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '›' : '○'} ${t.content}`).join('\n'));
  return h('pre', {}, JSON.stringify(input, null, 2).slice(0, 4000));
}

function flushText(final = false) {
  if (frame) { cancelAnimationFrame(frame); frame = 0; }
  if (!textEl) return;
  textEl.body.replaceChildren(renderMarkdown(textBuf));
  if (final) { decorateCode(textEl.body); textEl = null; textBuf = ''; }
}

function speakerHead(agent) {
  if (lastSpeaker === agent) return null;
  lastSpeaker = agent;
  return h('div', { class: 'msg-head' }, icon('bot', 'sm'), h('span', { class: 'who' }, agentName(agent)));
}

function appendText(t, agent) {
  if (!textEl) {
    const body = h('div', { class: 'body' });
    const el = h('div', { class: 'msg assistant column' }, speakerHead(agent), body);
    box().append(el);
    textEl = { el, body };
    textBuf = '';
  }
  textBuf += t;
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; flushText(false); pin.follow(); });
}

function note(kind, ic, text, ...actions) {
  return h('div', { class: `notice ${kind} column` }, icon(ic), h('div', { class: 'grow' }, text), ...actions);
}

function handle(ev, { replay = false } = {}) {
  switch (ev.type) {
    case 'context':
      box().append(note('info', 'history', 'Continued from a chat. The agent was given that conversation.'));
      break;
    case 'handoff':
      flushText(true);
      box().append(note('info', 'repeat', `${agentName(ev.from)} → ${agentName(ev.to)}.${ev.carried ? ' The conversation so far was passed along.' : ''}`));
      lastSpeaker = null;
      break;
    case 'user_prompt':
      flushText(true);
      lastSpeaker = null;
      box().append(h('div', { class: 'msg user column' }, h('div', { class: 'bubble' }, ev.text)));
      break;
    case 'text':
      if (!ev.parent) appendText(ev.text, ev.agent);
      break;
    case 'assistant_text':
      if (!ev.parent) { appendText(ev.text, ev.agent); if (replay) flushText(true); }
      break;
    case 'thinking':
      break;
    case 'tool_use': {
      flushText(true);
      const head = speakerHead(ev.agent);
      if (head) box().append(h('div', { class: 'column' }, head));
      const st = h('span', { class: 'state run' }, icon(replay ? 'check' : 'refresh', replay ? '' : 'spin'));
      const det = h('details', { class: `tool column ${ev.parent ? 'nested' : ''}` },
        h('summary', {}, icon(TOOL_ICONS[String(ev.name || '').toLowerCase()] || 'wrench', 'sm'), h('span', { class: 'name' }, ev.name), h('span', { class: 'arg' }, toolSummary(ev.name, ev.input, ev.title)), st),
        toolBody(ev.name, ev.input));
      box().append(det);
      cards.set(ev.id, { det, st });
      break;
    }
    case 'tool_result': {
      const c = cards.get(ev.toolUseId || ev.id);
      if (!c) break;
      c.st.className = `state ${ev.isError ? 'err' : 'ok'}`;
      c.st.replaceChildren(icon(ev.isError ? 'x' : 'check'));
      if (ev.text) c.det.append(h('pre', {}, ev.text.length > 6000 ? `${ev.text.slice(0, 6000)}\n… (${fmtInt(ev.text.length - 6000)} more characters)` : ev.text));
      if (ev.isError) c.det.open = true;
      break;
    }
    case 'usage':
      if (turnUsage) {
        turnUsage.in += ev.inputTokens || 0; turnUsage.out += ev.outputTokens || 0;
        turnUsage.cached += ev.cachedTokens || 0; turnUsage.cost += ev.costUsd || 0; turnUsage.exact = true;
      }
      break;
    case 'account_switch':
      box().append(note('info', 'repeat', ev.carried ? `Claude Code moved to ${acctLabel(ev.to)}, with the conversation.` : `Claude Code moved to ${acctLabel(ev.to)}.`));
      break;
    case 'limit': {
      const alts = ev.alternatives || [];
      box().append(note('warn', 'alert', `${acctLabel(ev.account)} reached its usage limit.${alts.length ? '' : ' Add another Claude account to keep going, or pick another agent.'}`,
        ...alts.slice(0, 2).map((a) => h('button', { class: 'btn sm', onclick: async () => {
          await api(`/api/agents/sessions/${current.id}`, { method: 'PATCH', body: { claudeAccountDir: a.dir } });
          send('Continue where you left off.');
        } }, `Continue on ${a.label}`)),
        alts.length ? null : h('button', { class: 'btn sm', onclick: addAccount }, 'Add account')));
      break;
    }
    case 'rate_limit':
      if (!replay) noteRateLimit(ev.info);
      break;
    case 'agent_error':
    case 'error':
      flushText(true);
      box().append(note('crit', 'alert', ev.message || 'The agent reported an error.'));
      break;
    case 'stopped':
      flushText(true);
      box().append(note('', 'stop', 'Stopped.'));
      break;
    default:
      break;
  }
  if (!replay) pin.follow();
}

function turnEnd(agent) {
  if (!turnUsage) return;
  const u = turnUsage;
  const parts = [
    h('span', {}, agentName(agent)),
    h('span', { title: u.exact ? 'Reported by the agent' : 'Estimated (≈ characters ÷ 4): this agent does not report tokens' }, `${u.exact ? '' : '≈'}${fmtNum(u.in)} in · ${fmtNum(u.out)} out`),
    u.cached ? h('span', {}, `${fmtNum(u.cached)} cached`) : null,
    u.cost ? h('span', { title: 'Reported by the agent' }, fmtUsd(u.cost)) : null,
    h('span', {}, fmtMs(Date.now() - turnStart)),
  ];
  box().append(h('div', { class: 'turn-end column' }, parts));
}

// ── Sending ──────────────────────────────────────────────────────────────────
function setBusy(b) {
  busy = b;
  emit('composer-busy', b);
}

async function ensureSession(text, { seed = '' } = {}) {
  if (current) return current;
  let proj = activeProject();
  if (!proj) {
    emit('open-folder');
    toast('Open a project folder first. Agents work inside a folder.', 'warn');
    return null;
  }
  const d = await api('/api/agents/sessions', { method: 'POST', body: {
    projectId: proj.id, agent: state.agent, model: chosenModel(state.agent), permission: $('#perm-select').value,
    title: text.length > 60 ? `${text.slice(0, 60)}…` : text, skills: storage.get('skills', []), seed,
  } });
  current = d.session;
  state.agentSessionId = current.id;
  storage.set('agentSession', current.id);
  box().replaceChildren();
  if (seed) handle({ type: 'context' }, { replay: true });
  paintAgentHead();
  emit('conversations-changed');
  return current;
}

/** Send to the selected agent. `seed` is a chat being carried into a new agent conversation. */
export async function sendToAgent(text, { seed = '' } = {}) {
  if (busy) return false;
  const session = await ensureSession(text, { seed }).catch((e) => { toast(e.message, 'crit'); return null; });
  if (!session) return false;
  showAgentView(true);
  if (box().querySelector('.welcome')) box().replaceChildren();
  // Model and permissions follow the composer for this turn.
  const model = chosenModel(state.agent);
  const permission = $('#perm-select').value;
  if (session.model !== model || session.permission !== permission) {
    // If this fails the turn would run with the old model and permission, maybe with more access than the composer shows: do not start it.
    const d = await api(`/api/agents/sessions/${session.id}`, { method: 'PATCH', body: { model, permission } }).catch((e) => { toast(`Could not apply model and permissions: ${e.message}. Nothing was sent.`, 'crit'); return null; });
    if (!d) return false;
    if (current && current.id === session.id) current = d.session;
  }
  running = { id: session.id };
  setBusy(true);
  controller = new AbortController();
  turnUsage = { in: 0, out: 0, cached: 0, cost: 0, exact: false };
  turnStart = Date.now();
  const agent = state.agent;
  // The conversation on screen can change while the turn runs (another one opened, this one deleted).
  // Only draw into the view while it still shows this session, and never bring a closed one back.
  const live = () => !!current && current.id === session.id;
  setRouteStatus({ text: `${agentName(agent)} working in ${session.title}`, state: 'busy' });
  try {
    await stream(`/api/agents/sessions/${session.id}/messages`, { prompt: text, agent }, (ev) => {
      if (!live()) return;
      if (ev.type === 'turn_done') { current = { ...current, ...ev.session }; paintAgentHead(); }
      else if (ev.type !== 'heartbeat') handle(ev);
    }, { signal: controller.signal });
  } catch (e) {
    if (e.name !== 'AbortError') handle({ type: 'agent_error', message: e.message });
  } finally {
    flushText(true);
    if (live()) turnEnd(agent);
    turnUsage = null;
    running = null;
    setBusy(false);
    controller = null;
    setRouteStatus({ provider: agentName(agent), model: current ? current.title : '' });
    emit('files-changed');   // the agent may have written files: the explorer reloads
    emit('conversations-changed');
    emit('usage-changed');
    if (agent === 'claude') loadAccounts();
  }
  return true;
}

function send(text) {
  $('#chat-input').value = text;
  emit('composer-send');
}

/** Stop the turn in flight: the running session, even when another conversation is on screen now. */
export async function stopAgent() {
  const id = running ? running.id : (current && current.id);
  if (id) await api(`/api/agents/sessions/${id}/stop`, { method: 'POST', body: {} }).catch(() => {});
}

/** The agent conversation as plain text, for carrying into a chat. */
export async function agentContext() {
  if (!current) return '';
  try {
    const d = await api(`/api/agents/sessions/${current.id}`);
    return (d.transcript || []).map((ev) => (ev.type === 'user_prompt' ? `User: ${ev.text}`
      : ev.type === 'assistant_text' ? `${ev.agentName || 'Agent'}: ${ev.text}` : null)).filter(Boolean).join('\n\n').slice(-8000);
  } catch (e) { return ''; }
}

// ── Sidebar rows ─────────────────────────────────────────────────────────────
export async function listAgentSessions() {
  if (!state.projectId) return [];
  try { return (await api(`/api/agents/sessions?projectId=${encodeURIComponent(state.projectId)}`)).sessions || []; } catch (e) { return []; }
}

export async function renameAgentSession(id, title) {
  await api(`/api/agents/sessions/${id}`, { method: 'PATCH', body: { title } });
  if (current && current.id === id) { current.title = title; paintAgentHead(); }
}

export async function deleteAgentSession(id) {
  await api(`/api/agents/sessions/${id}`, { method: 'DELETE' });
  if (current && current.id === id) closeAgentSession();
}

export const currentAgentSession = () => current;

export function initAgents() {
  pin = stickToBottom(box());
  state.agent = storage.get('agent', 'auto');
  $('#agent-picker').addEventListener('click', (e) => openPicker(e.currentTarget));
  $('#skills-btn').addEventListener('click', chooseSkills);
  $('#perm-select').addEventListener('change', async (e) => {
    if (e.target.value === 'full' && !(await confirmDialog('Give the agent full access?', 'Every tool, including shell commands, runs without asking. Use this only in a folder you are happy to have changed.', { confirm: 'Allow everything', danger: true }))) {
      e.target.value = storage.get('agentPerm', 'edit');
      return;
    }
    storage.set('agentPerm', e.target.value);
  });
  $('#model-select').addEventListener('change', (e) => { if (isAgent(state.agent)) storage.set(`agentModel.${state.agent}`, e.target.value); });
  onClaudeAccounts(() => { if (current) paintAgentHead(); });
  on('agent-session-selected', (id) => openAgentSession(id));
  on('agent-adopt-claude', async (r) => {
    try {
      const d = await api('/api/agents/sessions', { method: 'POST', body: { projectId: state.projectId, resumeClaudeSessionId: r.sessionId, fromAccountDir: r.accountDir, title: r.title.slice(0, 80) } });
      setPage('chat');
      await openAgentSession(d.session.id);
      emit('conversations-changed');
      toast('Picked up. Your next message continues that Claude Code conversation.', 'good');
    } catch (e) { toast(e.message, 'crit'); }
  });
  on('project-changed', () => { if (current) closeAgentSession(); skillsCache = null; paintPicker(); });
  on('keys-changed', () => loadAgents());
  on('agents-changed', () => loadAgents());
}

// ─── Swarm Dispatch: the phone's page ────────────────────────────────────────
// Swarm IDE on the computer, from a phone. The conversations are the computer's own, drawn and
// followed by the same code (js/conversation.js), with three tabs around them. The work belongs to
// the computer: it goes on while the phone is locked or out of reach, and the page finds it again.
// Keys, coding agents and project folders are set up on the computer.

import { api, state, on } from '../js/api.js';
import { $, $$, h, icon, toast, dialog, autosize, copyText, storage, fmtAgo, fmtInt, fmtNum, fmtUsd } from '../js/ui.js';
import { Conversation, titleOf, pastedKey } from '../js/conversation.js';
import { MODEL_CHOICES, isAgent, modelOptions, agentModelOptions, permissionOptions, fillSelect, examples, confirmFullAccess } from '../js/choices.js';

const VIEWS = { chat: '#m-messages', tasks: '#m-tasks-panel', settings: '#m-settings-panel' };
const OUTCOMES = { running: ['refresh', 'Working'], done: ['check', 'Done'], failed: ['alert', 'Failed'], stopped: ['stop', 'Stopped'] };

const within = (ms) => ({ signal: AbortSignal.timeout(ms) });   // a computer that is asleep does not refuse, it says nothing

const input = $('#m-input');
let talk;                 // the conversation on screen
let tab = 'chat';
let connected = null;     // does the computer answer? null until it is known
let agents = [];          // every coding agent, also those that cannot work yet
let known = false;        // it is known who can answer
let tasks = [];           // every conversation, newest first
let agent = storage.get('phone.agent', 'auto');   // who was chosen to answer; who() is who can
let own = null;           // what the open conversation uses: { agent, model, permission }
let backTo = storage.get('phone.conversation', null);   // the one to open again, until that is done

const agentInfo = (id) => agents.find((a) => a.id === id) || {};
const agentName = (id) => (MODEL_CHOICES[id] || agentInfo(id)).name || id;
const canWork = (a) => a.installed && a.ready;
const who = () => $('#m-agent').value || 'auto';

// ── Tabs ─────────────────────────────────────────────────────────────────────
function show(name) {
  tab = name;
  for (const [view, sel] of Object.entries(VIEWS)) $(sel).classList.toggle('visible', view === name);
  for (const b of $$('.m-nav-btn')) {
    b.classList.toggle('on', b.dataset.tab === name);
    b.setAttribute('aria-current', String(b.dataset.tab === name));
  }
  $('#m-input-bar').hidden = name !== 'chat';
  paintHead();
  if (name === 'chat') talk.pin.follow();
  if (name === 'tasks') refresh();
  if (name === 'settings') paintSettings();
}

/** The phone's Back button leads to the chat from the other tabs, and out of the app only from there. */
function go(name) {
  if (name === tab) return;
  if (name === 'chat' && history.state) { history.back(); return; }   // popstate shows it
  if (tab === 'chat') history.pushState({ tab: name }, ''); else history.replaceState({ tab: name }, '');
  show(name);
}

function paintHead() {
  const s = talk.session;
  $('#m-title').textContent = { tasks: 'Tasks', settings: 'Settings' }[tab] || (s ? s.title : 'New conversation');
  const [kind, text] = connected === null ? ['warn', 'Connecting…']
    : !connected ? ['crit', 'Can\'t reach your computer']
      : talk.lost ? ['warn', 'Reconnecting…'] : ['good', 'Connected'];
  $('#conn-dot').className = `dot ${kind}`;
  $('#conn-label').textContent = text;
}

// ── Who answers, where and how ───────────────────────────────────────────────
/** What the open conversation already uses with this answerer, else what was chosen last on this phone. */
const inUse = (what, key, fallback) => (own && own.agent === who() && own[what]) || storage.get(key, fallback);

function paintChoices() {
  const s = talk.session;
  const able = agents.filter(canWork);
  fillSelect($('#m-agent'), [
    ...Object.entries(MODEL_CHOICES).map(([id, c]) => h('option', { value: id }, c.name)),
    ...(able.length ? [h('optgroup', { label: 'Coding agents' }, able.map((a) => h('option', { value: a.id }, a.name)))] : []),
  ], agent, 'auto');

  // A conversation stays in its folder. One that has none can be given one.
  const folder = $('#m-folder');
  const inFolder = s && s.cwd && !s.projectId ? s.cwd.split(/[\\/]/).pop() : null;
  fillSelect(folder, [h('option', { value: '' }, inFolder || 'No folder'), ...state.projects.map((p) => h('option', { value: p.id }, p.name))],
    s ? s.projectId || '' : storage.get('phone.folder', ''), '');
  folder.disabled = !!(s && s.cwd);
  folder.hidden = !inFolder && !state.projects.length;

  const id = who();
  const model = $('#m-model');
  if (isAgent(id)) {
    const keep = inUse('model', `phone.model.${id}`, '');
    fillSelect(model, agentModelOptions(agentInfo(id), keep), keep, '');
    fillSelect($('#m-permission'), permissionOptions(), inUse('permission', 'phone.permission', 'edit'), 'edit');
  } else fillSelect(model, modelOptions(state.models), inUse('model', 'phone.model', 'auto'), 'auto');
  $('#m-permission').hidden = !isAgent(id);
  input.placeholder = isAgent(id) ? `Tell ${agentName(id)} what to do…` : 'Ask anything…';
}

/** What the next message is sent with: all that the choices above the message box show. */
function composer() {
  const id = who();
  const model = $('#m-model').value;
  return {
    agent: id, model: isAgent(id) ? model || agentInfo(id).defaultModel || '' : model,
    permission: isAgent(id) ? $('#m-permission').value : undefined,
    skills: (talk.session && talk.session.skills) || [],
  };
}

/** Who can answer, and in which folders. Asked again whenever the page is looked at: it changes on the computer. */
async function loadChoices() {
  const get = async (path, key, ms = 8000) => { try { return (await api(path, within(ms)))[key] || []; } catch { return null; } };
  const [models, projects, all] = await Promise.all([get('/api/models', 'providers'), get('/api/projects', 'projects'), get('/api/agents?quick=1', 'agents')]);
  if (models) state.models = models;
  if (projects) state.projects = projects;
  if (all) agents = all;
  known = !!(models && all);
  paintChoices();
  paintTasks();
  talk.repaint();
  // Which models an agent has takes longer: each program is asked.
  if (all && all.some(canWork)) get('/api/agents', 'agents', 60000).then((more) => { if (more) { agents = more; paintChoices(); } });
}

function welcome() {
  const nobody = known && !state.models.some((p) => !p.agent) && !agents.some(canWork);
  const what = nobody ? 'Nobody can answer yet. In Swarm IDE on the computer, add an API key or set up a coding agent.'
    : isAgent(who()) ? `${agentName(who())} works in a folder on your computer. You see every step here.` : MODEL_CHOICES[who()].hint;
  return h('div', { class: 'welcome column' }, h('h1', {}, 'What should your computer do?'), h('p', {}, what),
    nobody ? null : examples(!!$('#m-folder').value, (text) => { fill(text); input.focus(); }));
}

// ── Sending ──────────────────────────────────────────────────────────────────
function fill(text) {
  input.value = text;
  input.dispatchEvent(new Event('input'));
}

function paintSend() {
  const send = $('#m-send');
  const busy = talk.busy && !talk.lost;   // without a connection there is nothing to stop, and nowhere to send
  send.classList.toggle('stop', busy);
  send.replaceChildren(icon(busy ? 'stop' : 'send'));
  send.setAttribute('aria-label', busy ? 'Stop' : 'Send');
  send.disabled = talk.lost || (!busy && !input.value.trim());
}

/** A coding agent works in a folder: ask which of the ones that were opened on the computer. */
async function askFolder(id) {
  const chosen = await dialog({
    title: `${agentName(id)} works in a folder`,
    body: h('div', { class: 'm-folders' },
      h('p', { class: 'modal-desc' }, state.projects.length ? 'It reads and changes the files there. Choose the one for this task.' : 'Open a project folder in Swarm IDE on the computer. Then you can choose it here.'),
      state.projects.map((p) => h('button', { class: 'btn', type: 'button', dataset: { id: p.id } }, icon('folder-open', 'sm'), h('span', {}, p.name)))),
    actions: [{ label: 'Cancel', value: null }],
    onMount: (modal, close) => { for (const b of $$('[data-id]', modal)) b.addEventListener('click', () => close(b.dataset.id)); },
  });
  if (chosen) await useFolder(chosen);
  return !!chosen;
}

/** The folder for the next conversation, or for the open one when it has none. */
async function useFolder(id) {
  if (talk.session) await talk.patch({ projectId: id });
  storage.set('phone.folder', id);
  paintChoices();
  talk.repaint();
}

let preparing = false;
async function send(text = input.value.trim()) {
  if (!text || talk.busy || preparing) return;
  preparing = true;
  const choice = composer();
  try {
    if (await pastedKey(text)) {
      await dialog({
        title: 'This looks like an API key', actions: [{ label: 'Edit message', value: true, primary: true }],
        body: 'Your message contains an API key, so it was not sent. Add the key in Swarm IDE on the computer instead, under Settings → API keys. There no model gets to read it.',
      });
      return;
    }
    if (isAgent(choice.agent) && !(talk.session ? talk.session.cwd : $('#m-folder').value) && !(await askFolder(choice.agent))) return;
    fill('');
    const turn = talk.send(text, choice, async () => {
      return (await api('/api/agents/sessions', { method: 'POST', body: { ...choice, projectId: $('#m-folder').value || null, title: titleOf(text) } })).session;
    });
    preparing = false;
    await turn;
  } catch (e) {
    fill([text, input.value].filter(Boolean).join('\n\n'));   // with what was typed meanwhile
    toast(e.message, 'crit');
    refresh();   // the line at the top says whether the computer is there
  } finally { preparing = false; }
}

async function openConversation(id = null) {
  try { await talk.open(id); } catch (e) {
    toast(e.message, 'crit');
    if (!talk.session) await talk.open(null);
  }
}

// ── Tasks: every conversation, from this phone or the computer ───────────────
let timer;
/** Ask what is going on: often while something is at work, seldom otherwise, never while nobody looks. */
async function refresh() {
  clearTimeout(timer);
  let all = null;
  const before = connected;
  try {
    all = (await api('/api/agents/sessions', within(8000))).sessions;
    connected = true;
  } catch (e) { connected = !!e.status; }
  if ($('.auth-screen')) return;   // signing in starts the page again
  if (connected && before === false) loadChoices();
  if (all) tasks = all;
  paintHead();
  paintTasks();
  const last = backTo;
  if (all) backTo = null;
  // Open the last conversation again, or show what someone went on with on the computer.
  const s = talk.busy ? null : all && all.find((x) => x.id === (talk.session ? talk.session.id : last));
  if (s && (!talk.session || s.status === 'running' || s.turns > talk.session.turns)) openConversation(s.id);
  clearTimeout(timer);
  if (!document.hidden) timer = setTimeout(refresh, !connected || tasks.some((s) => s.status === 'running') ? 4000 : 15000);
}

let painted = '';
function paintTasks() {
  const working = tasks.filter((s) => s.status === 'running').length;
  $('#m-count').hidden = !working;
  $('#m-count').textContent = working;
  const rows = tasks.map((s) => ({
    id: s.id, title: s.title, how: s.status === 'running' ? 'running' : s.outcome || 'done',
    facts: [agentName(s.agent), (state.projects.find((p) => p.id === s.projectId) || {}).name, fmtAgo(s.updatedAt)].filter(Boolean).join(' · '),
  }));
  const now = JSON.stringify(rows);
  if (now === painted) return;   // a row that is being tapped stays where it is
  painted = now;
  $(VIEWS.tasks).replaceChildren(...(rows.length ? rows.map((r) => h('button', { class: 'm-task', onclick: async () => { await openConversation(r.id); go('chat'); } },
    h('b', {}, r.title),
    h('span', { class: 'm-task-sub' },
      h('span', { class: `m-task-status ${r.how}` }, icon(OUTCOMES[r.how][0], `sm ${r.how === 'running' ? 'spin' : ''}`), OUTCOMES[r.how][1]),
      h('span', { class: 'm-task-facts' }, r.facts))))
    : [h('p', { class: 'm-empty' }, 'No tasks yet. What you ask on this phone and on the computer is listed here.')]));
}

// ── Settings ─────────────────────────────────────────────────────────────────
async function paintSettings() {
  const row = (name, value, id) => h('div', { class: 'm-row' }, h('span', {}, name), h('span', { class: 'm-val', id }, value));
  const card = (title, ...rows) => h('section', { class: 'm-card' }, h('h2', {}, title), rows);
  const get = (path) => api(path, within(8000)).catch(() => ({}));
  const [ping, { user }, { stats }] = await Promise.all([get('/api/ping'), get('/api/auth/status'), get('/api/tokens/stats')]);
  const answerers = [
    ...state.models.filter((p) => !p.agent).map((p) => row(p.name, p.usable ? 'Ready' : 'Cooling down')),
    ...agents.filter(canWork).map((a) => row(a.name, 'Coding agent')),
  ];
  $(VIEWS.settings).replaceChildren(
    card('Computer', row('Address', location.origin, 'm-server-url'), row('Swarm IDE', ping.version || 'No answer')),
    user ? card('Account', row('Signed in as', user.username), h('button', { class: 'btn', onclick: signOut }, icon('logout', 'sm'), 'Sign out')) : '',
    card('Who can answer', ...(answerers.length ? answerers : [row('Nobody yet', '')])),
    stats ? card('Last 90 days', row('Tokens', fmtNum(stats.totalTokens)), row('Answers', fmtInt(stats.totalRequests)), stats.costUsd ? row('Claude Code cost', fmtUsd(stats.costUsd)) : null) : '',
    h('p', { class: 'hint' }, 'API keys, coding agents and project folders are added in Swarm IDE on the computer.'));
}

// ── Sign-in ──────────────────────────────────────────────────────────────────
async function signOut() {
  try { await api('/api/auth/logout', { method: 'POST', body: {} }); location.reload(); } catch (e) { toast(e.message, 'crit'); }
}

function signIn({ error: message }) {
  if ($('.auth-screen')) return;
  const field = (name, label, attrs) => h('input', { class: 'field', name, placeholder: label, 'aria-label': label, required: true, ...attrs });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const form = h('form', { class: 'auth-card' },
    h('h2', {}, 'Sign in to Swarm'),
    h('p', { class: 'auth-sub' }, message || 'Use the account you made in Swarm IDE on the computer.'),
    field('u', 'Username', { autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false' }),
    field('p', 'Password', { type: 'password', autocomplete: 'current-password' }),
    error, h('button', { class: 'btn primary' }, 'Sign in'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    try {
      await api('/api/auth/login', { method: 'POST', body: { username: form.u.value.trim(), password: form.p.value, remember: true } });
      location.reload();
    } catch (err) { error.textContent = err.message; }
  });
  $('.phone').inert = true;   // the page behind it: not reachable, for a screen reader either
  document.body.append(h('div', { class: 'auth-screen' }, form));
}

// ── Inside the Swarm Dispatch app ────────────────────────────────────────────
// The app shows this computer's page and nothing else, so a link out of it has nowhere to open.
if (/; wv\)/.test(navigator.userAgent)) {
  const copyLink = (url) => copyText(String(url)).then(() => toast('Link copied. Paste it into your browser.', 'good'), () => toast(String(url), 'info', 12000));
  window.open = (url) => { copyLink(url); return null; };
  document.addEventListener('click', (e) => {
    const link = e.target.closest('a[target=_blank]');
    if (link) { e.preventDefault(); copyLink(link.href); }
  });
}

// ── Start ────────────────────────────────────────────────────────────────────
const paint = () => { paintHead(); paintChoices(); paintSend(); };

talk = new Conversation($('#m-messages'), {
  turns: {
    who: (id) => ({ name: agentName(id), icon: (MODEL_CHOICES[id] || { icon: 'bot' }).icon }),
    account: (dir) => String(dir || 'Claude Code').split(/[\\/]/).pop(),
    on: {
      retry: (prompt) => send(prompt),
      continueOn: async (dir) => { await talk.patch({ claudeAccountDir: dir }); send('Continue where you left off.'); },
    },
  },
  empty: welcome,
  shown() {
    const s = talk.session;
    if (s || !backTo) storage.set('phone.conversation', s ? s.id : null);
    own = s && { agent: s.agent, model: s.model, permission: s.permission };
    if (s) agent = s.agent;
    paint();
  },
  changed: paint,
  event(ev) { if (ev.type === 'user_prompt') refresh(); },
  over: refresh,
});

on('auth-required', signIn);
$('#m-nav').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) go(b.dataset.tab); });
$('#m-new').addEventListener('click', () => { backTo = null; go('chat'); openConversation(null); });
$('#m-send').addEventListener('click', () => (talk.busy ? Promise.resolve(talk.stop()).catch((e) => toast(e.message, 'crit')) : send()));
input.addEventListener('input', paintSend);
autosize(input, 140);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
});

$('#m-agent').addEventListener('change', (e) => { agent = e.target.value; storage.set('phone.agent', agent); paintChoices(); talk.repaint(); });
$('#m-folder').addEventListener('change', (e) => useFolder(e.target.value).catch((err) => { toast(err.message, 'crit'); paintChoices(); }));
$('#m-model').addEventListener('change', (e) => {
  if (own && own.agent === who()) own.model = e.target.value;
  storage.set(isAgent(who()) ? `phone.model.${who()}` : 'phone.model', e.target.value);
});
$('#m-permission').addEventListener('change', async (e) => {
  if (e.target.value === 'full' && !(await confirmFullAccess())) { paintChoices(); return; }
  if (own && own.agent === who()) own.permission = e.target.value;
  storage.set('phone.permission', e.target.value);
});

window.addEventListener('popstate', (e) => show(e.state ? e.state.tab : 'chat'));
window.addEventListener('resize', () => talk.pin.follow());   // the keyboard opened or closed
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); loadChoices(); } });

paintChoices();
talk.open(null);
show(history.state ? history.state.tab : 'chat');
refresh();
loadChoices();

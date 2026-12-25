// ─── The conversation page ───────────────────────────────────────────────────
// Around the conversation on screen (js/conversation.js): the message box, the header and what an
// empty conversation offers. Whoever answers, Auto, Multi-agent or a coding agent (js/agents.js),
// it is one conversation, and it can change hands at any message.

import { api, state, emit, on, activeProject } from './api.js';
import { $, h, icon, toast, dialog, fmtNum, fmtUsd, autosize, storage } from './ui.js';
import { setRouteStatus, setSpeedStatus, setPage } from './layout.js';
import { openKeyBox } from './keys.js';
import { loadChats, showPreview, openFolder } from './workspace.js';
import { isAgent, agentName, agentIcon, composer, composerFor } from './agents.js';
import { claudeAccounts, acctLabel, addAccount, noteRateLimit, onClaudeAccounts, loadAccounts } from './claude.js';
import { Conversation, titleOf, pastedKey } from './conversation.js';
import { examples } from './choices.js';

let talk;             // the conversation on screen
let windows = {};     // provider::model → how much it can read at once

export const conversation = () => talk.session;

// ── Models ───────────────────────────────────────────────────────────────────
export async function loadModels() {
  let d;
  try { d = await api('/api/models'); } catch (e) { return; }
  state.models = d.providers;
  emit('models-loaded');
  try { windows = (await api('/api/usage/context-windows')).windows || {}; } catch (e) { windows = {}; }
}

// ── An empty conversation ────────────────────────────────────────────────────
const WHAT = {
  auto: 'Auto picks the model that fits each request: a fast one for quick questions, the strongest one you have for hard problems. If one is down, it moves to the next.',
  moa: 'Several models share the work: one plans it, others do the parts, one checks them. You get one answer. For bigger tasks.',
};

function welcome() {
  const hasKeys = state.models.some((p) => p.id !== 'claude' && p.id !== 'ollama');
  const proj = activeProject();
  const agent = isAgent(state.agent);
  const cards = [];
  if (!hasKeys && !agent) cards.push(card('key', 'Add an API key', 'Start here: a Groq key is free. It is stored on this computer, encrypted if you sign in.', () => openKeyBox('groq')));
  if (!proj) cards.push(card('folder-open', 'Open a project folder', 'Answers use your code, and coding agents can work in it.', () => openFolder()));
  if (!agent) cards.push(card('bot', 'Hand it to a coding agent', 'Claude Code, OpenCode, Gemini CLI and others, in one conversation.', () => $('#agent-picker').click()));
  if (cards.length < 3) cards.push(card('terminal', 'Open a terminal', 'A real shell in your project folder.', () => emit('toggle-terminal', true)));
  return h('div', { class: 'column welcome', style: { marginTop: '6vh' } },
    h('h1', {}, proj ? `What should we build in ${proj.name}?` : 'What should we build?'),
    h('p', {}, WHAT[state.agent] || `${agentName(state.agent)} reads the code, edits files and runs commands in your folder, and shows every step here. Another agent or model can take over at any message: it is told what was said before.`),
    h('div', { class: 'welcome-actions' }, cards),
    examples(!!proj, (text) => { fill(text); $('#chat-input').focus(); }));
}

function card(ic, title, text, onclick) {
  return h('button', { class: 'action-card', onclick }, icon(ic), h('div', {}, h('b', {}, title), h('span', {}, text)));
}

// ── Header and meters ────────────────────────────────────────────────────────
function paintHead() {
  const s = talk.session;
  const proj = activeProject();
  const t = (s && s.totals) || {};
  const cs = s && s.claudeSession;
  $('#convo-head').replaceChildren(...[
    h('span', { class: 'title', title: s ? s.title : '' }, s ? s.title : 'New conversation'),
    proj ? h('span', { class: 'muted', title: proj.folderPath }, proj.name) : null,
    ...(s && (cs || s.agent === 'claude' || state.agent === 'claude') ? claudeControls(s) : []),
    h('span', { class: 'grow' }),
    t.inputTokens || t.outputTokens ? h('span', { class: 'cc-stats', title: 'This conversation so far, in tokens' },
      h('span', {}, h('b', {}, fmtNum(t.inputTokens)), ' in · ', h('b', {}, fmtNum(t.outputTokens)), ' out'),
      t.costUsd ? h('span', {}, h('b', {}, fmtUsd(t.costUsd)), ' spent') : null) : null,
    cs && cs.claudeSessionId ? h('button', { class: 'icon-btn', title: 'Continue the Claude Code side interactively in a terminal', onclick: () => emit('terminal-open', { profile: 'claude', resume: cs.claudeSessionId, accountDir: cs.accountDir, fromAccountDir: cs.lastAccountDir, projectId: s.projectId, cwd: s.cwd, title: `claude · ${s.title.slice(0, 20)}` }) }, icon('terminal')) : null,
  ].filter(Boolean));
}

/** Which Claude account Claude Code turns use, and whether to move on when it reaches its limit. */
function claudeControls(s) {
  const accts = claudeAccounts();
  if (!accts.length) return [];
  const used = s.claudeSession || s.claude || {};
  const active = used.accountDir || (accts.find((a) => a.isDefault) || {}).dir;
  const change = (patch) => talk.patch(patch).catch((e) => { toast(e.message, 'crit'); paintHead(); });
  const sel = h('select', { class: 'field', title: 'Claude account for Claude Code turns. Switching keeps the conversation.', 'aria-label': 'Claude account' },
    accts.map((a) => h('option', { value: a.dir, selected: a.dir === active || undefined }, `Claude: ${a.label}${a.status && a.status.loggedIn === false ? ' (signed out)' : ''}`)),
    h('option', { value: '__add' }, 'Add a Claude account…'));
  sel.addEventListener('change', () => {
    if (sel.value === '__add') { sel.value = active; addAccount(); return; }
    change({ claudeAccountDir: sel.value });
  });
  if (accts.length < 2) return [sel];
  const auto = h('input', { type: 'checkbox', checked: !!used.autoSwitch || undefined });
  auto.addEventListener('change', () => change({ claudeAutoSwitch: auto.checked }));
  return [sel, h('label', { class: 'switch', title: 'When a Claude account reaches its usage limit, continue on the next signed-in one' }, auto, h('span', { class: 'track' }), 'Auto-switch')];
}

/** How full the model's context was at Auto's last answer. Agents manage their own. */
function paintMeter(end) {
  const used = end && !end.cached && end.usage ? end.usage.inputTokens : 0;
  const size = end ? windows[`${end.provider}::${end.model}`] || 32768 : 0;
  const frac = used ? Math.min(1, used / size) : 0;
  const meter = $('#ctx-meter');
  meter.className = `ctx-meter ${frac > 0.85 ? 'crit' : frac > 0.6 ? 'warn' : ''}`;
  meter.querySelector('i').style.width = `${Math.max(frac ? 2 : 0, frac * 100)}%`;
  $('#ctx-text').textContent = used ? `Context ${fmtNum(used)} / ${fmtNum(size)}` : 'Context —';
}

function paintSend() {
  const send = $('#chat-send');
  const busy = talk.busy && !talk.lost;   // without a connection there is nothing to stop, and nowhere to send
  send.classList.toggle('stop', busy);
  send.replaceChildren(icon(busy ? 'stop' : 'send'));
  send.title = busy ? 'Stop (Esc)' : 'Send (Enter)';
  send.disabled = talk.lost || (!busy && !$('#chat-input').value.trim());
}

// ── Sending ──────────────────────────────────────────────────────────────────
function fill(text) {
  $('#chat-input').value = text;
  $('#chat-input').dispatchEvent(new Event('input'));
}

/**
 * A key pasted into the message box never leaves this computer: nothing is sent or stored, and
 * the key goes to the box it belongs in. True when the message was stopped.
 */
async function stopPastedKey(text) {
  const d = await pastedKey(text);
  if (!d) return false;
  const what = d.name ? `${d.name} API key` : 'API key';
  const add = await dialog({
    title: 'This looks like an API key',
    body: `Your message contains what looks like ${/^[AO]/.test(what) ? 'an' : 'a'} ${what}, so it was not sent. Add it under Settings instead: there it stays on this computer, and no model gets to read it.`,
    actions: [{ label: 'Edit message', value: false }, { label: 'Add it under Settings', value: true, primary: true }],
  });
  if (!add) { $('#chat-input').focus(); return true; }
  fill(text.replaceAll(d.key, '').trim());
  if (d.provider) openKeyBox(d.provider, d.key); else emit('open-view', 'keys');
  return true;
}

/** A coding agent works in a folder. Without one: choose it now, and the conversation moves there. */
async function giveFolder(agent) {
  if (talk.session ? talk.session.cwd : state.projectId) return true;
  const projectId = state.projectId || await openFolder({ keep: true, hint: `${agentName(agent)} works in a folder: it reads and changes the files there. Choose the one for this task.` });
  if (!projectId) return false;
  if (talk.session) await talk.patch({ projectId });
  return true;
}

let preparing = false;
/**
 * Send the message box, or `text`, to whoever the picker shows. False when nothing was sent;
 * the text is then back in the box.
 */
export async function send(text = $('#chat-input').value.trim()) {
  if (!text || talk.busy || preparing) return false;
  preparing = true;
  const choice = composer();
  try {
    if (await stopPastedKey(text)) return false;
    if (isAgent(choice.agent) && !(await giveFolder(choice.agent))) return false;
    fill('');
    const turn = talk.send(text, choice, async () => {
      return (await api('/api/agents/sessions', { method: 'POST', body: { ...choice, projectId: state.projectId, title: titleOf(text) } })).session;
    });
    preparing = false;
    await turn;
    return true;
  } catch (e) {
    fill([text, $('#chat-input').value].filter(Boolean).join('\n\n'));   // with what was typed meanwhile
    toast(e.message, 'crit');
    return false;
  } finally { preparing = false; }
}

export const stop = () => Promise.resolve(talk.stop()).catch((e) => toast(e.message, 'crit'));

/** Open a conversation, or an empty page for a new one. What was running on screen goes on without it. */
export async function openConversation(id = null) {
  try { await talk.open(id); } catch (e) {
    toast(e.message, 'crit');
    if (!talk.session) await talk.open(null);
  }
}

const page = {
  turns: {
    who: (id) => ({ name: agentName(id), icon: agentIcon(id) }),
    account: acctLabel,
    on: {
      retry: (prompt) => send(prompt),
      addKey: () => openKeyBox('groq'),
      openKeys: () => emit('open-view', 'keys'),
      preview: (html) => showPreview({ title: 'HTML preview', html }),
      addAccount,
      continueOn: async (dir) => { await talk.patch({ claudeAccountDir: dir }); send('Continue where you left off.'); },
    },
  },
  empty: welcome,
  shown(events) {
    state.conversationId = talk.session ? talk.session.id : null;
    storage.set('conversation', state.conversationId);
    composerFor(talk.session);
    paintMeter(events.findLast((ev) => ev.type === 'turn_end' && ev.agent === 'auto'));
    paintHead();
    paintSend();
    if (!talk.session || !talk.session.running) setRouteStatus({});
    emit('conversation-shown', state.conversationId);
  },
  changed() {
    paintHead();
    paintSend();
    if (talk.lost) setRouteStatus({ text: 'Connection lost. Trying again…', state: 'err' });
  },
  event(ev) {
    if (ev.type === 'user_prompt') {
      setRouteStatus({ text: ev.agent === 'auto' ? 'Choosing a model…' : `${agentName(ev.agent)} is working…`, state: 'busy' });
      loadChats();
    } else if (ev.type === 'route') setRouteStatus({ provider: ev.provider, model: ev.model, state: 'busy' });
    else if (ev.type === 'rate_limit') noteRateLimit(ev.info);
    else if (ev.type === 'turn_end') { setSpeedStatus(ev); if (ev.agent === 'auto') paintMeter(ev); }
  },
  over({ agent, end, stopped, error }) {
    setRouteStatus(error ? { text: 'Request failed', state: 'err' } : stopped ? { text: 'Stopped' }
      : end && end.provider ? { provider: end.provider, model: end.model } : { text: `${agentName(agent)} is done` });
    if (isAgent(agent)) emit('files-changed');   // it may have written some: the explorer reads again
    if (agent === 'claude') loadAccounts();
    emit('usage-changed');
    loadChats();
  },
};

export function initChat() {
  talk = new Conversation($('#messages'), page);
  const input = $('#chat-input');
  const fit = autosize(input);
  input.addEventListener('input', () => { paintSend(); fit(); });
  input.addEventListener('keydown', (e) => {
    // Enter sends; Shift+Enter is a newline; never send mid-IME composition (CJK input).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    else if (e.key === 'Escape') stop();
  });
  $('#chat-send').addEventListener('click', () => (talk.busy ? stop() : send()));
  onClaudeAccounts(paintHead);
  on('conversation-open', (id) => openConversation(id));
  on('conversation-renamed', ({ id, title }) => { if (talk.session && talk.session.id === id) { talk.session.title = title; paintHead(); } });
  // Someone went on with this conversation elsewhere, on a phone: show it.
  on('conversations-loaded', (all) => {
    const now = talk.session && !talk.busy && all.find((s) => s.id === talk.session.id);
    if (now && (now.status === 'running' || now.turns > talk.session.turns)) openConversation(now.id);
  });
  on('new-conversation', () => { setPage('chat'); openConversation(null); input.focus(); });
  on('agent-adopt-claude', async (r) => {
    try {
      const d = await api('/api/agents/sessions', { method: 'POST', body: { projectId: state.projectId, resumeClaudeSessionId: r.sessionId, fromAccountDir: r.accountDir, title: r.title.slice(0, 80) } });
      setPage('chat');
      await openConversation(d.session.id);
      loadChats();
      toast('Picked up. Your next message continues that Claude Code conversation.', 'good');
    } catch (e) { toast(e.message, 'crit'); }
  });
  for (const ev of ['models-loaded', 'agent-changed', 'project-changed']) on(ev, () => talk.repaint());
  on('agent-changed', paintHead);
  for (const ev of ['keys-changed', 'auth-changed']) on(ev, loadModels);
}

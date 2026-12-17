// ─── Chat (Simple and Multi-agent) ───────────────────────────────────────────

import { api, stream, state, emit, on, convoHeaders, activeProject } from './api.js';
import { $, $$, h, icon, toast, dialog, renderMarkdown, decorateCode, fmtNum, fmtInt, fmtMs, fmtUsd, autosize, stickToBottom, storage } from './ui.js';
import { setRouteStatus, setSpeedStatus, setPage } from './layout.js';
import { openKeyBox } from './keys.js';
import { ensureChat, loadChats, showPreview, openFolder, newChat } from './workspace.js';
import { isAgent, sendToAgent, stopAgent, agentBusy, agentContext, closeAgentSession, newAgentConversation, activeSkills, selectAgent } from './agents.js';

let busy = false;
export const chatBusy = () => busy;
let controller = null;
let windows = {};
const STAGE_ICONS = {
  planning: 'list', knowledge: 'database', research: 'globe', coding: 'code', math: 'brain',
  critic: 'check', aggregating: 'layers', cache: 'zap', revision: 'repeat', timeout: 'clock', partial: 'info',
};

const box = () => $('#messages');
let pin;

// ── Models ───────────────────────────────────────────────────────────────────
export async function loadModels() {
  let d;
  try { d = await api('/api/models'); } catch (e) { return; }
  state.models = d.providers;
  if (!isAgent(state.agent)) fillModelSelect();
  try { windows = (await api('/api/usage/context-windows')).windows || {}; } catch (e) { windows = {}; }
}

/** The model list for Auto and Multi-agent: "best for the task", or a specific model. */
export function fillModelSelect() {
  const sel = $('#model-select');
  const keep = storage.get('model', 'auto');
  sel.title = 'Best model for the task: a quick model for easy questions, a stronger one for hard ones. Or choose one model to always use.';
  sel.replaceChildren(h('option', { value: 'auto' }, 'Best model for the task'));
  for (const p of state.models || []) {
    if (p.agent) continue;   // agents are in the picker, not here
    const group = h('optgroup', { label: `${p.name}${p.usable ? '' : ' (cooling down)'}` });
    for (const m of p.models) {
      group.append(h('option', { value: m.value, disabled: m.locked || undefined }, `${m.id}${m.locked ? ' (unavailable)' : ''}`));
    }
    if (p.models.length) sel.append(group);
  }
  sel.value = [...sel.options].some((o) => o.value === keep && !o.disabled) ? keep : 'auto';
}

// ── Rendering ────────────────────────────────────────────────────────────────
function welcome() {
  const hasKeys = state.models.some((p) => p.id !== 'claude' && p.id !== 'ollama');
  const proj = activeProject();
  const cards = [];
  if (!hasKeys) cards.push(card('key', 'Add an API key', 'Start here: a Groq key is free. It is stored on this computer, encrypted if you sign in.', () => openKeyBox('groq')));
  if (!proj) cards.push(card('folder-open', 'Open a project folder', 'Answers use your code, and coding agents can work in it.', openFolder));
  cards.push(card('bot', 'Hand it to a coding agent', 'Claude Code, OpenCode, Gemini CLI and others, in one conversation.', () => document.querySelector('#agent-picker').click()));
  if (cards.length < 3) cards.push(card('terminal', 'Open a terminal', 'A real shell in your project folder.', () => emit('toggle-terminal', true)));
  // Whole sentences that show what a good request looks like, and only ones that can work now.
  const prompts = proj ? [
    'What does this project do? Explain it in plain words.',
    'Explain how this project is structured and where to start reading.',
    'Find likely bugs in this project and show me how to fix the worst one.',
  ] : [
    'Explain what an API is, in plain words, with a small example.',
    'Write a Python script that renames the photos in a folder by the date they were taken.',
    'I get this error. What does it mean, and how do I fix it?\n\n(paste the error here)',
  ];
  return h('div', { class: 'column welcome', style: { marginTop: '6vh' } },
    h('h1', {}, proj ? `What should we build in ${proj.name}?` : 'What should we build?'),
    h('p', {}, 'Auto picks the model that fits each request: a fast one for quick questions, the strongest one you have for hard problems. If one is down, it moves to the next.'),
    h('div', { class: 'welcome-actions' }, cards),
    h('div', { class: 'prompt-list' },
      prompts.map((p) => h('button', { class: 'btn ghost prompt', onclick: () => { $('#chat-input').value = p; $('#chat-input').dispatchEvent(new Event('input')); $('#chat-input').focus(); } }, icon('chat', 'sm'), p.split('\n')[0]))));
}

function card(ic, title, text, onclick) {
  return h('button', { class: 'action-card', onclick }, icon(ic), h('div', {}, h('b', {}, title), h('span', {}, text)));
}

function userMsg(text) {
  return h('div', { class: 'msg user column' }, h('div', { class: 'bubble' }, text));
}

function assistantShell({ provider, model } = {}) {
  const head = h('div', { class: 'msg-head' }, icon('zap', 'sm'), h('span', { class: 'who' }, 'Swarm'), h('span', { class: 'route' }, provider ? `${provider} · ${model}` : ''));
  const body = h('div', { class: 'body' }, h('span', { class: 'typing' }, h('i'), h('i'), h('i')));
  const meta = h('div', { class: 'msg-meta' });
  const el = h('div', { class: 'msg assistant column' }, head, body, meta);
  return { el, head, body, meta };
}

function metaLine(meta, s, { provider, model, cached, partial }) {
  const parts = [];
  if (cached) parts.push(h('span', { class: 'badge accent' }, icon('zap', 'sm'), 'from cache'));
  if (partial) parts.push(h('span', { class: 'badge warn' }, icon('alert', 'sm'), 'partial — provider dropped mid-answer'));
  if (s && (s.promptTokens || s.completionTokens)) {
    const exact = s.exact ? 'exact count reported by the provider' : 'estimated (≈ chars ÷ 4)';
    parts.push(h('span', { title: exact }, `${s.exact ? '' : '≈'}${fmtInt(s.promptTokens)} in · ${fmtInt(s.completionTokens)} out`));
    if (s.reasoningTokens) parts.push(h('span', { title: 'Reasoning tokens (included in output)' }, `${fmtInt(s.reasoningTokens)} thinking`));
  } else if (s && s.totalTokens) parts.push(h('span', {}, `${fmtNum(s.totalTokens)} tokens`));
  if (s && s.ttftMs) parts.push(h('span', { title: 'Time to first token' }, `${fmtMs(s.ttftMs)} first token`));
  if (s && s.tps) parts.push(h('span', { title: 'Generation speed' }, `${fmtInt(s.tps)} tok/s`));
  if (s && s.costUsd) parts.push(h('span', { title: 'Exact cost reported by Claude Code' }, fmtUsd(s.costUsd)));
  if (s && s.savedTokens) parts.push(h('span', { title: 'Tokens removed by lossless prompt compression' }, `${fmtNum(s.savedTokens)} saved`));
  if (s && s.failovers) parts.push(h('span', { class: 'badge warn', title: 'Providers or models that failed before this one answered' }, icon('repeat', 'sm'), `${s.failovers} failover${s.failovers === 1 ? '' : 's'}`));
  if (provider && !cached) parts.push(h('span', { class: 'muted' }, `${provider} · ${model}`));
  const sep = () => h('span', { class: 'sep' }, '·');
  meta.replaceChildren(...parts.flatMap((p, i) => (i ? [sep(), p] : [p])));
}

function renderAnswer(body, text, thinking) {
  const frag = renderMarkdown(text);
  body.replaceChildren(...(thinking ? [thinking] : []), frag);
}

function finishAnswer(body, text, thinking) {
  renderAnswer(body, text, thinking);
  decorateCode(body);
  const m = /```html\s*\n([\s\S]*?)```/.exec(text);
  if (m && m[1].includes('<') && m[1].length > 60) {
    body.append(h('div', { class: 'msg-meta' }, h('button', { class: 'btn sm', onclick: () => showPreview({ title: 'HTML preview', html: m[1].trim() }) }, icon('eye', 'sm'), 'Open live preview')));
  }
}

function notice(text, kind = 'info', action) {
  const el = h('div', { class: `notice ${kind} column` }, icon(kind === 'crit' ? 'alert' : kind === 'warn' ? 'repeat' : 'info'), h('div', { class: 'grow' }, text), action || null);
  box().append(el);
  pin.follow();
  return el;
}

function updateContextMeter(provider, model, promptTokens) {
  const ctx = windows[`${provider}::${model}`] || (provider === 'claude' ? 200000 : 32768);
  const frac = promptTokens ? Math.min(1, promptTokens / ctx) : 0;
  const meter = $('#ctx-meter');
  meter.className = `ctx-meter ${frac > 0.85 ? 'crit' : frac > 0.6 ? 'warn' : ''}`;
  meter.querySelector('i').style.width = `${Math.max(frac ? 2 : 0, frac * 100)}%`;
  $('#ctx-text').textContent = promptTokens ? `Context ${fmtNum(promptTokens)} / ${fmtNum(ctx)}` : 'Context —';
}

// ── History ──────────────────────────────────────────────────────────────────
function paintChatHead() {
  const c = (state.chats || []).find((x) => x.id === state.chatId);
  const proj = activeProject();
  $('#convo-head').replaceChildren(...[
    h('span', { class: 'title' }, c ? (c.title || 'Untitled') : (!state.projectId && box().querySelector('.msg') ? 'Conversation' : 'New conversation')),
    proj ? h('span', { class: 'muted' }, proj.name) : null].filter(Boolean));
}

export async function showHistory() {
  if (busy) return;
  paintChatHead();
  let history = [];
  try {
    if (state.projectId && state.chatId) history = (await api(`/api/projects/${state.projectId}/chats/${state.chatId}`)).chat.history || [];
    else if (!state.projectId && state.sessionId) history = (await api(`/api/session/${state.sessionId}`)).session.history || [];
  } catch (e) { history = []; }
  const msgs = history.filter((m) => m.role === 'user' || m.role === 'assistant');
  if (!msgs.length) { box().replaceChildren(welcome()); updateContextMeter(null, null, 0); return; }
  box().replaceChildren(...msgs.map((m) => {
    if (m.role === 'user') return userMsg(m.content);
    const a = assistantShell({ provider: m.provider, model: m.model });
    finishAnswer(a.body, m.content || '');
    metaLine(a.meta, m.tokens ? { totalTokens: m.tokens } : null, { provider: m.provider, model: m.model, cached: m.cached, partial: m.partial });
    return a.el;
  }));
  pin.force();
}

// ── Sending ──────────────────────────────────────────────────────────────────
function paintSend(b) {
  const send = $('#chat-send');
  send.classList.toggle('stop', b);
  send.replaceChildren(icon(b ? 'stop' : 'send'));
  send.title = b ? 'Stop (Esc)' : 'Send (Enter)';
  send.disabled = !b && !$('#chat-input').value.trim();
}

function setBusy(b) {
  busy = b;
  paintSend(b);
}

/** A failed request, with the button that helps: get a key, or look at the ones there are. */
function failed(ev) {
  const action = ev.code === 'NO_PROVIDER' ? ['Add API key', () => openKeyBox('groq')]
    : ev.code === 'KEYS_STOPPED' || ev.code === 'COOLING' ? ['Open API keys', () => emit('open-view', 'keys')] : null;
  notice(ev.error, 'crit', action && h('button', { class: 'btn sm', onclick: action[1] }, icon('key', 'sm'), action[0]));
}

/**
 * A key pasted into the message box never leaves this computer: nothing is sent or stored, and
 * the key goes to the box it belongs in. True when the message was stopped.
 */
async function stopPastedKey(text) {
  if (!/[\w-]{20}/.test(text)) return false;
  // If this check fails the send does too, and the server looks again.
  const d = await api('/api/keys/detect', { method: 'POST', body: { text } }).catch(() => ({}));
  if (!d.found) return false;
  const what = d.name ? `${d.name} API key` : 'API key';
  const add = await dialog({
    title: 'This looks like an API key',
    body: `Your message contains what looks like ${/^[AO]/.test(what) ? 'an' : 'a'} ${what}, so it was not sent. Add it under Settings instead: there it stays on this computer, and no model gets to read it.`,
    actions: [{ label: 'Edit message', value: false }, { label: 'Add it under Settings', value: true, primary: true }],
  });
  if (!add) { $('#chat-input').focus(); return true; }
  const input = $('#chat-input');
  input.value = text.replaceAll(d.key, '').trim();
  input.dispatchEvent(new Event('input'));
  if (d.provider) openKeyBox(d.provider, d.key); else emit('open-view', 'keys');
  return true;
}

/** One composer for everything: the picker decides who gets the message. */
async function send() {
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text || busy || agentBusy()) return;
  if (await stopPastedKey(text)) return;
  if (busy || agentBusy()) return;   // a second Enter while that was looked at

  if (isAgent(state.agent)) {
    // Reading a chat and picking an agent: the agent conversation starts with that chat.
    const seed = state.agentSessionId ? '' : await chatContext();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    const sent = await sendToAgent(text, { seed });
    if (!sent) { input.value = text; input.dispatchEvent(new Event('input')); }
    return;
  }

  setBusy(true);
  // Reading an agent conversation and picking Auto or Multi-agent: a new chat that
  // starts with what the agents did, so nothing is lost.
  let prefix = '';
  if (state.agentSessionId) {
    const ctx = await agentContext();
    closeAgentSession();
    state.chatId = null;
    box().replaceChildren();
    paintChatHead();
    if (ctx) prefix = `[Context: the conversation so far with coding agents]\n${ctx}\n\n[Question]\n`;
  }
  input.value = '';
  input.dispatchEvent(new Event('input'));
  paintSend(true);
  if (box().querySelector('.welcome')) box().replaceChildren();
  box().append(userMsg(text));
  pin.force();
  controller = new AbortController();
  try {
    await ensureChat(text);
    if (state.agent === 'moa') await runMoa(prefix + text);
    else await runSimple(prefix + text);
  } catch (e) {
    if (e.name !== 'AbortError') notice(e.message, 'crit');
  } finally {
    setBusy(false);
    controller = null;
    if (state.projectId) loadChats().then(paintChatHead);
    else paintChatHead();
    emit('usage-changed');
  }
}

/** The chat on screen as plain text, for carrying into an agent conversation. */
async function chatContext() {
  const msgs = [...box().querySelectorAll('.msg')];
  if (!msgs.length) return '';
  return msgs.map((m) => `${m.classList.contains('user') ? 'User' : 'Assistant'}: ${(m.querySelector('.bubble, .body') || m).innerText.trim()}`).join('\n\n').slice(-8000);
}

async function runSimple(text) {
  const a = assistantShell();
  box().append(a.el);
  pin.follow();
  let full = '';
  let thinking = null;
  let thinkText = '';
  let route = {};
  let frame = 0;
  const paint = () => { frame = 0; renderAnswer(a.body, full, thinking); pin.follow(); };
  setRouteStatus({ text: 'Routing…', state: 'busy' });
  try {
    await stream('/api/chat/stream', { message: text, mode: 'simple', model: $('#model-select').value, skills: activeSkills() }, (ev) => {
      if (ev.type === 'meta') {
        route = { provider: ev.provider, model: ev.model, cached: ev.cached };
        a.head.querySelector('.route').textContent = ev.cached ? 'cache' : `${ev.provider} · ${ev.model}`;
        setRouteStatus({ provider: ev.provider, model: ev.model, state: 'busy' });
      } else if (ev.type === 'reasoning_start') {
        thinking = h('details', { class: 'thinking', open: true }, h('summary', {}, icon('brain', 'sm'), h('span', {}, 'Thinking…')), h('div', { class: 'content' }));
        if (!full) a.body.replaceChildren(thinking);
      } else if (ev.type === 'reasoning_token') {
        thinkText += ev.content;
        if (thinking) thinking.querySelector('.content').textContent = thinkText;
        pin.follow();
      } else if (ev.type === 'reasoning_end') {
        if (thinking) { thinking.open = false; thinking.querySelector('summary span').textContent = `Thought for ${fmtInt(ev.totalReasoningTokens || Math.ceil(thinkText.length / 4))} tokens`; }
      } else if (ev.type === 'chunk') {
        full += ev.content;
        if (!frame) frame = requestAnimationFrame(paint);
      } else if (ev.type === 'info') {
        a.el.before(h('div', { class: 'notice warn column' }, icon('repeat'), h('div', { class: 'grow' }, ev.message)));
      } else if (ev.type === 'done') {
        if (frame) cancelAnimationFrame(frame);
        finishAnswer(a.body, full, thinking);
        metaLine(a.meta, ev.stats, { provider: ev.provider || route.provider, model: ev.model || route.model, cached: ev.cached, partial: ev.partial });
        setRouteStatus({ provider: ev.provider || route.provider, model: ev.model || route.model });
        setSpeedStatus(ev.stats);
        if (ev.stats && ev.stats.promptTokens) updateContextMeter(ev.provider || route.provider, ev.model || route.model, ev.stats.promptTokens);
      } else if (ev.type === 'error' || ev.error) {
        a.el.remove();
        failed(ev);
        setRouteStatus({ text: 'Request failed', state: 'err' });
      }
    }, { signal: controller.signal, headers: convoHeaders() });
  } catch (e) {
    if (e.name === 'AbortError') {
      finishAnswer(a.body, full || '_Stopped._', thinking);
      a.meta.replaceChildren(h('span', { class: 'badge' }, icon('stop', 'sm'), 'stopped — the provider request was cancelled too'));
      setRouteStatus({ text: 'Stopped' });
      return;
    }
    throw e;
  }
}

async function runMoa(text) {
  const stages = h('div', { class: 'stage-list column' });
  const status = h('div', { class: 'stage-row' }, h('span', { class: 'typing' }, h('i'), h('i'), h('i')), h('span', { class: 'muted' }, 'Starting the multi-agent pipeline…'));
  box().append(stages, status);
  let answer = null;
  let full = '';
  let frame = 0;
  const started = Date.now();
  setRouteStatus({ text: 'Multi-agent pipeline…', state: 'busy' });
  const addStage = (stage, message, model) => {
    stages.append(h('div', { class: 'stage-row' }, icon(STAGE_ICONS[stage] || 'info', 'sm'), h('b', {}, stage), h('span', {}, message || ''), model ? h('span', { class: 'm' }, model) : null));
    pin.follow();
  };
  try {
    await stream('/api/moa/stream', { message: text, model: $('#model-select').value, speed: $('#fast-mode').checked ? 'fast' : 'quality' }, (ev) => {
      if (ev.type === 'moa_status') addStage(ev.stage, ev.message, ev.model);
      else if (ev.type === 'moa_plan') addStage('planning', `${(ev.tasks || []).length} task${(ev.tasks || []).length === 1 ? '' : 's'} planned`);
      else if (ev.type === 'moa_notice') addStage(ev.stage || 'partial', ev.message);
      else if (ev.type === 'moa_heartbeat') status.querySelector('.muted').textContent = `Working… ${Math.round(ev.elapsedMs / 1000)}s`;
      else if (ev.type === 'moa_final_chunk') {
        if (!answer) { status.remove(); answer = assistantShell({ provider: 'multi-agent', model: 'pipeline' }); box().append(answer.el); }
        full += ev.content;
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; renderAnswer(answer.body, full); pin.follow(); });
      } else if (ev.type === 'moa_done') {
        status.remove();
        if (!answer) { answer = assistantShell({ provider: 'multi-agent', model: 'pipeline' }); box().append(answer.el); full = ev.finalResult || full; }
        if (frame) cancelAnimationFrame(frame);
        finishAnswer(answer.body, full || ev.finalResult || '');
        metaLine(answer.meta, { ...(ev.stats || {}), totalTokens: ev.stats && ev.stats.totalTokens }, { provider: 'multi-agent', model: `${ev.taskCount || 0} tasks · ${fmtMs(ev.elapsedMs || Date.now() - started)}`, cached: ev.cached });
        setRouteStatus({ provider: 'multi-agent', model: `${ev.taskCount || 0} tasks` });
      } else if (ev.type === 'moa_error') {
        status.remove();
        failed(ev);
      }
    }, { signal: controller.signal, headers: convoHeaders() });
  } catch (e) {
    status.remove();
    if (e.name === 'AbortError') { notice('Stopped.', 'info'); return; }
    throw e;
  }
}

export function initChat() {
  pin = stickToBottom(box());
  const input = $('#chat-input');
  const fit = autosize(input);
  input.addEventListener('input', () => { if (!busy && !agentBusy()) $('#chat-send').disabled = !input.value.trim(); fit(); });
  input.addEventListener('keydown', (e) => {
    // Enter sends; Shift+Enter is a newline; never send mid-IME composition (CJK input).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    else if (e.key === 'Escape') { if (busy) controller?.abort(); else if (agentBusy()) stopAgent(); }
  });
  $('#chat-send').addEventListener('click', () => {
    if (busy) controller?.abort();
    else if (agentBusy()) stopAgent();
    else send();
  });
  $('#fast-mode').checked = storage.get('fastMoa', false);
  $('#fast-mode').addEventListener('change', (e) => storage.set('fastMoa', e.target.checked));
  $('#model-select').addEventListener('change', (e) => { if (!isAgent(state.agent)) storage.set('model', e.target.value); });
  on('paint-model-select', fillModelSelect);
  on('composer-busy', (b) => paintSend(b));
  on('composer-send', () => send());
  on('chat-selected', () => { closeAgentSession(); showHistory(); });
  on('new-conversation', () => {
    if (busy || agentBusy()) return toast('Wait for the current answer to finish, or stop it first.', 'warn');
    setPage('chat');
    if (isAgent(state.agent)) newAgentConversation();
    else { closeAgentSession(); newChat().catch((e) => toast(e.message, 'crit')); }
    $('#chat-input').focus();
  });
  on('keys-changed', () => loadModels());
  on('auth-changed', () => loadModels().then(showHistory));
}

export { selectAgent };

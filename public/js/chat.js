// ─── Chat (Simple and Multi-agent) ───────────────────────────────────────────

import { api, stream, state, emit, on, convoHeaders, activeProject } from './api.js';
import { $, $$, h, icon, toast, renderMarkdown, decorateCode, fmtNum, fmtInt, fmtMs, fmtUsd, autosize, stickToBottom, storage } from './ui.js';
import { setRouteStatus, setSpeedStatus } from './layout.js';
import { ensureChat, loadChats, showPreview, openFolder } from './workspace.js';

let mode = storage.get('chatMode', 'simple');
let busy = false;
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
  const sel = $('#model-select');
  let d;
  try { d = await api('/api/models'); } catch (e) { return; }
  state.models = d.providers;
  const keep = storage.get('model', 'auto');
  sel.replaceChildren(h('option', { value: 'auto' }, 'Auto — best available'));
  for (const p of d.providers) {
    const group = h('optgroup', { label: `${p.name}${p.agent ? ' (via Claude Code)' : ''}${p.usable ? '' : ' — cooling down'}` });
    for (const m of p.models) {
      group.append(h('option', { value: m.value, disabled: m.locked || undefined },
        `${m.id}${m.locked ? ' — unavailable' : ''}`));
    }
    if (p.models.length) sel.append(group);
  }
  sel.value = [...sel.options].some((o) => o.value === keep && !o.disabled) ? keep : 'auto';
  try { windows = (await api('/api/usage/context-windows')).windows || {}; } catch (e) { windows = {}; }
}

// ── Rendering ────────────────────────────────────────────────────────────────
function welcome() {
  const hasKeys = state.models.some((p) => p.id !== 'claude' && p.id !== 'ollama');
  const proj = activeProject();
  const cards = [];
  if (!hasKeys) cards.push(card('key', 'Add an API key', 'Groq, Gemini, NVIDIA NIM and more — saved to your account.', () => emit('open-view', 'keys')));
  if (!proj) cards.push(card('folder-open', 'Open a project folder', 'Answers use your codebase; chats are kept per project.', openFolder));
  cards.push(card('bot', 'Work with Claude Code', 'Let Claude Code read, edit and run things in your project.', () => emit('open-view', 'claude')));
  cards.push(card('terminal', 'Open a terminal', 'A real shell in your project folder.', () => emit('toggle-terminal', true)));
  const prompts = [
    'Explain how this project is structured and where to start reading.',
    'Write a production-ready Express SSE endpoint with rate limiting.',
    'Find likely bugs in the most recently changed file.',
  ];
  return h('div', { class: 'column welcome', style: { marginTop: '6vh' } },
    h('h1', {}, proj ? `What should we build in ${proj.name}?` : 'What should we build?'),
    h('p', {}, 'Auto routes each request to the fastest healthy model you have keys for and fails over when one is down.'),
    h('div', { class: 'welcome-actions' }, cards),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '18px' } },
      prompts.map((p) => h('button', { class: 'btn ghost', style: { justifyContent: 'flex-start', height: 'auto', padding: '7px 10px', whiteSpace: 'normal', textAlign: 'left' }, onclick: () => { $('#chat-input').value = p; $('#chat-input').dispatchEvent(new Event('input')); $('#chat-input').focus(); } }, icon('chat', 'sm'), p))));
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
export async function showHistory() {
  if (busy) return;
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
function setBusy(b) {
  busy = b;
  const send = $('#chat-send');
  send.classList.toggle('stop', b);
  send.replaceChildren(icon(b ? 'stop' : 'send'));
  send.title = b ? 'Stop (Esc)' : 'Send (Enter)';
  send.disabled = !b && !$('#chat-input').value.trim();
}

async function send() {
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = '';
  input.dispatchEvent(new Event('input'));
  if (box().querySelector('.welcome')) box().replaceChildren();
  box().append(userMsg(text));
  pin.force();
  setBusy(true);
  controller = new AbortController();
  try {
    await ensureChat(text);
    if (mode === 'moa') await runMoa(text);
    else await runSimple(text);
  } catch (e) {
    if (e.name !== 'AbortError') notice(e.message, 'crit');
  } finally {
    setBusy(false);
    controller = null;
    if (state.projectId) loadChats();
    emit('usage-changed');
  }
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
    await stream('/api/chat/stream', { message: text, mode: 'simple', model: $('#model-select').value }, (ev) => {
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
        const missing = ev.code === 'NO_PROVIDER';
        notice(ev.error, 'crit', missing ? h('button', { class: 'btn sm', onclick: () => emit('open-view', 'keys') }, icon('key', 'sm'), 'Add API key') : null);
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
        notice(`Pipeline error: ${ev.error}`, 'crit');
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
  input.addEventListener('input', () => { if (!busy) $('#chat-send').disabled = !input.value.trim(); fit(); });
  input.addEventListener('keydown', (e) => {
    // Enter sends; Shift+Enter is a newline; never send mid-IME composition (CJK input).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    else if (e.key === 'Escape' && busy) { controller?.abort(); }
  });
  $('#chat-send').addEventListener('click', () => (busy ? controller?.abort() : send()));
  for (const b of $$('#mode-seg button')) {
    b.classList.toggle('on', b.dataset.mode === mode);
    b.addEventListener('click', () => {
      mode = b.dataset.mode;
      storage.set('chatMode', mode);
      for (const x of $$('#mode-seg button')) x.classList.toggle('on', x === b);
      $('#fast-wrap').hidden = mode !== 'moa';
    });
  }
  $('#fast-wrap').hidden = mode !== 'moa';
  $('#fast-mode').checked = storage.get('fastMoa', false);
  $('#fast-mode').addEventListener('change', (e) => storage.set('fastMoa', e.target.checked));
  $('#model-select').addEventListener('change', (e) => storage.set('model', e.target.value));
  on('chat-selected', () => showHistory());
  on('keys-changed', () => loadModels());
  on('auth-changed', () => loadModels().then(showHistory));
}

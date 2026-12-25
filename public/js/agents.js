// ─── Who answers ─────────────────────────────────────────────────────────────
// The composer's picker chooses who handles the next message:
//   Auto          the model that fits the request (server-side task routing)
//   Multi-agent   planner → specialists → critic → aggregator
//   an agent      Claude Code, OpenCode, Gemini CLI, Codex or one you added, working in
//                 the project folder
// It can change at any message: they all answer in the same conversation (js/chat.js), and the
// server gives each one what was said before (server/agents/sessions.js). An agent that cannot
// work yet is set up from the picker.

import { api, state, emit, on, activeProject } from './api.js';
import { $, h, toast, menu, dialog, storage } from './ui.js';
import { MODEL_CHOICES, isAgent, modelOptions, agentModelOptions, permissionOptions, fillSelect, confirmFullAccess } from './choices.js';
import { setPage } from './layout.js';
import { openKeyBox } from './keys.js';
import { claudeAccounts, loginAccount, addAccount, loadClaude } from './claude.js';

export { isAgent };

let catalog = [];
let loads = 0;
let own = null;            // what the conversation on screen uses: { agent, model, permission, skills }
let closePicker = null;    // set while the picker is open

export const agentInfo = (id) => catalog.find((a) => a.id === id) || null;
export const agentName = (id) => (MODEL_CHOICES[id] || agentInfo(id) || {}).name || id;
export const agentIcon = (id) => (MODEL_CHOICES[id] || { icon: 'bot' }).icon;
export const agentCatalog = () => catalog;

// ── Catalog ──────────────────────────────────────────────────────────────────
/**
 * The agents, as soon as it is known which are installed. Their versions and models follow
 * ('agents-loaded'): each program has to be asked, which can take seconds.
 */
export async function loadAgents({ refresh = false } = {}) {
  const mine = ++loads;
  const usable = () => catalog.map((a) => `${a.id} ${a.installed} ${a.ready}`).join();
  const get = async (query) => {
    let agents;
    try { ({ agents } = await api(`/api/agents${query}`)); } catch { return; }
    if (mine !== loads) return;   // asked again meanwhile: an older answer must not replace a newer one
    const before = usable();
    catalog = agents || [];
    if (isAgent(state.agent) && !agentInfo(state.agent)) state.agent = 'auto';
    paintPicker();
    if (closePicker && usable() !== before) openPicker($('#agent-picker'));
    emit('agents-loaded');
  };
  await get(refresh ? '?quick=1&refresh=1' : '?quick=1');
  get('');
  return catalog;
}

// ── Picker and the controls that depend on it ────────────────────────────────
export function selectAgent(id) {
  if (isAgent(id)) {
    const a = agentInfo(id);
    if (!a) return;
    if (!a.installed || !a.ready) { setUpAgent(a); return; }
  }
  state.agent = id;
  storage.set('agent', id);
  paintPicker();
  emit('agent-changed', id);
  $('#chat-input').focus();
}

/** The composer follows the conversation that was opened: who answered last, with its model, rights and skills. */
export function composerFor(s) {
  own = s && { agent: s.agent, model: s.model, permission: s.permission, skills: s.skills || [] };
  if (s && (!isAgent(s.agent) || agentInfo(s.agent))) { state.agent = s.agent; storage.set('agent', s.agent); }
  paintPicker();
}

function paintPicker() {
  const id = state.agent || 'auto';
  const agent = isAgent(id);
  $('#agent-label').textContent = agentName(id);
  $('#agent-picker').title = agent ? `${agentName(id)} reads and edits files in your project folder.` : `${agentName(id)}: ${MODEL_CHOICES[id].hint}`;
  $('#agent-icon').innerHTML = `<use href="#i-${agentIcon(id)}"/>`;
  $('#perm-select').hidden = !agent;
  $('#fast-wrap').hidden = id !== 'moa';
  if (agent) paintAgentModels(id); else paintModels();
  $('#chat-input').placeholder = agent ? `Tell ${agentName(id)} what to do in this project…` : 'Ask anything, or describe what to build…';
  $('#composer-note').textContent = agent ? `${agentName(id)} works in ${activeProject() ? activeProject().name : 'a folder you choose'}` : '';
  paintSkillsButton();
}

/** What the conversation on screen already uses with this answerer, else what was chosen last. */
const inUse = (what, id, key, fallback) => (own && own.agent === id && own[what]) || storage.get(key, fallback);
const permission = () => inUse('permission', state.agent, 'agentPerm', 'edit');

/** The model list for Auto and Multi-agent: "best for the task", or a specific model. */
function paintModels() {
  const sel = $('#model-select');
  sel.title = 'Best model for the task: a quick model for easy questions, a stronger one for hard ones. Or choose one model to always use.';
  fillSelect(sel, modelOptions(state.models), inUse('model', state.agent, 'model', 'auto'), 'auto');
}

function paintAgentModels(id) {
  const sel = $('#model-select');
  sel.title = `The model ${agentName(id)} uses`;
  const keep = inUse('model', id, `agentModel.${id}`, '');
  fillSelect(sel, agentModelOptions(agentInfo(id) || {}, keep), keep, '');
  fillSelect($('#perm-select'), permissionOptions(), permission(), 'edit');
}

/** What the next message is sent with: all that the controls under the box show. */
export function composer() {
  const id = state.agent;
  const model = $('#model-select').value;
  return {
    agent: id, skills: activeSkills(),
    model: isAgent(id) ? model || (agentInfo(id) || {}).defaultModel || '' : model,
    permission: isAgent(id) ? $('#perm-select').value : undefined,
    fast: id === 'moa' && $('#fast-mode').checked,
  };
}

function openPicker(anchor) {
  const items = [
    { header: 'Models' },
    { label: 'Auto: the best model for each request', icon: 'zap', hint: MODEL_CHOICES.auto.hint, onclick: () => selectAgent('auto') },
    { label: 'Multi-agent: plan, specialists, review', icon: 'layers', hint: MODEL_CHOICES.moa.hint, onclick: () => selectAgent('moa') },
    'sep',
    { header: 'Coding agents (work in your project folder)' },
    ...catalog.map((a) => ({
      label: `${a.name}${!a.installed ? ' · install…' : !a.ready ? ' · set up…' : ''}`,
      icon: a.ready ? 'bot' : a.installed ? 'key' : 'download',
      hint: a.note || `${a.name} reads and edits files in your project folder.`,
      onclick: () => selectAgent(a.id),
    })),
    'sep',
    { label: 'Get more agents…', icon: 'puzzle', onclick: () => setPage('extensions', { section: 'agents' }) },
    { label: 'Manage agents…', icon: 'sliders', onclick: () => setPage('settings', { section: 'agents' }) },
  ];
  closePicker = menu(anchor, items, { onclose: () => { closePicker = null; } });
}

// ── Setting an agent up ──────────────────────────────────────────────────────
/**
 * What an agent that cannot work yet needs, from where you are: a key, a sign-in, or the
 * program itself. The install command is typed into a terminal and left for you to run.
 */
export async function setUpAgent(a) {
  if (a.installed && a.needsKey) return openKeyBox(a.needsKey);
  if (a.installed && a.id === 'claude') {
    const account = claudeAccounts().find((x) => x.isDefault) || claudeAccounts()[0];
    if (account) loginAccount(account.dir); else addAccount();
    return waitFor(a, 'ready');
  }
  const go = await dialog({
    title: `Install ${a.name}`,
    body: h('div', {},
      h('p', { class: 'modal-desc' }, `${a.name} is not on this computer yet.${a.install ? ' This command installs it:' : ` ${a.note || ''}`}`),
      a.install ? h('div', { class: 'copy-line' }, h('code', {}, a.install)) : null,
      a.install ? h('p', { class: 'hint' }, `Swarm types it into a terminal; press Enter there to run it.${/^npm /.test(a.install) ? ' It needs Node.js, from nodejs.org.' : ''} When ${a.name} is there, Swarm picks it for you.`) : null,
      a.site ? h('p', { class: 'hint' }, h('a', { href: a.site, target: '_blank', rel: 'noopener' }, `About ${a.name}`)) : null),
    actions: a.install ? [{ label: 'Cancel', value: false }, { label: 'Open in the terminal', value: true, primary: true }] : [{ label: 'Close', value: false }],
  });
  if (!go) return undefined;
  emit('terminal-open', { profile: 'shell', title: `install ${a.name}`, typed: a.install });
  return waitFor(a, 'installed');
}

/** Sign in to an agent that keeps its own login, such as Codex: its command, typed into a terminal. */
export const signInAgent = (a) => emit('terminal-open', { profile: 'shell', title: `sign in to ${a.name}`, typed: a.signIn });

let waitingFor = null;
/** Look every few seconds whether the agent has become usable, then pick it, unless something else was picked meanwhile. */
async function waitFor({ id, name }, what) {
  const me = waitingFor = {};
  const picked = state.agent;
  for (let tries = 0; tries < 150; tries++) {
    await new Promise((r) => { setTimeout(r, 4000); });
    if (waitingFor !== me) return;
    const now = ((await api('/api/agents?quick=1').catch(() => ({}))).agents || []).find((x) => x.id === id);
    if (!now || !now[what]) continue;
    if (id === 'claude') await loadClaude();
    await loadAgents();
    if (now.signIn) toast(h('div', {}, `${name} is installed. Sign in to it once. `, h('button', { class: 'btn sm', onclick: () => signInAgent(now) }, 'Sign in…')), 'good', 12000);
    else toast(`${name} is ${now.ready ? 'ready' : 'installed'}.`, 'good');
    if (state.agent === picked) selectAgent(id);
    return;
  }
}

// ── Skills ───────────────────────────────────────────────────────────────────
/** Skills for the next message: the conversation's own, else the ones chosen last. */
export const activeSkills = () => (own ? own.skills : storage.get('skills', []));

/** Use these from the next message on. They are sent, and kept in the conversation, with it. */
export function useSkills(ids) {
  if (own) own.skills = ids;
  storage.set('skills', ids);
  paintSkillsButton();
}

function paintSkillsButton() {
  const n = activeSkills().length;
  $('#skills-label').textContent = n ? `Skills · ${n}` : 'Skills';
  $('#skills-btn').classList.toggle('on', n > 0);
}

async function chooseSkills() {
  const q = state.projectId ? `?projectId=${encodeURIComponent(state.projectId)}` : '';
  const list = (await api(`/api/skills${q}`).catch(() => ({}))).skills || [];
  const chosen = new Set(activeSkills());
  if (!list.length) {
    const go = await dialog({ title: 'Skills', body: 'No skills yet. Skills are instructions an agent or model follows, such as your review checklist or house style. Create one, or add a folder of SKILL.md files.', actions: [{ label: 'Close', value: false }, { label: 'Open Skills', value: true, primary: true }] });
    if (go) setPage('settings', { section: 'skills' });
    return;
  }
  const boxes = list.map((s) => {
    const cb = h('input', { type: 'checkbox', checked: chosen.has(s.id) || undefined, value: s.id });
    return h('label', { class: 'check-row' }, cb, h('span', { class: 't' }, h('b', {}, s.name), h('span', { class: 'sub' }, `${s.description || ''}${s.description ? ' · ' : ''}${s.source}`)));
  });
  const ok = await dialog({
    title: 'Skills for this conversation', wide: true,
    body: h('div', { class: 'check-list' }, boxes),
    actions: [{ label: 'Manage skills', value: 'manage' }, { label: 'Cancel', value: null }, { label: 'Use these', value: 'save', primary: true }],
  });
  if (ok === 'manage') { setPage('settings', { section: 'skills' }); return; }
  if (ok !== 'save') return;
  useSkills(boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value));
}

export function initAgents() {
  state.agent = storage.get('agent', 'auto');
  $('#agent-picker').addEventListener('click', (e) => openPicker(e.currentTarget));
  $('#skills-btn').addEventListener('click', chooseSkills);
  $('#perm-select').addEventListener('change', async (e) => {
    if (e.target.value === 'full' && !(await confirmFullAccess())) {
      e.target.value = permission();
      return;
    }
    if (own && own.agent === state.agent) own.permission = e.target.value;
    storage.set('agentPerm', e.target.value);
  });
  $('#model-select').addEventListener('change', (e) => {
    if (own && own.agent === state.agent) own.model = e.target.value;
    storage.set(isAgent(state.agent) ? `agentModel.${state.agent}` : 'model', e.target.value);
  });
  $('#fast-mode').checked = storage.get('fastMoa', false);
  $('#fast-mode').addEventListener('change', (e) => storage.set('fastMoa', e.target.checked));
  on('models-loaded', paintPicker);
  on('project-changed', paintPicker);
  for (const ev of ['keys-changed', 'agents-changed', 'auth-changed']) on(ev, () => loadAgents());
}

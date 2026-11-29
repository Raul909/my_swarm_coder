// ─── Claude accounts ─────────────────────────────────────────────────────────
// Claude Code runs like any other agent in a conversation (js/agents.js). What is
// Claude-specific lives here: the Claude accounts you can switch between mid-conversation
// without losing context, their subscription windows, the title-bar chip, and Claude
// Code sessions started elsewhere (a terminal) that can be continued here.

import { api, state, emit, on, activeProject } from './api.js';
import { $, h, icon, toast, menu, confirmDialog, promptDialog, fmtPct, fmtAgo } from './ui.js';

let status = null;
let accounts = [];
const listeners = new Set();

export const claudeStatus = () => status;
export const claudeAccounts = () => accounts;
export const onClaudeAccounts = (fn) => listeners.add(fn);

export function acctLabel(dir) {
  const a = accounts.find((x) => x.dir === dir);
  if (!a) return dir ? dir.split('/').pop() : 'default';
  return a.status && a.status.email ? `${a.label} (${a.status.email})` : a.label;
}

export async function loadClaude() {
  try { status = await api('/api/claude/status'); } catch (e) { status = null; }
  state.claude = status || { installed: false };
  await loadAccounts();
}

export async function loadAccounts({ fresh = false } = {}) {
  if (!status || !status.installed) { accounts = []; }
  else {
    try { accounts = (await api(`/api/claude/accounts${fresh ? '?fresh=1' : ''}`)).accounts || []; } catch (e) { accounts = []; }
  }
  paintChip();
  for (const fn of listeners) { try { fn(accounts); } catch (e) { /* a broken listener must not break the rest */ } }
  return accounts;
}

function limitMeter(label, w) {
  if (!w || !Number.isFinite(w.utilization)) return null;
  const f = w.utilization;
  return h('div', { class: `meter ${f >= 0.9 ? 'crit' : f >= 0.7 ? 'warn' : ''}` },
    h('div', { class: 'row' }, h('span', {}, label), h('span', { class: 'num' }, fmtPct(f), w.resetsAt ? h('span', { class: 'muted' }, ` · resets ${new Date(w.resetsAt * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`) : null)),
    h('div', { class: 'track' }, h('i', { style: { width: `${Math.min(100, f * 100)}%` } })));
}

function accountCard(a, rerender) {
  const st = a.status || {};
  const windows = (a.limits && a.limits.unifiedWindows) || {};
  const more = h('button', { class: 'icon-btn sm', title: 'More', 'aria-label': `Actions for ${a.label}` }, icon('more', 'sm'));
  more.addEventListener('click', () => menu(more, [
    ...(!a.isDefault ? [{ label: 'Make default', icon: 'check', onclick: async () => { await api('/api/claude/accounts', { method: 'PATCH', body: { dir: a.dir, makeDefault: true } }); await loadAccounts(); rerender(); } }] : []),
    { label: st.loggedIn ? 'Sign in again' : 'Sign in', icon: 'user', onclick: () => loginAccount(a.dir) },
    { label: 'Rename', icon: 'pencil', onclick: async () => { const t = await promptDialog('Rename account', { value: a.label, confirm: 'Rename' }); if (t) { await api('/api/claude/accounts', { method: 'PATCH', body: { dir: a.dir, label: t } }); await loadAccounts(); rerender(); } } },
    { label: 'Refresh status', icon: 'refresh', onclick: async () => { await loadAccounts({ fresh: true }); rerender(); } },
    ...(!a.isHome ? ['sep', { label: 'Remove from list', icon: 'trash', danger: true, onclick: async () => {
      if (!(await confirmDialog('Remove account?', `"${a.label}" leaves this list. Its config folder (${a.dir}) and login stay on disk.`, { confirm: 'Remove', danger: true }))) return;
      await api('/api/claude/accounts', { method: 'DELETE', body: { dir: a.dir } }); await loadAccounts(); rerender();
    } }] : []),
  ]));
  return h('div', { class: 'card acct-card' },
    h('div', { class: 'card-head' },
      h('span', { class: `dot ${st.loggedIn ? 'good' : st.loggedIn === false ? 'warn' : ''}`, style: { marginTop: '6px' } }),
      h('div', { class: 'grow' },
        h('h3', {}, a.label, a.isDefault ? h('span', { class: 'badge accent', style: { marginLeft: '6px' } }, 'default') : null),
        h('div', { class: 'sub', style: { marginBottom: 0 } }, st.loggedIn ? `${st.email || 'Signed in'}${st.plan ? ` · ${st.plan}` : ''}` : st.loggedIn === false ? 'Not signed in' : 'Checking…')),
      more),
    limitMeter('5-hour window', windows.five_hour),
    limitMeter('7-day window', windows.seven_day),
    st.loggedIn === false ? h('button', { class: 'btn sm', style: { marginTop: '8px' }, onclick: () => loginAccount(a.dir) }, icon('user', 'sm'), 'Sign in to this account') : null);
}

/** Settings → Claude accounts. */
export function renderAccounts(host) {
  const rerender = () => renderAccounts(host);
  if (!status || !status.installed) {
    host.replaceChildren(h('div', { class: 'card' }, h('h3', {}, 'Claude Code is not installed'),
      h('p', { class: 'sub' }, 'Install Claude Code and sign in once. It then works in your projects from the conversation, with your own login.'),
      h('a', { class: 'btn sm', href: 'https://claude.com/claude-code', target: '_blank', rel: 'noopener' }, icon('external', 'sm'), 'Get Claude Code')));
    return;
  }
  const others = h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'Looking for Claude Code sessions…'));
  host.replaceChildren(
    h('p', { class: 'section-desc' }, 'Add more than one Claude account and a conversation can move between them without losing context: pick the account in the conversation header, or turn on auto-switch so it moves on by itself when one reaches its usage limit.'),
    h('div', { class: 'acct-grid' }, accounts.map((a) => accountCard(a, rerender))),
    h('div', { class: 'row-actions' }, h('button', { class: 'btn', onclick: () => addAccount().then(rerender) }, icon('plus', 'sm'), 'Add a Claude account')),
    h('h3', { class: 'section-sub' }, 'Claude Code sessions started elsewhere'),
    others);
  renderOtherSessions(others);
}

async function renderOtherSessions(host) {
  const proj = activeProject();
  if (!proj) { host.replaceChildren(h('p', { class: 'hint' }, 'Open a project to see Claude Code sessions for its folder, including ones started in a terminal.')); return; }
  let rows = [];
  try { rows = (await api(`/api/claude/history?projectId=${encodeURIComponent(proj.id)}`)).sessions || []; } catch (e) { /* none */ }
  if (!rows.length) { host.replaceChildren(h('p', { class: 'hint' }, `No other Claude Code sessions for ${proj.name}.`)); return; }
  host.replaceChildren(...rows.slice(0, 12).map((r) => h('div', { class: 'list-row' },
    icon('history', 'sm'),
    h('span', { class: 't' }, r.title, h('span', { class: 'sub' }, `${r.accountLabel} · ${fmtAgo(r.mtime)}`)),
    h('button', { class: 'btn sm', onclick: () => emit('agent-adopt-claude', r) }, 'Continue here'))));
}

export async function addAccount() {
  const name = await promptDialog('Add a Claude account', {
    label: 'Name', placeholder: 'work', confirm: 'Add and sign in',
    hint: 'Each account gets its own Claude Code config folder. A terminal opens with Claude Code\'s sign-in; finish it in your browser, and this list updates by itself.',
  });
  if (!name) return;
  try {
    const d = await api('/api/claude/accounts', { method: 'POST', body: { label: name } });
    await loadAccounts();
    loginAccount(d.account.dir);
  } catch (e) { toast(e.message, 'crit'); }
}

export function loginAccount(dir) {
  emit('terminal-open', { profile: 'claude-login', accountDir: dir, title: `sign in · ${acctLabel(dir)}` });
  toast('Finish signing in from the terminal (a browser window opens). The account updates here when you are done.', 'info', 7000);
  let tries = 0;
  const poll = setInterval(async () => {
    tries++;
    try {
      const list = await loadAccounts({ fresh: true });
      const a = list.find((x) => x.dir === dir);
      if (a && a.status && a.status.loggedIn) { clearInterval(poll); toast(`Signed in: ${a.status.email || a.label}`, 'good'); }
    } catch (e) { /* keep polling */ }
    if (tries > 40) clearInterval(poll);
  }, 6000);
}

export function paintChip() {
  const chip = $('#chip-claude');
  const rl = accounts.map((a) => a.limits).filter(Boolean)[0] || (status && status.rateLimit);
  const w = rl && rl.unifiedWindows && rl.unifiedWindows.five_hour;
  if (!w || !Number.isFinite(w.utilization)) { chip.hidden = true; return; }
  chip.hidden = false;
  $('#chip-claude-pct').textContent = fmtPct(w.utilization);
  chip.title = `Claude subscription: ${fmtPct(w.utilization)} of the 5-hour window used`;
}

/** Note a rate-limit update seen during a turn (keeps the chip current). */
export function noteRateLimit(info) {
  status = { ...(status || {}), rateLimit: info };
  paintChip();
}

export function initClaude() {
  $('#chip-claude').addEventListener('click', () => emit('open-view', 'claude'));
  on('auth-changed', () => loadClaude());
}

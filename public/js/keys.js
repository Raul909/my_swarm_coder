// ─── API keys & accounts ─────────────────────────────────────────────────────
// Paste a key, test it (free — an authenticated model listing, no completion quota),
// save it. Signed in: saved to your encrypted account and loaded whenever you sign in.
// Not signed in: saved to this computer's .env, exactly as before.

import { api, state, emit, on } from './api.js';
import { $, h, icon, toast, confirmDialog, fmtNum, fmtInt } from './ui.js';
import { signIn, createAccount, signOut } from './auth.js';

let doc = null;
let health = {};    // provider:id → { status, message, latencyMs }
let skipped = {};   // provider → why the last check did not look at it (no key, Ollama not set up)

let actionsHost = null;
let wanted = null;  // { provider, value }: the box to open next (openKeyBox)

/** Settings → API keys with one provider's box ready to paste into, and where to get a key. */
export function openKeyBox(provider = 'groq', value = '') {
  wanted = { provider, value };
  emit('open-view', 'keys');
}

/** Settings → API keys: paints into #view-keys, with the "check all" button in the page header. */
export function paintKeys(actions) {
  actionsHost = actions;
  refresh();
}

async function refresh() {
  try { doc = await api('/api/keys'); } catch (e) { return toast(e.message, 'crit'); }
  paint();
  paintStatusbar();
}

function paintStatusbar() {
  if (!doc) return;
  const all = Object.entries(doc.accounts).filter(([p]) => p !== 'ollama' && p !== 'claude').flatMap(([, rows]) => rows);
  const ready = all.filter((r) => r.status === 'ready').length;
  $('#sb-keys-text').textContent = all.length ? `${ready}/${all.length} keys ready` : 'No API keys';
}

function sourceBadge(r) {
  if (r.mine) return h('span', { class: 'badge accent', title: 'Saved to your account (encrypted)' }, icon('lock', 'sm'), 'account');
  if (r.source === 'environment') return h('span', { class: 'badge', title: 'From the server\'s environment variables' }, 'env');
  if (r.source === 'key file') return h('span', { class: 'badge', title: 'From .env / .nim_keys on this computer' }, 'this computer');
  return h('span', { class: 'badge' }, r.source || 'auto');
}

function statusBadge(r) {
  const hc = health[`${r.provider}:${r.id}`];
  if (hc && hc.status === 'error') return h('span', { class: 'badge crit', title: hc.message }, icon('x', 'sm'), 'rejected');
  if (r.status === 'disabled') return h('span', { class: 'badge crit', title: 'The provider rejected this key (401/403)' }, icon('x', 'sm'), 'disabled');
  if (r.status === 'cooldown') return h('span', { class: 'badge warn', title: 'Rate limited — rotating to other keys' }, icon('clock', 'sm'), `cooling ${r.cooldownSec}s`);
  // A key the check could not test is neither good nor bad: say so.
  if (hc && hc.status === 'unchecked') return h('span', { class: 'badge', title: hc.message }, 'not checked');
  if (hc && hc.status === 'healthy') return h('span', { class: 'badge good', title: `${hc.message} · ${hc.latencyMs} ms` }, icon('check', 'sm'), `ok · ${hc.latencyMs} ms`);
  return h('span', { class: 'badge good' }, icon('check', 'sm'), 'ready');
}

function accountCard() {
  const u = state.auth.user;
  if (u) {
    const machine = Object.entries(doc.accounts).filter(([p]) => p !== 'claude' && p !== 'ollama').flatMap(([, rows]) => rows.filter((r) => !r.mine));
    return h('div', { class: 'card', style: { marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
      h('span', { class: 'avatar', style: { width: '32px', height: '32px', fontSize: '14px' } }, u.username.slice(0, 1)),
      h('div', { style: { flex: 1, minWidth: '220px' } }, h('h3', {}, `Signed in as ${u.username}`),
        h('div', { class: 'hint' }, 'Keys you add are saved to your account, encrypted with your password, and load automatically whenever you sign in.')),
      machine.length && doc.canSaveToMachine ? h('button', { class: 'btn sm', onclick: importMachine }, icon('download', 'sm'), `Copy ${machine.length} computer key${machine.length === 1 ? '' : 's'} to account`) : null,
      h('button', { class: 'btn sm ghost', onclick: signOut }, icon('logout', 'sm'), 'Sign out'));
  }
  return h('div', { class: 'card', style: { marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
    icon('lock', 'lg'),
    h('div', { style: { flex: 1, minWidth: '240px' } }, h('h3', {}, 'Keep your keys with your account'),
      h('div', { class: 'hint' }, 'Sign in and every key you add is saved to your account (encrypted) and loaded whenever you sign in. Without an account, keys are saved to this computer\'s .env file.')),
    state.auth.canRegister ? h('button', { class: 'btn primary sm', onclick: createAccount }, 'Create account') : null,
    h('button', { class: 'btn sm', onclick: signIn }, 'Sign in'));
}

async function importMachine() {
  try {
    const r = await api('/api/keys/import', { method: 'POST', body: {} });
    toast(`${r.imported} key${r.imported === 1 ? '' : 's'} copied to your account`, 'good');
    refresh();
  } catch (e) { toast(e.message, 'crit'); }
}

function addForm(p) {
  const input = h('input', { class: 'field', type: 'password', placeholder: `Paste a ${p.name} key`, autocomplete: 'off', spellcheck: 'false', 'aria-label': `${p.name} API key` });
  const test = h('button', { class: 'btn sm', type: 'button', title: 'Check the key without spending quota' }, 'Test');
  const save = h('button', { class: 'btn sm primary', type: 'submit' }, state.auth.user ? 'Save to account' : 'Save');
  const msg = h('div', { class: 'hint', style: { marginTop: '6px' } });
  test.addEventListener('click', async () => {
    if (!input.value.trim()) return input.focus();
    msg.textContent = 'Checking…';
    try {
      const r = await api('/api/keys/test', { method: 'POST', body: { provider: p.id, key: input.value.trim() } });
      msg.replaceChildren(h('span', { style: { color: 'var(--good)' } }, `Works — ${r.models != null ? `${fmtInt(r.models)} models available · ` : ''}${r.latencyMs} ms`));
    } catch (e) { msg.replaceChildren(h('span', { style: { color: 'var(--critical)' } }, e.body && e.body.error ? e.body.error : e.message)); }
  });
  const form = h('form', { class: 'add-key' }, input, test, save);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = input.value.trim();
    if (!key) return input.focus();
    save.disabled = true;
    try {
      const r = await api('/api/keys', { method: 'POST', body: { provider: p.id, key } });
      input.value = '';
      toast(r.saved === 'account' ? `${p.name} key saved to your account` : `${p.name} key saved to ${r.envVar || '.env'} on this computer`, 'good');
      emit('keys-changed');
      refresh();
    } catch (err) { msg.replaceChildren(h('span', { style: { color: 'var(--critical)' } }, err.message)); }
    finally { save.disabled = false; }
  });
  return h('div', {}, form, msg);
}

// Providers with a free plan that needs no card.
const FREE = new Set(['groq', 'gemini']);

function providerCard(p, rows) {
  const ready = rows.filter((r) => r.status === 'ready').length;
  const body = [];
  for (const r of rows) {
    const rm = h('button', { class: 'icon-btn sm', title: 'Remove key', 'aria-label': 'Remove key' }, icon('trash', 'sm'));
    rm.addEventListener('click', async () => {
      const where = r.mine ? 'your account' : r.source === 'key file' ? 'this computer\'s key file' : 'this session (it is set in the environment)';
      if (!(await confirmDialog('Remove key?', `${p.name} key ${r.masked} will be removed from ${where}.`, { confirm: 'Remove', danger: true }))) return;
      try {
        const d = await api(`/api/keys/${encodeURIComponent(p.id)}/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
        toast(d.note || 'Key removed', 'good');
        emit('keys-changed');
        refresh();
      } catch (e) { toast(e.message, 'crit'); }
    });
    body.push(h('div', { class: 'key-row' },
      h('span', { class: 'k' }, r.masked), sourceBadge(r),
      h('span', { class: 'grow meta' }, r.calls ? `${fmtInt(r.calls)} call${r.calls === 1 ? '' : 's'}${r.tokensUsed ? ` · ${fmtNum(r.tokensUsed)} tokens` : ''}` : r.label || ''),
      statusBadge({ ...r, provider: p.id }), rm));
  }
  const open = wanted && wanted.provider === p.id;
  return h('div', { class: `card prov-card${open ? ' wanted' : ''}` },
    h('div', { class: 'head' },
      h('span', { class: `dot ${rows.length ? (ready ? 'good' : 'crit') : ''}` }),
      h('span', { class: 'name' }, p.name),
      h('span', { class: 'grow muted', title: skipped[p.id] || null }, rows.length ? `${ready}/${rows.length} ready${rows.length > 1 ? ' · rotating' : ''}` : `no keys${skipped[p.id] ? ' · not checked' : ''}`),
      p.keyUrl ? h('a', { class: 'btn sm ghost', href: p.keyUrl, target: '_blank', rel: 'noopener' }, 'Get a key', icon('external', 'sm')) : null),
    body,
    open && !rows.length && p.keyUrl ? h('p', { class: 'sub' }, '1. ', h('a', { href: p.keyUrl, target: '_blank', rel: 'noopener' }, `Get a ${FREE.has(p.id) ? 'free ' : ''}${p.name} key`), ' (sign in, then create a key). 2. Paste it here. 3. Press Save.') : null,
    addForm(p));
}

function paint() {
  const root = $('#view-keys');
  if (!root || !doc) return;
  const providers = doc.providers.filter((p) => p.pasteable);
  const withKeys = providers.filter((p) => (doc.accounts[p.id] || []).length);
  const without = providers.filter((p) => !(doc.accounts[p.id] || []).length);
  const check = h('button', { class: 'btn sm', onclick: async () => {
    check.disabled = true;
    check.replaceChildren(icon('refresh', 'sm spin'), 'Checking…');
    try {
      const d = await api('/api/keys/health');
      health = {};
      for (const k of d.keys) health[`${k.provider}:${k.id}`] = k;
      skipped = {};
      for (const s of d.skipped || []) skipped[s.provider] = s.reason;
      const bad = d.keys.filter((k) => k.status === 'error' && k.provider !== 'ollama');
      const unchecked = d.keys.filter((k) => k.status === 'unchecked').length;
      const answered = d.keys.length - unchecked;
      const notChecked = unchecked ? ` · ${unchecked} key${unchecked === 1 ? '' : 's'} not checked` : '';
      toast(bad.length ? `${bad.length} key${bad.length === 1 ? '' : 's'} rejected by the provider${notChecked}` : `${answered} key${answered === 1 ? '' : 's'} answered${notChecked}`, bad.length ? 'warn' : unchecked ? 'info' : 'good');
      refresh();
    } catch (e) { toast(e.message, 'crit'); } finally { check.disabled = false; check.replaceChildren(icon('shield', 'sm'), 'Check all keys'); }
  } }, icon('shield', 'sm'), 'Check all keys');
  if (actionsHost) actionsHost.replaceChildren(check);
  root.replaceChildren(...[
    accountCard(),
    withKeys.length ? h('div', { class: 'provider-grid', style: { marginBottom: '16px' } }, withKeys.map((p) => providerCard(p, doc.accounts[p.id]))) : null,
    without.length ? h('h3', { class: 'section-sub' }, withKeys.length ? 'More providers' : 'Add a provider') : null,
    without.length ? h('div', { class: 'provider-grid' }, without.map((p) => providerCard(p, []))) : null].filter(Boolean));
  const box = wanted && root.querySelector('.prov-card.wanted .add-key input');
  if (box) {
    box.value = wanted.value;
    box.closest('.prov-card').scrollIntoView({ block: 'center' });
    box.focus();
    wanted = null;
  }
}

export function initKeys() {
  on('auth-changed', () => { if ($('#view-keys')) refresh(); else api('/api/keys').then((d) => { doc = d; paintStatusbar(); }).catch(() => {}); });
  on('keys-changed', () => api('/api/keys').then((d) => { doc = d; paintStatusbar(); }).catch(() => {}));
  api('/api/keys').then((d) => { doc = d; paintStatusbar(); }).catch(() => {});
}

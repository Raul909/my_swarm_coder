// ─── Accounts: sign in, create, sign out ─────────────────────────────────────
// Signing in loads every API key saved to the account; keys typed into the app while
// signed in are saved to it (encrypted on the server with a key derived from the
// password). On this computer an account is optional; from another device it is required.

import { api, state, emit, on } from './api.js';
import { $, h, icon, dialog, menu, toast, confirmDialog } from './ui.js';

export async function loadAuth() {
  try {
    const s = await api('/api/auth/status');
    state.auth = s;
  } catch (e) { /* server down — the app shell reports it */ }
  paintAccountButton();
  if (state.auth.requireLogin && !state.auth.user) showAuthScreen();
  return state.auth;
}

function paintAccountButton() {
  const u = state.auth.user;
  $('#account-label').textContent = u ? u.username : 'Not signed in';
  const av = $('#account-avatar');
  av.replaceChildren(u ? document.createTextNode(u.username.slice(0, 1)) : icon('user', 'sm'));
}

function credentialsForm({ register }) {
  const user = h('input', { class: 'field', name: 'username', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', required: true, minlength: 3 });
  const pass = h('input', { class: 'field', type: 'password', name: 'password', autocomplete: register ? 'new-password' : 'current-password', required: true, minlength: register ? 8 : 1 });
  const pass2 = register ? h('input', { class: 'field', type: 'password', autocomplete: 'new-password', required: true, minlength: 8 }) : null;
  const remember = h('input', { type: 'checkbox', checked: true });
  const error = h('p', { class: 'form-error', hidden: true });
  const body = h('div', {},
    register ? h('p', { class: 'modal-desc' }, 'Your account keeps the API keys you add, encrypted with your password, and loads them whenever you sign in. It lives on this computer — nothing is sent anywhere.') : null,
    h('div', { class: 'form-row' }, h('label', { class: 'label' }, 'Username'), user),
    h('div', { class: 'form-row' }, h('label', { class: 'label' }, 'Password'), pass, register ? h('p', { class: 'hint' }, 'At least 8 characters. It cannot be recovered — it is the key to your saved API keys.') : null),
    register ? h('div', { class: 'form-row' }, h('label', { class: 'label' }, 'Confirm password'), pass2) : null,
    h('label', { class: 'switch' }, remember, h('span', { class: 'track' }), 'Keep me signed in on this device'),
    error);
  return { body, user, pass, pass2, remember, error };
}

export async function signIn() {
  const f = credentialsForm({ register: false });
  const ok = await dialog({
    title: 'Sign in',
    body: f.body,
    actions: [
      ...(state.auth.canRegister ? [{ label: 'Create account instead', value: 'register' }] : []),
      { label: 'Sign in', primary: true, submit: true, value: async () => {
        f.error.hidden = true;
        try {
          await api('/api/auth/login', { method: 'POST', body: { username: f.user.value.trim(), password: f.pass.value, remember: f.remember.checked } });
          return true;
        } catch (e) { f.error.textContent = e.message; f.error.hidden = false; return undefined; }
      } },
    ],
  });
  if (ok === 'register') return createAccount();
  if (ok) await afterAuthChange(`Signed in as ${f.user.value.trim()}`);
  return !!ok;
}

export async function createAccount() {
  const f = credentialsForm({ register: true });
  const ok = await dialog({
    title: 'Create account',
    body: f.body,
    actions: [{ label: 'Cancel', value: false }, { label: 'Create account', primary: true, submit: true, value: async () => {
      f.error.hidden = true;
      if (f.pass.value !== f.pass2.value) { f.error.textContent = 'The passwords do not match.'; f.error.hidden = false; return undefined; }
      try {
        await api('/api/auth/register', { method: 'POST', body: { username: f.user.value.trim(), password: f.pass.value, remember: f.remember.checked } });
        return true;
      } catch (e) { f.error.textContent = e.message; f.error.hidden = false; return undefined; }
    } }],
  });
  if (!ok) return false;
  await afterAuthChange(`Account created — keys you add are now saved to ${f.user.value.trim()}`);
  offerImport();
  return true;
}

/** After creating an account on a machine that already has keys, offer to copy them in. */
async function offerImport() {
  try {
    const k = await api('/api/keys');
    const machine = Object.entries(k.accounts).filter(([p]) => p !== 'claude' && p !== 'ollama')
      .flatMap(([, rows]) => rows.filter((r) => !r.mine));
    if (!machine.length) return;
    const yes = await confirmDialog('Save this computer\'s keys to your account?',
      `${machine.length} key${machine.length === 1 ? '' : 's'} already configured on this computer (.env / .nim_keys) can be copied into your encrypted account, so they come with you when you sign in elsewhere. The files are left untouched.`,
      { confirm: 'Copy keys to my account' });
    if (!yes) return;
    const r = await api('/api/keys/import', { method: 'POST', body: {} });
    toast(`${r.imported} key${r.imported === 1 ? '' : 's'} saved to your account`, 'good');
    emit('keys-changed');
  } catch (e) { /* import is optional */ }
}

export async function signOut() {
  await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
  await afterAuthChange('Signed out — keys saved to your account are no longer loaded');
}

export async function changePassword() {
  const cur = h('input', { class: 'field', type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { class: 'field', type: 'password', autocomplete: 'new-password', required: true, minlength: 8 });
  const error = h('p', { class: 'form-error', hidden: true });
  const ok = await dialog({
    title: 'Change password',
    body: h('div', {}, h('div', { class: 'form-row' }, h('label', { class: 'label' }, 'Current password'), cur),
      h('div', { class: 'form-row' }, h('label', { class: 'label' }, 'New password'), next), error,
      h('p', { class: 'hint' }, 'Your saved keys are re-encrypted with the new password. Other signed-in devices are signed out.')),
    actions: [{ label: 'Cancel', value: false }, { label: 'Change password', primary: true, submit: true, value: async () => {
      try { await api('/api/auth/password', { method: 'POST', body: { current: cur.value, next: next.value } }); return true; } catch (e) { error.textContent = e.message; error.hidden = false; return undefined; }
    } }],
  });
  if (ok) toast('Password changed', 'good');
}

async function afterAuthChange(message) {
  await loadAuth();
  hideAuthScreen();
  if (message) toast(message, 'good');
  emit('auth-changed', state.auth);
}

export function accountMenu(anchor) {
  const u = state.auth.user;
  if (!u) {
    menu(anchor, [
      { header: 'Keep your API keys with your account' },
      { label: 'Sign in', icon: 'user', onclick: signIn },
      ...(state.auth.canRegister ? [{ label: 'Create account', icon: 'plus', onclick: createAccount }] : []),
      'sep',
      { label: 'API keys', icon: 'key', onclick: () => emit('open-view', 'keys') },
    ]);
    return;
  }
  menu(anchor, [
    { header: `Signed in as ${u.username}` },
    { label: 'API keys', icon: 'key', onclick: () => emit('open-view', 'keys') },
    { label: 'Change password', icon: 'lock', onclick: changePassword },
    'sep',
    { label: 'Sign out', icon: 'logout', danger: true, onclick: signOut },
  ]);
}

// ── Full-screen sign-in (remote devices, or SWARM_REQUIRE_LOGIN) ──────────────
let screen = null;
export function showAuthScreen() {
  if (screen) return;
  const f = credentialsForm({ register: false });
  const submit = h('button', { class: 'btn primary lg', type: 'submit', style: { width: '100%', marginTop: '14px' } }, 'Sign in');
  const form = h('form', {}, f.body, submit);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    f.error.hidden = true;
    submit.disabled = true;
    try {
      await api('/api/auth/login', { method: 'POST', body: { username: f.user.value.trim(), password: f.pass.value, remember: f.remember.checked } });
      await afterAuthChange(null);
      location.reload();
    } catch (err) {
      f.error.textContent = err.message; f.error.hidden = false;
    } finally { submit.disabled = false; }
  });
  const extra = state.auth.canRegister
    ? h('button', { class: 'btn ghost', type: 'button', style: { width: '100%', marginTop: '8px' }, onclick: () => createAccount().then((ok) => ok && location.reload()) }, 'Create an account')
    : h('p', { class: 'hint', style: { textAlign: 'center', marginTop: '14px' } }, state.auth.hasUsers ? 'Use the account you created on the computer running Swarm IDE.' : 'No accounts yet — create one on the computer running Swarm IDE, then sign in here.');
  screen = h('div', { class: 'auth-screen' }, h('div', { class: 'auth-card' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, icon('zap')), 'Swarm'),
    h('h2', {}, 'Sign in'),
    h('p', { class: 'auth-sub' }, 'Your saved API keys load as soon as you sign in.'),
    form, extra));
  document.body.append(screen);
  f.user.focus();
}

function hideAuthScreen() {
  if (screen) { screen.remove(); screen = null; }
}

on('auth-required', () => {
  state.auth.user = null;
  paintAccountButton();
  state.auth.requireLogin = true;
  showAuthScreen();
});

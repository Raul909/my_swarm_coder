'use strict';

// ─── Sign-in and API keys ────────────────────────────────────────────────────
// Keys typed into the app go to the signed-in user's encrypted vault (and straight into
// the router). Without an account, a key added from this machine is written to .env as
// before. Keys are only ever returned masked.

const fs = require('fs');
const https = require('https');
const express = require('express');
const accounts = require('../auth/accounts');
const guard = require('../auth/guard');
const registry = require('../providers/provider-registry');
const { validKey } = registry;
const endpoints = require('../providers/endpoints');
const modelCatalog = require('../providers/model-catalog');
const paths = require('../paths');
const logger = require('../logger');
const { isOffline } = require('../providers/availability');

const router = express.Router();

const fail = (res, err) => res.status(err.status || 500).json({ success: false, error: err.message });

function wire() {
  accounts.onKeysChanged = (userId, keys) => {
    registry.attachOwnerKeys(userId, keys);
    modelCatalog.refreshAll(registry);
  };
  accounts.onSignedOut = (userId) => registry.detachOwner(userId);
}

// ── Sign-in ──────────────────────────────────────────────────────────────────
router.get('/auth/status', (req, res) => {
  res.json({
    success: true,
    hasUsers: accounts.hasUsers(),
    user: req.session ? { id: req.session.userId, username: req.session.username } : null,
    loopback: req.loopback,
    requireLogin: guard.requireLogin() || !req.loopback,
    canRegister: req.loopback,
    otherDeviceAt: req.loopback ? guard.otherDeviceAt() : undefined,
  });
});

router.post('/auth/register', async (req, res) => {
  // Creating an account from another device would let anyone on the network claim the
  // server; the first account (and every other) is made on the machine itself.
  if (!req.loopback) return res.status(403).json({ success: false, error: 'Create accounts on the computer running Swarm IDE.' });
  // In strict mode "loopback" alone proves nothing: a local program could register and walk in.
  if (guard.requireLocalAuth() && !req.localTrusted && !req.session) {
    return res.status(401).json({ success: false, code: 'AUTH_REQUIRED', error: 'Open Swarm IDE from its launch link to create an account.' });
  }
  try {
    const { username, password, remember = true } = req.body || {};
    await accounts.register({ username, password });
    const out = await accounts.login({ username, password, remember, ip: 'local', agent: req.headers['user-agent'] });
    res.setHeader('Set-Cookie', guard.cookieFor(out.token, out.maxAgeMs, req));
    res.json({ success: true, user: out.user, token: out.token });
  } catch (e) { fail(res, e); }
});

router.post('/auth/login', async (req, res) => {
  try {
    const { username, password, remember = false } = req.body || {};
    const out = await accounts.login({ username, password, remember, ip: req.socket.remoteAddress, agent: req.headers['user-agent'] });
    res.setHeader('Set-Cookie', guard.cookieFor(out.token, out.maxAgeMs, req));
    res.json({ success: true, user: out.user, token: out.token });
  } catch (e) { fail(res, e); }
});

router.post('/auth/logout', (req, res) => {
  const token = guard.tokenFrom(req);
  if (token) accounts.logout(token);
  res.setHeader('Set-Cookie', guard.clearCookie(req));
  res.json({ success: true });
});

router.post('/auth/password', async (req, res) => {
  if (!req.session) return res.status(401).json({ success: false, error: 'Sign in first.' });
  try {
    await accounts.changePassword(req.session, req.body || {});
    res.json({ success: true });
  } catch (e) { fail(res, e); }
});

// ── Keys ─────────────────────────────────────────────────────────────────────
function providerCatalog() {
  return endpoints.list().filter((p) => p !== 'ollama').map((p) => {
    const ep = endpoints.get(p);
    return { id: p, name: ep.name, keyUrl: ep.keyUrl || null, pasteable: !ep.subprocess };
  });
}

router.get('/keys', (req, res) => {
  res.json({
    success: true,
    signedIn: !!req.session,
    canSaveToMachine: req.loopback,
    providers: providerCatalog(),
    accounts: registry.describe(req.owner),
  });
});

function addKeyHandler(req, res) {
  const { provider, key, label = '', scope } = req.body || {};
  if (!endpoints.has(provider) || provider === 'claude' || provider === 'ollama') {
    return res.status(400).json({ success: false, error: 'Pick a provider from the list.' });
  }
  if (!validKey(provider, key)) {
    return res.status(400).json({ success: false, error: 'That does not look like an API key — paste the whole key, without spaces or quotes.' });
  }
  const toAccount = scope ? scope === 'account' : !!req.session;
  try {
    if (toAccount) {
      if (!req.session) return res.status(401).json({ success: false, error: 'Sign in to save keys to your account.' });
      const entry = accounts.addKey(req.session, { provider, key: key.trim(), label });
      return res.json({ success: true, saved: 'account', id: entry.id });
    }
    if (!req.loopback) return res.status(403).json({ success: false, error: 'Machine keys can only be added on the computer running Swarm IDE.' });
    const r = registry.addKey(provider, key, { label });
    if (r.error) return res.status(400).json({ success: false, error: r.error });
    modelCatalog.refreshAll(registry);
    res.json({ success: true, saved: 'machine', id: r.account.id, envVar: r.account.envVar });
  } catch (e) { fail(res, e); }
}
router.post('/keys', addKeyHandler);

function deleteKeyHandler(req, res) {
  const { provider, id } = req.params;
  const acct = (registry.accounts[provider] || []).find((a) => a.id === id);
  if (!acct) return res.status(404).json({ success: false, error: 'Key not found.' });
  if (acct.owner) {
    if (!req.session || req.session.userId !== acct.owner) return res.status(403).json({ success: false, error: 'Not your key.' });
    accounts.removeKey(req.session, acct.vaultId);
    return res.json({ success: true });
  }
  if (!req.loopback) return res.status(403).json({ success: false, error: 'Machine keys can only be removed on the computer running Swarm IDE.' });
  const removedFromFile = forgetMachineKey(acct);
  registry.removeKey(provider, id);
  res.json({
    success: true,
    note: removedFromFile ? `Removed ${acct.envVar} from your key file.` : acct.source === 'environment'
      ? `${acct.envVar} is set in your shell environment — remove it there too, or it returns on restart.` : undefined,
  });
}
router.delete('/keys/:provider/:id', deleteKeyHandler);

/** Delete NAME=value from .env / .nim_keys, so a removed key does not return on restart. */
function forgetMachineKey(acct) {
  if (!acct.envVar || acct.source !== 'key file') return false;
  let removed = false;
  for (const file of [paths.ENV_FILE, paths.KEYS_FILE]) {
    try {
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      const kept = lines.filter((l) => {
        const m = l.trim().match(/^([A-Z0-9_]+)\s*=\s*(.+)$/);
        const hit = m && m[1] === acct.envVar && m[2].trim().replace(/^["']|["']$/g, '') === acct.key;
        if (hit) removed = true;
        return !hit;
      });
      if (kept.length !== lines.length) fs.writeFileSync(file, kept.join('\n'), { mode: 0o600 });
    } catch (e) {
      logger.warn('Could not edit key file', { file, error: e.message });
    }
  }
  return removed;
}

/** Copy this machine's keys into the signed-in account's vault. Files are left untouched. */
router.post('/keys/import', (req, res) => {
  if (!req.session) return res.status(401).json({ success: false, error: 'Sign in first.' });
  if (!req.loopback) return res.status(403).json({ success: false, error: 'Import machine keys from the computer running Swarm IDE.' });
  const existing = new Set(accounts.keys(req.session).map((k) => `${k.provider}:${k.key}`));
  let imported = 0;
  for (const [provider, accts] of Object.entries(registry.accounts)) {
    if (provider === 'claude' || provider === 'ollama') continue;
    for (const a of accts) {
      if (a.owner || existing.has(`${provider}:${a.key}`)) continue;
      try { accounts.addKey(req.session, { provider, key: a.key, label: a.envVar }); imported++; } catch (e) { /* duplicate */ }
    }
  }
  res.json({ success: true, imported });
});

/** Check a key without spending completion quota: an authenticated /models listing. */
router.post('/keys/test', (req, res) => {
  const { provider, key, id } = req.body || {};
  const ep = endpoints.get(provider);
  if (!ep || !ep.modelsPath) return res.status(400).json({ success: false, error: 'This provider cannot be tested without spending a request.' });
  let secret = key;
  if (!secret && id) {
    const acct = (registry.accounts[provider] || []).find((a) => a.id === id && (!a.owner || a.owner === req.owner));
    secret = acct && acct.key;
  }
  if (!secret) return res.status(400).json({ success: false, error: 'No key to test.' });
  const t0 = Date.now();
  const r = https.request({ hostname: ep.host, path: ep.modelsPath, method: 'GET', timeout: 8000, headers: { Authorization: `Bearer ${secret}` } }, (up) => {
    let body = '';
    up.on('data', (c) => { if (body.length < 2e6) body += c; });
    up.on('end', () => {
      let models = null;
      try { const j = JSON.parse(body); models = (j.data || j.models || []).length; } catch (e) { /* not json */ }
      res.json({
        success: up.statusCode >= 200 && up.statusCode < 300, status: up.statusCode, latencyMs: Date.now() - t0, models,
        error: up.statusCode === 401 || up.statusCode === 403 ? 'The provider rejected this key.' : up.statusCode >= 300 ? `HTTP ${up.statusCode}` : null,
      });
    });
  });
  r.on('timeout', () => r.destroy(new Error('timed out')));
  r.on('error', (e) => res.json({ success: false, status: 0, latencyMs: Date.now() - t0, error: isOffline(e) ? `No internet connection: ${ep.name} could not be reached.` : e.message }));
  r.end();
});

module.exports = { router, wire, forgetMachineKey, addKeyHandler, deleteKeyHandler };

'use strict';

// ─── Multi-Account Provider Registry ─────────────────────────────────────────
// Central authority for every API key the server can use. Handles:
//   - discovery of numbered keys (GROQ_API_KEY_1, NIM_KEY_3, …) from .env, .nim_keys and
//     the process environment — for providers in endpoints.js only
//   - round-robin rotation with cooldown-aware skipping
//   - per-account usage tracking (calls, errors, tokens, daily budget)
//   - rotation on rate limit (429) and permanent disable on auth failure (401/403)
//   - account-owned keys: keys saved to a signed-in user's vault are visible only to that
//     user's requests (see server/context.js); machine keys (files, env) serve everyone
//
// Everything that needs a key asks here — the chat path, MoA, health probes, the model
// catalog — so a 429 recorded by one is seen by all. (Before this, the chat path picked
// keys here but reported results to the legacy keys-manager, so a rate-limited account
// was never cooled down and kept being handed out.)

const fs = require('fs');
const logger = require('../logger');
const paths = require('../paths');
const context = require('../context');
const { KEY_VARS, has: isKnownProvider } = require('./endpoints');

// Default daily request caps per account (free-tier safety). Override per provider with
// <PROVIDER>_DAILY_CAP. 0 = unlimited.
const DEFAULT_DAILY_CAPS = {
  groq: 900, gemini: 1400, hf: 500, moonshot: 500, cohere: 900, claude: 200,
  nvidia: 0, ollama: 0, openrouter: 0,
};

const DISABLED_AT = 10;
// A key that is cooling down is handed out anyway only when its cooldown is about over.
const EARLY_RELEASE_MS = 5000;
const today = () => new Date().toISOString().slice(0, 10);
const mask = (v) => (v.length > 12 ? `${v.slice(0, 6)}…${v.slice(-4)}` : '•••');

/** A key a user pasted. Rejects anything that could inject a second line into .env. */
function validKey(provider, key) {
  if (typeof key !== 'string') return false;
  const k = key.trim();
  if (k.length < 8 || k.length > 512) return false;
  if (/[\s"'`$\\]/.test(k)) return false;
  return provider !== 'claude';   // Claude Code accounts are config dirs, not pasted keys
}

class ProviderRegistry {
  constructor() {
    this.accounts = {};   // provider → account[]
    this._idx = {};       // provider → rotation cursor
    this._loaded = false;
  }

  _newAccount(provider, { id, key, envVar = '', source, owner = null, label = '' }) {
    return {
      id, provider, key, envVar, source, owner, label,
      masked: provider === 'claude' || provider === 'ollama' ? label || key : mask(key),
      calls: 0, errors: 0, cooldownUntil: 0, latencyMs: 0, tokensUsed: 0,
      dailyUsage: { day: '', count: 0 },
      addedAt: Date.now(),
    };
  }

  /**
   * (Re)discover machine keys. Idempotent: accounts whose key is unchanged keep their
   * counters, owner-scoped (vault) accounts are untouched, and nothing is duplicated —
   * this used to run twice at boot and register every key twice (nvidia(16), groq(2)).
   */
  load() {
    const previous = new Map();
    for (const accts of Object.values(this.accounts)) {
      for (const a of accts) previous.set(`${a.provider}:${a.key}:${a.owner || ''}`, a);
    }
    const ownerScoped = Object.values(this.accounts).flat().filter((a) => a.owner);

    const fileVals = {};
    for (const f of [paths.KEYS_FILE, paths.ENV_FILE]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const m = t.match(/^([A-Z0-9_]+)\s*=\s*(.+)$/);
        if (m) fileVals[m[1]] = { value: m[2].trim().replace(/^["']|["']$/g, ''), source: 'file' };
      }
    }
    const all = { ...fileVals };
    for (const [k, v] of Object.entries(process.env)) {
      if (/^[A-Z0-9_]+$/.test(k) && v) all[k] = { value: v.trim(), source: 'env' };
    }

    const next = {};
    const seen = new Set();
    const push = (provider, fields) => {
      const dedupe = `${provider}:${fields.key}:${fields.owner || ''}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      if (!next[provider]) next[provider] = [];
      const keep = previous.get(dedupe);
      const id = fields.id || `${provider.toUpperCase()}_${next[provider].length + 1}`;
      next[provider].push(keep ? Object.assign(keep, { id, envVar: fields.envVar || keep.envVar, source: fields.source })
        : this._newAccount(provider, { ...fields, id }));
    };

    // Only names that belong to a provider we can actually call. A generic catch-all
    // used to turn any FOO_TOKEN in the environment (GH_TOKEN, NPM_TOKEN…) into a
    // "provider", which streamLLM then sent to openrouter.ai as a Bearer token.
    for (const [varName, { value, source }] of Object.entries(all).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))) {
      if (!value || value.includes('replace-with')) continue;
      for (const [provider, spec] of Object.entries(KEY_VARS)) {
        if (!spec.rx.test(varName)) continue;
        if (provider === 'claude') break;   // handled by config-dir detection below
        push(provider, { key: value, envVar: varName, source: source === 'env' ? 'environment' : 'key file' });
        break;
      }
    }

    for (const dir of this._claudeConfigDirs(all)) {
      push('claude', { key: require('path').resolve(dir), envVar: `CLAUDE_CONFIG_DIR=${dir}`, source: 'auto', label: require('path').basename(dir) });
    }
    push('ollama', { id: 'OLLAMA_LOCAL', key: 'ollama-local', envVar: 'OLLAMA_LOCAL', source: 'auto', label: 'http://127.0.0.1:11434' });

    for (const a of ownerScoped) {
      if (!next[a.provider]) next[a.provider] = [];
      next[a.provider].push(a);
    }

    this.accounts = next;
    for (const p of Object.keys(this.accounts)) {
      if (!(p in this._idx) || this._idx[p] >= this.accounts[p].length) this._idx[p] = 0;
    }
    this._loaded = true;
    logger.info('Provider registry loaded', {
      accounts: Object.entries(this.accounts).map(([p, a]) => `${p}(${a.length})`).join(', '),
    });
    return this;
  }

  ensureLoaded() {
    if (!this._loaded) this.load();
    return this;
  }

  /** ~/.claude plus any ~/.claude-* profile dirs that look logged in, and CLAUDE_CONFIG* vars. */
  _claudeConfigDirs(vars = {}) {
    const path = require('path');
    const home = process.env.HOME || process.env.USERPROFILE;
    const dirs = [];
    for (const [k, { value }] of Object.entries(vars)) {
      if (KEY_VARS.claude.rx.test(k) && value) dirs.push(path.resolve(value.replace(/^~(?=$|\/)/, home || '~')));
    }
    // Accounts added from the IDE (fresh config dirs, possibly not logged in yet).
    try { dirs.push(...require('../claude/accounts').storedDirs()); } catch (e) { /* store unreadable */ }
    if (home) {
      try {
        for (const e of fs.readdirSync(home, { withFileTypes: true })) {
          if (!e.isDirectory() || !e.name.startsWith('.claude')) continue;
          const dir = path.join(home, e.name);
          const looksLoggedIn = ['.credentials.json', 'credentials.json', 'settings.json']
            .some((f) => fs.existsSync(path.join(dir, f)));
          if (looksLoggedIn || e.name === '.claude') dirs.push(dir);
        }
      } catch (err) {
        logger.warn('Claude config auto-detection failed', { error: err.message });
      }
    }
    return [...new Set(dirs)];
  }

  // ── Visibility ────────────────────────────────────────────────────────────
  // Inside a request scope, machine keys plus the caller's own; outside one (probes,
  // catalog refresh), everything.
  _visible(acct, owner = context.owner()) {
    if (owner === undefined) return true;
    if (acct.owner) return acct.owner === owner;
    // A key the user also saved to their account is theirs: hide the machine copy so
    // rotation does not alternate between two entries for one physical key (a 429 on
    // one would leave its twin un-cooled, and stats would split across both).
    const mine = owner ? this._ownerKeyIndex(owner) : null;
    return !(mine && mine.has(`${acct.provider}:${acct.key}`));
  }

  _ownerKeyIndex(owner) {
    const idx = new Set();
    for (const accts of Object.values(this.accounts)) {
      for (const a of accts) if (a.owner === owner) idx.add(`${a.provider}:${a.key}`);
    }
    return idx;
  }

  _atDailyCap(acct) {
    const cap = this._dailyCap(acct.provider);
    return cap > 0 && acct.dailyUsage.day === today() && acct.dailyUsage.count >= cap;
  }

  _usable(acct, now = Date.now()) {
    if (acct.cooldownUntil > now || acct.errors >= DISABLED_AT) return false;
    return !this._atDailyCap(acct);
  }

  /**
   * Next usable account for a provider, rotating round-robin. When every visible
   * account is cooling down, one whose cooldown is nearly over (EARLY_RELEASE_MS) is
   * released rather than returning nothing. A key rate-limited seconds ago is NOT: its
   * cooldown stays, and the caller gets null so the router fails over to another provider.
   */
  nextKey(provider) {
    const accts = (this.accounts[provider] || []).filter((a) => this._visible(a));
    if (!accts.length) return null;
    const all = this.accounts[provider];
    const now = Date.now();
    for (let i = 0; i < all.length; i++) {
      const idx = (this._idx[provider] + i) % all.length;
      const acct = all[idx];
      if (!this._visible(acct) || !this._usable(acct, now)) continue;
      this._idx[provider] = (idx + 1) % all.length;
      return acct;
    }
    const recoverable = accts
      .filter((a) => a.errors < DISABLED_AT && !this._atDailyCap(a) && a.cooldownUntil - now <= EARLY_RELEASE_MS)
      .sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    if (!recoverable.length) return null;
    logger.warn('All accounts cooling down — releasing one that is nearly ready', { provider, account: recoverable[0].id });
    return recoverable[0];
  }

  /** First usable account with no side effects — for probes and listings. */
  peekKey(provider) {
    const now = Date.now();
    return (this.accounts[provider] || []).find((a) => this._visible(a) && this._usable(a, now)) || null;
  }

  /** Milliseconds until a key of this provider can be used (0: now), or null when none can until something changes. */
  waitMs(provider) {
    const now = Date.now();
    const waits = (this.accounts[provider] || [])
      .filter((a) => this._visible(a) && a.errors < DISABLED_AT && !this._atDailyCap(a))
      .map((a) => Math.max(0, a.cooldownUntil - now));
    return waits.length ? Math.min(...waits) : null;
  }

  /**
   * Report the result of a call so rotation can adapt. Only what is about the key counts
   * against it: auth failures, rate limits (429) and server errors. A 400/404/410 is about
   * the model or the request, and a 408 about one slow model, so ten of those must not
   * kill a healthy key. `retryAfterMs` (from a Retry-After header) sets the 429 cooldown.
   */
  report(provider, accountId, success, statusCode = 200, latencyMs = 0, tokensUsed = 0, retryAfterMs = 0) {
    const acct = this._find(provider, accountId);
    if (!acct) return;
    acct.latencyMs = latencyMs;
    acct.calls++;
    const day = today();
    if (acct.dailyUsage.day !== day) acct.dailyUsage = { day, count: 0 };
    acct.dailyUsage.count++;
    acct.tokensUsed += tokensUsed || 0;

    if (success) {
      acct.cooldownUntil = 0;
      if (acct.errors > 0 && acct.errors < DISABLED_AT) acct.errors--;
      return;
    }
    const aboutKey = statusCode === 429 || statusCode === 401 || statusCode === 403 || (statusCode >= 500 && statusCode < 600);
    if (!aboutKey) {
      // Unknown failure (no status at all): a short breather, no strike. 400/404/408/410: nothing.
      if (statusCode === 0) acct.cooldownUntil = Date.now() + 20000;
      return;
    }
    acct.errors++;
    if (statusCode === 429) {
      acct.cooldownUntil = Date.now() + (retryAfterMs > 0 ? Math.min(retryAfterMs, 3600000) : 300000);
      logger.warn('Account rate-limited, rotating', { provider, account: acct.id });
    } else if (statusCode === 401 || statusCode === 403) {
      acct.errors = DISABLED_AT;
      logger.error('Account auth failure, disabling', { provider, account: acct.id });
    } else if (statusCode >= 500 && statusCode < 600) {
      const backoff = Math.min(30000, 2000 * Math.pow(2, Math.min(acct.errors, 4)));
      acct.cooldownUntil = Date.now() + backoff;
    }
  }

  /**
   * Add a key at runtime. Machine keys (no owner) are written to .env under the name
   * detection reads back; account keys are kept in memory here and persisted, encrypted,
   * by server/auth/vault.js.
   */
  addKey(provider, key, { owner = null, label = '', persist = !owner } = {}) {
    if (!isKnownProvider(provider)) return { error: `Unknown provider "${provider}"` };
    if (!validKey(provider, key)) return { error: 'That does not look like an API key (8–512 characters, no spaces or quotes).' };
    key = key.trim();
    if (!this.accounts[provider]) this.accounts[provider] = [];
    if (this.accounts[provider].some((a) => a.key === key && (a.owner || null) === owner)) return { error: 'Key already added' };
    const n = this.accounts[provider].length + 1;
    const acct = this._newAccount(provider, {
      id: owner ? `${provider.toUpperCase()}_U${n}_${owner.slice(0, 6)}` : `${provider.toUpperCase()}_${n}`,
      key, owner, label, source: owner ? 'account' : 'key file',
    });
    this.accounts[provider].push(acct);
    if (!(provider in this._idx)) this._idx[provider] = 0;
    if (persist) acct.envVar = this._persistKey(provider, key) || '';
    logger.info('Account added', { provider, account: acct.id, owner: owner ? 'user' : 'machine' });
    return { account: acct };
  }

  removeKey(provider, accountId, { owner } = {}) {
    const accts = this.accounts[provider];
    if (!accts) return false;
    const idx = accts.findIndex((a) => a.id === accountId && (owner === undefined || (a.owner || null) === owner));
    if (idx === -1) return false;
    accts.splice(idx, 1);
    if (this._idx[provider] >= accts.length) this._idx[provider] = 0;
    logger.info('Account removed', { provider, account: accountId });
    return true;
  }

  /** Load a signed-in user's vault keys. Replaces whatever that user had loaded before. */
  attachOwnerKeys(owner, keys = []) {
    this.detachOwner(owner);
    let added = 0;
    for (const k of keys) {
      const r = this.addKey(k.provider, k.key, { owner, label: k.label || '', persist: false });
      if (r.account) { r.account.vaultId = k.id; added++; }
    }
    return added;
  }

  detachOwner(owner) {
    for (const [p, accts] of Object.entries(this.accounts)) {
      this.accounts[p] = accts.filter((a) => a.owner !== owner);
      if (this._idx[p] >= this.accounts[p].length) this._idx[p] = 0;
    }
  }

  /** Accounts visible to the current request, safe to send to a client. */
  describe(owner = context.owner()) {
    const now = Date.now();
    const out = {};
    for (const [provider, accts] of Object.entries(this.accounts)) {
      const visible = accts.filter((a) => this._visible(a, owner));
      if (!visible.length) continue;
      out[provider] = visible.map((a) => ({
        id: a.id, masked: a.masked, source: a.source, mine: !!a.owner, vaultId: a.vaultId || null,
        label: a.label || '', calls: a.calls, errors: a.errors, tokensUsed: a.tokensUsed,
        latencyMs: a.latencyMs, dailyUsage: a.dailyUsage.day === today() ? a.dailyUsage.count : 0,
        status: a.errors >= DISABLED_AT ? 'disabled' : a.cooldownUntil > now ? 'cooldown' : 'ready',
        cooldownSec: a.cooldownUntil > now ? Math.round((a.cooldownUntil - now) / 1000) : 0,
      }));
    }
    return out;
  }

  getStats() { return this.describe(); }

  /** How many usable accounts does a provider have right now (for this request)? */
  usableCount(provider) {
    const now = Date.now();
    return (this.accounts[provider] || []).filter((a) => this._visible(a) && this._usable(a, now)).length;
  }

  totalCount(provider) {
    return (this.accounts[provider] || []).filter((a) => this._visible(a)).length;
  }

  /** Providers with at least one key visible to the current request. */
  activeProviders() {
    return Object.keys(this.accounts).filter((p) => this.totalCount(p) > 0);
  }

  rotateOnRateLimit(provider, accountId) {
    this.report(provider, accountId, false, 429);
  }

  getDailyBudget(provider) {
    const cap = this._dailyCap(provider);
    const accts = (this.accounts[provider] || []).filter((a) => this._visible(a));
    if (cap === 0) return { totalCap: 0, usedToday: 0, remaining: Infinity };
    const day = today();
    const usedToday = accts.reduce((s, a) => s + (a.dailyUsage.day === day ? a.dailyUsage.count : 0), 0);
    const totalCap = cap * accts.length;
    return { totalCap, usedToday, remaining: Math.max(0, totalCap - usedToday) };
  }

  getUsageSummary() {
    const summary = {};
    for (const [provider, accts] of Object.entries(this.describe())) {
      summary[provider] = {
        totalAccounts: accts.length,
        activeAccounts: accts.filter((a) => a.status === 'ready').length,
        totalCalls: accts.reduce((s, a) => s + a.calls, 0),
        totalTokens: accts.reduce((s, a) => s + a.tokensUsed, 0),
        totalErrors: accts.reduce((s, a) => s + a.errors, 0),
        usedToday: accts.reduce((s, a) => s + a.dailyUsage, 0),
        accounts: accts,
      };
    }
    return summary;
  }

  loadFromObject(config = {}) {
    for (const [provider, keys] of Object.entries(config)) {
      for (const k of (Array.isArray(keys) ? keys : [keys])) {
        if (typeof k === 'string' && k.trim()) this.addKey(provider, k.trim(), { persist: false });
      }
    }
  }

  _find(provider, accountId) {
    return (this.accounts[provider] || []).find((a) => a.id === accountId);
  }

  _dailyCap(provider) {
    const envCap = parseInt(process.env[`${provider.toUpperCase()}_DAILY_CAP`], 10);
    if (Number.isFinite(envCap) && envCap >= 0) return envCap;
    return DEFAULT_DAILY_CAPS[provider] || 0;
  }

  _persistKey(provider, key) {
    const prefix = KEY_VARS[provider] && KEY_VARS[provider].write;
    if (!prefix) return null;
    try {
      const file = paths.ENV_FILE;
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const nums = [...existing.matchAll(new RegExp(`^${prefix}(?:_(\\d+))?\\s*=`, 'gm'))].map((m) => parseInt(m[1] || '1', 10));
      const name = `${prefix}_${nums.length ? Math.max(...nums) + 1 : 1}`;
      const sep = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(file, `${sep}${name}=${key}\n`, { encoding: 'utf8', mode: 0o600 });
      // `mode` above applies only when the file is created; a file that was 644 stays 644.
      fs.chmodSync(file, 0o600);
      return name;
    } catch (err) {
      logger.warn('Failed to persist key to .env', { error: err.message });
      return null;
    }
  }
}

const registry = new ProviderRegistry();
module.exports = registry;
module.exports.ProviderRegistry = ProviderRegistry;
module.exports.validKey = validKey;

'use strict';

// ─── Live model catalog ──────────────────────────────────────────────────────
// The curated lists in endpoints.js say what we would like to use; this says what each
// provider will actually serve right now. Hardcoded ids rot silently — on 2026-10-03
// every NVIDIA id the app shipped with answered 410 Gone and both Groq ids answered 404,
// so every request paid for a failed call before failover found something alive.
//
// Discovery uses each provider's /models listing: an authenticated GET that costs no
// completion quota. NVIDIA's listing already omits end-of-life models, Groq's is exact,
// and anything a listing claims but the API then refuses (NVIDIA's account-gated 404s)
// is caught by the per-model lockout on first use. Ollama contributes only what is
// actually installed.

const https = require('https');
const logger = require('../logger');
const endpoints = require('./endpoints');

const REFRESH_MS = 6 * 3600 * 1000;
const MAX_DISCOVERED = 12;
const ROLE_HINTS = [
  [/coder|codestral|code/i, 'coder'],
  [/reason|r1\b|think|qwq|lightning/i, 'reasoning'],
  [/ultra|large|pro\b|opus|405b|550b|kimi-k3|glm-5\.\d(?!-flash)/i, 'orchestrator'],
];

function guessRole(id) {
  for (const [rx, role] of ROLE_HINTS) if (rx.test(id)) return role;
  return 'general';
}

// Bigger, newer, instruction-tuned first when a provider gives us nothing curated to go on.
function discoveryRank(id) {
  let s = 0;
  if (/instruct|chat|turbo|latest/i.test(id)) s += 2;
  if (/coder|code/i.test(id)) s += 2;
  if (/70b|72b|120b|235b|405b|large|pro\b/i.test(id)) s += 1;
  if (/preview|exp|beta|test|deprecated/i.test(id)) s -= 2;
  return s;
}

class ModelCatalog {
  constructor() {
    this._live = new Map();      // provider → { ids: Set<string>, at, error }
    this._ollama = [];           // installed local model names
    this._timer = null;
    this._inflight = null;
  }

  /** Models for a provider, best first: curated ∩ live, else live, else curated. */
  models(provider) {
    const ep = endpoints.get(provider);
    if (!ep) return [];
    if (provider === 'ollama') {
      return this._ollama.map((id) => ({ id, role: guessRole(id), tier: 0, live: true }));
    }
    const curated = ep.models || [];
    const live = this._live.get(provider);
    if (!live || !live.ids.size) return curated.map((m) => ({ ...m, live: null }));

    const kept = curated.filter((m) => live.ids.has(m.id)).map((m) => ({ ...m, live: true }));
    if (kept.length) return kept;

    return [...live.ids]
      .filter((id) => !endpoints.NON_CHAT.test(id))
      .sort((a, b) => discoveryRank(b) - discoveryRank(a) || a.localeCompare(b))
      .slice(0, MAX_DISCOVERED)
      .map((id) => ({ id, role: guessRole(id), tier: 1, live: true, discovered: true }));
  }

  ids(provider) { return this.models(provider).map((m) => m.id); }

  roleOf(provider, model) {
    const hit = this.models(provider).find((m) => m.id === model);
    return hit ? hit.role : guessRole(model || '');
  }

  /**
   * Resolve a model the user picked to { provider, model }.
   *   "groq::openai/gpt-oss-120b"  explicit (the UI sends this — some ids exist on two providers)
   *   "ollama/qwen2.5-coder"       legacy prefix forms
   *   "openai/gpt-oss-120b"        bare id → first provider (in `order`) that serves it
   */
  resolve(spec, order = endpoints.list()) {
    if (!spec || spec === 'auto') return null;
    const s = String(spec);
    const sep = s.indexOf('::');
    if (sep > 0) {
      const provider = s.slice(0, sep);
      return endpoints.has(provider) ? { provider, model: s.slice(sep + 2) } : null;
    }
    for (const p of ['ollama', 'groq', 'moonshot', 'claude']) {
      const prefix = `${p}/`;
      if (s.startsWith(prefix)) return { provider: p, model: s.slice(prefix.length) };
    }
    for (const p of order) {
      if (this.ids(p).includes(s)) return { provider: p, model: s };
    }
    return null;
  }

  setOllamaModels(names) {
    this._ollama = Array.isArray(names) ? [...names] : [];
  }

  /** Refresh every keyed provider's listing. Safe to call often; concurrent calls share one pass. */
  refreshAll(registry) {
    if (this._inflight) return this._inflight;
    const jobs = [];
    for (const provider of endpoints.list()) {
      const ep = endpoints.get(provider);
      if (!ep.modelsPath || ep.subprocess || ep.local) continue;
      const acct = registry.peekKey(provider);
      if (!acct) continue;
      jobs.push(this._fetch(provider, ep, acct.key));
    }
    this._inflight = Promise.allSettled(jobs).finally(() => { this._inflight = null; });
    return this._inflight;
  }

  start(registry) {
    if (this._timer) return;
    // Off the boot path: listing calls should not delay the first request.
    setTimeout(() => this.refreshAll(registry), 1500).unref();
    this._timer = setInterval(() => this.refreshAll(registry), REFRESH_MS);
    this._timer.unref();
  }

  _fetch(provider, ep, key) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const req = https.request({
        hostname: ep.host, path: ep.modelsPath, method: 'GET', timeout: 8000,
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        agent: require('../net/pool').httpsAgent,
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            this._live.set(provider, { ids: new Set(), at: Date.now(), error: `HTTP ${res.statusCode}` });
            return resolve();
          }
          try {
            const parsed = JSON.parse(body);
            const rows = Array.isArray(parsed) ? parsed : (parsed.data || parsed.models || []);
            const ids = new Set(rows
              .filter((m) => m && m.active !== false)
              .map((m) => String(m.id || m.name || '').replace(/^models\//, ''))
              .filter(Boolean));
            this._live.set(provider, { ids, at: Date.now(), error: null });
            logger.info('Model catalog refreshed', { provider, listed: ids.size, routable: this.ids(provider).length, ms: Date.now() - t0 });
          } catch (e) {
            this._live.set(provider, { ids: new Set(), at: Date.now(), error: 'unparseable listing' });
          }
          resolve();
        });
      });
      req.on('error', (e) => { this._live.set(provider, { ids: new Set(), at: Date.now(), error: e.message }); resolve(); });
      req.on('timeout', () => { req.destroy(); });
      req.end();
    });
  }

  stats() {
    const out = {};
    for (const p of endpoints.list()) {
      const live = this._live.get(p);
      out[p] = {
        models: this.ids(p),
        discovered: live ? live.ids.size : null,
        refreshedAt: live ? live.at : null,
        error: live ? live.error : null,
      };
    }
    return out;
  }
}

module.exports = new ModelCatalog();
module.exports.ModelCatalog = ModelCatalog;
module.exports.guessRole = guessRole;

'use strict';

// ─── Multi-Account Provider Registry ─────────────────────────────────────────
// Central authority for managing multiple API keys per provider. Handles:
//   - Auto-detection of numbered keys (GROQ_API_KEY_1, GROQ_API_KEY_2, …)
//   - Round-robin rotation with cooldown-aware skipping
//   - Per-key usage tracking (calls, errors, daily token budgets)
//   - Account rotation on rate-limit (429) or error
//
// Every provider adapter calls `registry.nextKey(provider)` instead of
// searching keys-manager directly, so rotation decisions live in one place.

const fs = require('fs');
const path = require('path');
const logger = require('../logger');

const KEYS_FILE = path.join(__dirname, '..', '..', '.nim_keys');
const ENV_FILE = path.join(__dirname, '..', '..', '.env');

// Default daily caps per provider (free-tier safety). Override with env vars
// (e.g. GROQ_DAILY_CAP=1200). 0 = unlimited.
const DEFAULT_DAILY_CAPS = {
  groq: 900,
  gemini: 1400,
  hf: 500,
  moonshot: 500,
  cohere: 900,
  claude: 200,    // subprocess-based; conservative
  nvidia: 0,
  ollama: 0,
  openrouter: 0,
};

class ProviderRegistry {
  constructor() {
    // provider → [ { id, key, masked, calls, errors, cooldownUntil, latencyMs,
    //                 dailyUsage: { day, count }, tokensUsed } ]
    this.accounts = {};
    // provider → rotating index
    this._idx = {};
    this._loaded = false;
  }

  /** Discover and register all keys from .env, .nim_keys, and env vars. */
  load() {
    // Collect raw key-value pairs from files and process.env
    const fileVals = {};
    for (const f of [KEYS_FILE, ENV_FILE]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const m = t.match(/^([A-Z0-9_]+)\s*=\s*(.+)$/);
        if (m) fileVals[m[1]] = m[2].trim();
      }
    }
    // Merge process.env (overrides files)
    const allVars = { ...fileVals };
    for (const [k, v] of Object.entries(process.env)) {
      if (/^[A-Z0-9_]+$/.test(k) && v) allVars[k] = v.trim();
    }

    // Provider detection patterns
    const PATTERNS = [
      { provider: 'groq',       rx: /^GROQ_API_KEY(?:_(\d+))?$/ },
      { provider: 'gemini',     rx: /^(?:GEMINI|GOOGLE|ANTIGRAVITY)_API_KEY(?:_(\d+))?$/ },
      { provider: 'hf',         rx: /^(?:HF_TOKEN|HUGGINGFACE_API_KEY|HUGGINGFACEHUB_API_TOKEN)(?:_(\d+))?$/ },
      { provider: 'moonshot',   rx: /^MOONSHOT_API_KEY(?:_(\d+))?$/ },
      { provider: 'cohere',     rx: /^COHERE_API_KEY(?:_(\d+))?$/ },
      { provider: 'openrouter', rx: /^OPENROUTER_(?:API_)?KEY(?:_(\d+))?$/ },
      { provider: 'nvidia',     rx: /^NIM_KEY_(\d+)$/ },
      { provider: 'claude',     rx: /^CLAUDE_CONFIG(?:_(\d+))?$/ },
    ];

    const seen = new Set(); // deduplicate by raw value

    for (const [varName, val] of Object.entries(allVars)) {
      if (!val || val.includes('replace-with')) continue;
      let matched = false;
      for (const { provider, rx } of PATTERNS) {
        const m = rx.exec(varName);
        if (!m) continue;
        if (seen.has(`${provider}:${val}`)) { matched = true; break; }
        seen.add(`${provider}:${val}`);
        if (!this.accounts[provider]) this.accounts[provider] = [];
        const n = this.accounts[provider].length + 1;
        this.accounts[provider].push({
          id: `${provider.toUpperCase()}_ACCOUNT_${n}`,
          envVar: varName,
          key: val,
          masked: val.length > 12 ? `${val.substring(0, 8)}...${val.substring(val.length - 4)}` : '***',
          provider,
          calls: 0,
          errors: 0,
          cooldownUntil: 0,
          latencyMs: 0,
          tokensUsed: 0,
          dailyUsage: { day: '', count: 0 },
        });
        matched = true;
        break; // first pattern match wins
      }
      if (!matched) {
        const dyn = /^([A-Z][A-Z0-9]+)_(?:API_KEY|ACCESS_TOKEN|TOKEN|KEY)(?:_(\d+))?$/.exec(varName);
        if (dyn) {
          const provider = dyn[1].toLowerCase();
          if (seen.has(`${provider}:${val}`)) continue;
          seen.add(`${provider}:${val}`);
          if (!this.accounts[provider]) this.accounts[provider] = [];
          const n = this.accounts[provider].length + 1;
          this.accounts[provider].push({
            id: `${provider.toUpperCase()}_ACCOUNT_${n}`,
            envVar: varName,
            key: val,
            masked: val.length > 12 ? `${val.substring(0, 8)}...${val.substring(val.length - 4)}` : '***',
            provider,
            calls: 0,
            errors: 0,
            cooldownUntil: 0,
            latencyMs: 0,
            tokensUsed: 0,
            dailyUsage: { day: '', count: 0 },
          });
        }
      }
    }

    // Auto-detect Claude Code config dirs (~/.claude-*)
    this._detectClaudeConfigs();

    // Always include an Ollama slot (keyless)
    if (!this.accounts.ollama) this.accounts.ollama = [];
    if (!this.accounts.ollama.some(a => a.id === 'OLLAMA_LOCAL')) {
      this.accounts.ollama.push({
        id: 'OLLAMA_LOCAL',
        envVar: 'OLLAMA_LOCAL',
        key: 'ollama-local-key',
        masked: 'http://127.0.0.1:11434',
        provider: 'ollama',
        calls: 0, errors: 0, cooldownUntil: 0, latencyMs: 0, tokensUsed: 0,
        dailyUsage: { day: '', count: 0 },
      });
    }

    // Initialize rotation indices
    for (const p of Object.keys(this.accounts)) {
      if (!(p in this._idx)) this._idx[p] = 0;
    }

    this._loaded = true;
    const summary = Object.entries(this.accounts)
      .filter(([, accts]) => accts.length > 0)
      .map(([p, accts]) => `${p}(${accts.length})`)
      .join(', ');
    logger.info('Provider registry loaded', { accounts: summary });
  }

  /** Scan for ~/.claude-* directories and register them as Claude accounts. */
  _detectClaudeConfigs() {
    const home = process.env.HOME || process.env.USERPROFILE;
    if (!home) return;
    try {
      const entries = fs.readdirSync(home, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || !e.name.startsWith('.claude')) continue;
        const configDir = path.join(home, e.name);
        // Check for a credentials file as proof of a logged-in account
        const hasCredentials = fs.existsSync(path.join(configDir, '.credentials.json'))
          || fs.existsSync(path.join(configDir, 'credentials.json'))
          || fs.existsSync(path.join(configDir, 'settings.json'));
        if (!hasCredentials && e.name !== '.claude') continue;

        if (!this.accounts.claude) this.accounts.claude = [];
        const existing = this.accounts.claude.find(a => a.key === configDir);
        if (existing) continue;

        const n = this.accounts.claude.length + 1;
        this.accounts.claude.push({
          id: `CLAUDE_ACCOUNT_${n}`,
          envVar: `CLAUDE_CONFIG_DIR=${configDir}`,
          key: configDir,  // for Claude, "key" is the config directory path
          masked: e.name,
          provider: 'claude',
          calls: 0, errors: 0, cooldownUntil: 0, latencyMs: 0, tokensUsed: 0,
          dailyUsage: { day: '', count: 0 },
        });
      }
    } catch (err) {
      logger.warn('Claude config auto-detection failed', { error: err.message });
    }
  }

  /**
   * Get the next usable account for a provider, rotating round-robin and
   * skipping accounts in cooldown or with errors.
   * Returns null if no account is available.
   */
  nextKey(provider) {
    const accts = this.accounts[provider];
    if (!accts || accts.length === 0) return null;

    const now = Date.now();
    const day = new Date().toISOString().slice(0, 10);
    const cap = this._dailyCap(provider);

    // Try each account starting from current index
    for (let i = 0; i < accts.length; i++) {
      const idx = (this._idx[provider] + i) % accts.length;
      const acct = accts[idx];

      // Skip if in cooldown
      if (acct.cooldownUntil > now) continue;
      // Skip if hard-errored (auth failures)
      if (acct.errors >= 10) continue;
      // Skip if daily cap exhausted
      if (cap > 0 && acct.dailyUsage.day === day && acct.dailyUsage.count >= cap) continue;

      this._idx[provider] = (idx + 1) % accts.length;
      return acct;
    }

    // All accounts exhausted — reset cooldowns and try first one
    logger.warn('All accounts exhausted, resetting cooldowns', { provider });
    for (const a of accts) {
      if (a.errors < 10) a.cooldownUntil = 0;
    }
    const fallback = accts.find(a => a.errors < 10);
    return fallback || null;
  }

  /** Report the result of a call so rotation can adapt. */
  report(provider, accountId, success, statusCode = 200, latencyMs = 0, tokensUsed = 0) {
    const acct = this._find(provider, accountId);
    if (!acct) return;

    acct.latencyMs = latencyMs;
    acct.calls++;
    const day = new Date().toISOString().slice(0, 10);
    if (acct.dailyUsage.day !== day) acct.dailyUsage = { day, count: 0 };
    acct.dailyUsage.count++;
    acct.tokensUsed += tokensUsed;

    if (success && latencyMs <= 5000) {
      acct.cooldownUntil = 0;
      if (acct.errors > 0) acct.errors = Math.max(0, acct.errors - 1);
    } else {
      acct.errors++;
      if (statusCode === 429) {
        // Rate limited — cool down this specific account, rotate to next
        acct.cooldownUntil = Date.now() + 300000; // 5 min
        logger.warn('Account rate-limited, rotating', { provider, account: acct.id });
      } else if (statusCode === 401 || statusCode === 403) {
        acct.errors = 10; // permanent disable
        logger.error('Account auth failure, disabling', { provider, account: acct.id });
      } else if (statusCode >= 500 && statusCode < 600) {
        // Transient server error — short cooldown scaled by consecutive failures.
        // This prevents failover storms: instead of instantly burning through every
        // key, we back off geometrically (2s, 4s, 8s, …) up to 30s.
        const backoff = Math.min(30000, 2000 * Math.pow(2, Math.min(acct.errors, 4)));
        acct.cooldownUntil = Date.now() + backoff;
        logger.warn('Transient 5xx, brief cooldown', {
          provider, account: acct.id, statusCode, backoffMs: backoff,
        });
      } else {
        acct.cooldownUntil = Date.now() + 60000; // 1 min for transient errors
      }
    }
  }

  /** Add a new key at runtime (from the UI). */
  addKey(provider, key, meta = {}) {
    if (!this.accounts[provider]) this.accounts[provider] = [];
    if (this.accounts[provider].some(a => a.key === key)) return null;
    const n = this.accounts[provider].length + 1;
    const acct = {
      id: meta.id || `${provider.toUpperCase()}_ACCOUNT_${n}`,
      envVar: meta.envVar || '',
      key,
      masked: key.length > 12 ? `${key.substring(0, 8)}...${key.substring(key.length - 4)}` : '***',
      provider,
      calls: 0, errors: 0, cooldownUntil: 0, latencyMs: 0, tokensUsed: 0,
      dailyUsage: { day: '', count: 0 },
    };
    this.accounts[provider].push(acct);
    if (!(provider in this._idx)) this._idx[provider] = 0;
    logger.info('Account added', { provider, account: acct.id });

    // Persist to .env file
    this._persistKey(provider, key);
    return acct;
  }

  /** Remove a key. */
  removeKey(provider, accountId) {
    const accts = this.accounts[provider];
    if (!accts) return false;
    const idx = accts.findIndex(a => a.id === accountId);
    if (idx === -1) return false;
    accts.splice(idx, 1);
    if (this._idx[provider] >= accts.length) this._idx[provider] = 0;
    logger.info('Account removed', { provider, account: accountId });
    return true;
  }

  /** Get stats for all accounts. */
  getStats() {
    const stats = {};
    for (const [provider, accts] of Object.entries(this.accounts)) {
      stats[provider] = accts.map(a => ({
        id: a.id,
        masked: a.masked,
        calls: a.calls,
        errors: a.errors,
        latencyMs: a.latencyMs,
        tokensUsed: a.tokensUsed,
        dailyUsage: a.dailyUsage.count,
        cooldown: a.cooldownUntil > Date.now(),
        disabled: a.errors >= 10,
      }));
    }
    return stats;
  }

  /** How many usable accounts does a provider have right now? */
  usableCount(provider) {
    const accts = this.accounts[provider] || [];
    const now = Date.now();
    return accts.filter(a => a.errors < 10 && a.cooldownUntil <= now).length;
  }

  /** List all providers that have at least one key. */
  activeProviders() {
    return Object.entries(this.accounts)
      .filter(([, accts]) => accts.length > 0)
      .map(([p]) => p);
  }

  /** Force immediate rotation on rate limit for a specific account. */
  rotateOnRateLimit(provider, accountId) {
    const acct = this._find(provider, accountId);
    if (acct) {
      acct.cooldownUntil = Date.now() + 300000; // 5 min
      acct.errors++;
      logger.warn('Force rotated on rate-limit', { provider, accountId });
    }
    // Advance index
    const accts = this.accounts[provider] || [];
    if (accts.length > 0) {
      this._idx[provider] = ((this._idx[provider] || 0) + 1) % accts.length;
    }
  }

  /** Get remaining daily budget for a provider across all its accounts. */
  getDailyBudget(provider) {
    const accts = this.accounts[provider] || [];
    const cap = this._dailyCap(provider);
    if (cap === 0) return { totalCap: 0, usedToday: 0, remaining: Infinity };

    const day = new Date().toISOString().slice(0, 10);
    const usedToday = accts.reduce((sum, a) => {
      return sum + (a.dailyUsage.day === day ? a.dailyUsage.count : 0);
    }, 0);

    const totalCap = cap * accts.length;
    return {
      totalCap,
      usedToday,
      remaining: Math.max(0, totalCap - usedToday),
    };
  }

  /** Detailed usage summary for stats dashboards. */
  getUsageSummary() {
    const summary = {};
    for (const [provider, accts] of Object.entries(this.accounts)) {
      const day = new Date().toISOString().slice(0, 10);
      const totalCalls = accts.reduce((s, a) => s + a.calls, 0);
      const totalTokens = accts.reduce((s, a) => s + a.tokensUsed, 0);
      const totalErrors = accts.reduce((s, a) => s + a.errors, 0);
      const usedToday = accts.reduce((s, a) => s + (a.dailyUsage.day === day ? a.dailyUsage.count : 0), 0);
      const activeCount = accts.filter(a => a.errors < 10 && a.cooldownUntil <= Date.now()).length;

      summary[provider] = {
        totalAccounts: accts.length,
        activeAccounts: activeCount,
        totalCalls,
        totalTokens,
        totalErrors,
        usedToday,
        accounts: accts.map(a => ({
          id: a.id,
          masked: a.masked,
          calls: a.calls,
          errors: a.errors,
          latencyMs: a.latencyMs,
          tokensUsed: a.tokensUsed,
          dailyUsage: a.dailyUsage.day === day ? a.dailyUsage.count : 0,
          status: a.errors >= 10 ? 'error' : a.cooldownUntil > Date.now() ? 'cooldown' : 'healthy',
        })),
      };
    }
    return summary;
  }

  /** Programmatic configuration load (for dynamic setup). */
  loadFromObject(config = {}) {
    for (const [provider, keys] of Object.entries(config)) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        if (typeof k === 'string' && k.trim()) {
          this.addKey(provider, k.trim());
        }
      }
    }
  }

  _find(provider, accountId) {
    return (this.accounts[provider] || []).find(a => a.id === accountId);
  }

  _dailyCap(provider) {
    const envCap = parseInt(process.env[`${provider.toUpperCase()}_DAILY_CAP`], 10);
    if (Number.isFinite(envCap) && envCap > 0) return envCap;
    return DEFAULT_DAILY_CAPS[provider] || 0;
  }

  _persistKey(provider, key) {
    try {
      const envPath = ENV_FILE;
      const prefix = provider === 'nvidia' ? 'NIM_KEY' : `${provider.toUpperCase()}_API_KEY`;
      const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      // Find next available number
      const nums = [...existing.matchAll(new RegExp(`^${prefix}_(\\d+)`, 'gm'))].map(m => parseInt(m[1], 10));
      const next = nums.length ? Math.max(...nums) + 1 : 1;
      const line = `${prefix}_${next}=${key}\n`;
      fs.appendFileSync(envPath, line, 'utf8');
    } catch (err) {
      logger.warn('Failed to persist key to .env', { error: err.message });
    }
  }
}

const registry = new ProviderRegistry();
module.exports = registry;

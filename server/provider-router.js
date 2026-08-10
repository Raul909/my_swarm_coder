const logger = require('./logger');
const engine = require('./routing/engine');
const lockout = require('./routing/model-lockout');
const breaker = require('./routing/circuit-breaker');
const catalog = require('./routing/catalog');
const pool = require('./net/pool');
const settings = require('./settings');

const PROVIDERS = {
  nvidia: {
    name: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    capabilities: { vision: false, audio: false, reasoning: false },
    models: {
      // Verified-available on the NIM key pool (nemotron-70b / deepseek-r1 return 404).
      'nvidia/llama-3.3-nemotron-super-49b-v1': { role: 'coder', tier: 1 },
      'meta/llama-3.1-70b-instruct': { role: 'orchestrator', tier: 2 },
      'meta/llama-3.3-70b-instruct': { role: 'reasoning', tier: 2 },
      'meta/llama-3.1-8b-instruct': { role: 'general', tier: 0 },
    },
    status: 'unknown',
    latencyMs: 0,
    lastError: null,
    consecutiveFailures: 0,
  },
  openrouter: {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    capabilities: { vision: true, audio: false, reasoning: true },
    models: {
      'openrouter/auto': { role: 'auto', tier: 0 },
      'deepseek/deepseek-coder': { role: 'coder', tier: 1 },
      'anthropic/claude-3.5-sonnet': { role: 'orchestrator', tier: 2 },
      'meta-llama/llama-3.1-70b-instruct': { role: 'orchestrator', tier: 2 },
      'google/gemini-2.0-flash-exp:free': { role: 'general', tier: 0 },
    },
    status: 'unknown',
    latencyMs: 0,
    lastError: null,
    consecutiveFailures: 0,
  },
  ollama: {
    name: 'Ollama Local',
    baseUrl: 'http://localhost:11434/v1',
    capabilities: { vision: true, audio: false, reasoning: true },
    models: {
      'llama3.1': { role: 'general', tier: 0 },
      'qwen2.5-coder': { role: 'coder', tier: 1 },
      'deepseek-r1': { role: 'reasoning', tier: 1 },
    },
    status: 'unknown',
    latencyMs: 0,
    lastError: null,
    consecutiveFailures: 0,
  },
  groq: {
    name: 'Groq LPU',
    baseUrl: 'https://api.groq.com/openai/v1',
    health: { hostname: 'api.groq.com', path: '/openai/v1/models' },
    capabilities: { vision: true, audio: true, reasoning: true },
    models: {
      'groq/llama-3.3-70b-versatile': { role: 'coder', tier: 2 },
      'groq/llama-3.1-8b-instant': { role: 'general', tier: 0 },
    },
    status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
  },
  gemini: {
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    health: { hostname: 'generativelanguage.googleapis.com', path: '/v1beta/openai/models' },
    capabilities: { vision: true, audio: true, reasoning: true },
    models: {
      'gemini-2.0-flash': { role: 'general', tier: 1 },
      'gemini-2.5-flash': { role: 'orchestrator', tier: 2 },
    },
    status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
  },
  hf: {
    name: 'HuggingFace',
    baseUrl: 'https://router.huggingface.co/v1',
    health: { hostname: 'router.huggingface.co', path: '/v1/models' },
    capabilities: { vision: false, audio: false, reasoning: false },
    models: {
      'meta-llama/Llama-3.3-70B-Instruct': { role: 'orchestrator', tier: 2 },
      'Qwen/Qwen2.5-Coder-32B-Instruct': { role: 'coder', tier: 1 },
    },
    status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
  },
  moonshot: {
    name: 'Moonshot Kimi',
    baseUrl: 'https://api.moonshot.ai/v1',
    health: { hostname: 'api.moonshot.ai', path: '/v1/models' },
    capabilities: { vision: true, audio: false, reasoning: true },
    models: {
      'kimi-k3': { role: 'coder', tier: 2 },
      'kimi-k2.6': { role: 'general', tier: 1 },
      'moonshot-v1-8k': { role: 'general', tier: 0 },
      'moonshot-v1-32k': { role: 'orchestrator', tier: 1 },
    },
    status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
  },
  cohere: {
    name: 'Cohere Command',
    baseUrl: 'https://api.cohere.com/compatibility/v1',
    health: { hostname: 'api.cohere.com', path: '/v2/models' },
    capabilities: { vision: false, audio: false, reasoning: true },
    models: {
      'command-a-03-2025': { role: 'coder', tier: 2 },
      'command-r-plus': { role: 'orchestrator', tier: 2 },
      'command-r': { role: 'general', tier: 1 },
    },
    status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
  },
  claude: {
    name: 'Claude Code',
    baseUrl: 'subprocess',
    capabilities: { vision: true, audio: false, reasoning: false },
    models: {
      'claude-sonnet-4-20250514': { role: 'coder', tier: 2 },
      'claude-opus-4-20250514': { role: 'orchestrator', tier: 2 },
    },
    status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
  },
};

// Consecutive-failure and cooldown gating now lives in routing/circuit-breaker.js, which
// tracks it per provider with tiered recovery instead of one global constant.
const FAILURE_WINDOW_MS = 300000;

// Providers that expose an authenticated models endpoint. Probed on a slower cadence
// than the always-polled three, because each probe is a real request against a free tier.
const PREMIUM_PROBED = ['groq', 'gemini', 'hf', 'moonshot', 'cohere'];

class ProviderRouter {
  constructor() {
    this.providers = JSON.parse(JSON.stringify(PROVIDERS));
    
    const providerRegistry = require('./providers/provider-registry');
    if (!providerRegistry._loaded) providerRegistry.load();
    for (const providerName of providerRegistry.activeProviders()) {
      if (!this.providers[providerName]) {
        this.providers[providerName] = {
          name: providerName,
          baseUrl: process.env[`${providerName.toUpperCase()}_BASE_URL`] || `https://api.${providerName}.com/v1`,
          models: { [`${providerName}/default`]: { role: 'general', tier: 1 } },
          status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
        };
      }
    }

    this.failureHistory = {};
    for (const name of Object.keys(this.providers)) {
      if (!this.failureHistory[name]) this.failureHistory[name] = [];
    }
    this.roleCache = {};
    this._lastDeepProbe = {};
    // Provider health does not change minute to minute, and every probe costs a real
    // request. Five minutes keeps the signal fresh without spending quota on it.
    Object.defineProperty(this, 'DEEP_PROBE_MS', { get: () => settings.get('network.deepProbeMs') });
    this.startHealthCheck();
  }

  startHealthCheck() {
    const check = () => this.checkAllProviders();
    check();
    setInterval(check, 60000);
  }

  async checkAllProviders() {
    // Claude Code is a subprocess — there is no endpoint to probe, so key presence is
    // genuinely the best signal available for it.
    if (this.providers.claude) {
      this.providers.claude.status = this._providerHasKeys('claude') ? 'healthy' : 'down';
    }

    const order = ['nvidia', 'openrouter', 'ollama'];
    const jobs = [this.checkNvidia(), this.checkOpenRouter(), this.checkOllama()];

    // Providers with a health endpoint used to be marked healthy purely because a key
    // existed — checkOpenAICompat() was written and then never called, so the router was
    // scoring five providers on an assumption. Probing them for real also opens the
    // connection, which is a strictly better pre-warm than a synthetic unauthenticated
    // HEAD: same warm socket, plus a health signal we can actually route on.
    //
    // On a slower cadence than the always-polled three, because this is a real request
    // against someone's free tier and provider health does not change every minute.
    const now = Date.now();
    for (const p of PREMIUM_PROBED) {
      const provider = this.providers[p];
      if (!provider) continue;
      if (!this._providerHasKeys(p)) { provider.status = 'down'; continue; }
      if (provider.status === 'unknown') provider.status = 'healthy';   // optimistic until probed
      if (now - (this._lastDeepProbe[p] || 0) < this.DEEP_PROBE_MS) continue;
      this._lastDeepProbe[p] = now;
      order.push(p);
      jobs.push(this.checkOpenAICompat(p));
    }

    const results = await Promise.allSettled(jobs);

    for (let i = 0; i < results.length; i++) {
      const provider = order[i];
      const result = results[i];
      if (result.status === 'fulfilled') {
        const v = result.value;
        // A models endpoint that 404s means this provider does not expose one — that is
        // a fact about the probe, not about the provider. Treating it as degraded would
        // gate a perfectly good provider out of routing on our own bad assumption.
        if (v.probeUnsupported) {
          this.providers[provider].status = 'healthy';
          this.providers[provider].lastError = null;
          this.providers[provider].consecutiveFailures = 0;
          continue;
        }
        this.providers[provider].status = v.ok ? 'healthy' : (v.authFailed ? 'down' : 'degraded');
        this.providers[provider].latencyMs = v.latencyMs;
        this.providers[provider].lastError = v.ok ? null : v.error;
        if (!v.ok) {
          this.recordFailure(provider);
        } else {
          this.providers[provider].consecutiveFailures = 0;
        }
      } else {
        this.providers[provider].status = 'down';
        this.providers[provider].lastError = result.reason?.message;
        this.recordFailure(provider);
      }
    }

    const statuses = Object.entries(this.providers).map(([k, v]) => `${k}=${v.status}`);
    logger.info('Provider health check', { providers: statuses.join(', ') });
  }

  recordFailure(provider) {
    const now = Date.now();
    if (!this.failureHistory[provider]) this.failureHistory[provider] = [];
    this.failureHistory[provider].push(now);
    if (this.providers[provider]) this.providers[provider].consecutiveFailures++;
    this.failureHistory[provider] = this.failureHistory[provider].filter(t => now - t < FAILURE_WINDOW_MS);
  }

  async checkNvidia() {
    const start = Date.now();
    try {
      const providerRegistry = require('./providers/provider-registry');
      const key = providerRegistry.nextKey('nvidia');
      if (!key) return { ok: false, latencyMs: Date.now() - start, error: 'No NVIDIA key' };

      const https = require('https');
      return new Promise(resolve => {
        const req = https.request({
          hostname: 'integrate.api.nvidia.com',
          port: 443,
          path: '/v1/models',
          method: 'GET',
          headers: { 'Authorization': `Bearer ${key.key}` },
          timeout: 5000,
          agent: pool.httpsAgent,
        }, res => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            const latency = Date.now() - start;
            if (res.statusCode === 200) {
              resolve({ ok: true, latencyMs: latency, data: JSON.parse(data) });
            } else {
              resolve({ ok: false, latencyMs: latency, error: `NVIDIA models HTTP ${res.statusCode}` });
            }
          });
        });
        req.on('error', e => resolve({ ok: false, latencyMs: Date.now() - start, error: e.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, latencyMs: Date.now() - start, error: 'Timeout' }); });
        req.end();
      });
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - start, error: e.message };
    }
  }

  async checkOpenRouter() {
    const start = Date.now();
    try {
      const providerRegistry = require('./providers/provider-registry');
      const key = providerRegistry.nextKey('openrouter');
      if (!key) return { ok: true, latencyMs: 0, data: null };

      const https = require('https');
      return new Promise(resolve => {
        const req = https.request({
          hostname: 'openrouter.ai',
          port: 443,
          path: '/api/v1/auth/key',
          method: 'GET',
          headers: { 'Authorization': `Bearer ${key.key}` },
          timeout: 5000,
          agent: pool.httpsAgent,
        }, res => {
          const latency = Date.now() - start;
          resolve({ ok: res.statusCode === 200, latencyMs: latency, error: res.statusCode !== 200 ? `HTTP ${res.statusCode}` : null });
        });
        req.on('error', e => resolve({ ok: false, latencyMs: Date.now() - start, error: e.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, latencyMs: Date.now() - start, error: 'Timeout' }); });
        req.end();
      });
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - start, error: e.message };
    }
  }

  async checkOllama() {
    const start = Date.now();
    try {
      const http = require('http');
      return new Promise(resolve => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: 11434,
          path: '/api/tags',
          method: 'GET',
          timeout: 2000,
          agent: pool.httpAgent,
        }, res => {
          const latency = Date.now() - start;
          resolve({ ok: res.statusCode === 200, latencyMs: latency, error: res.statusCode !== 200 ? `HTTP ${res.statusCode}` : null });
        });
        req.on('error', () => resolve({ ok: false, latencyMs: Date.now() - start, error: 'Ollama offline' }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, latencyMs: Date.now() - start, error: 'Timeout' }); });
        req.end();
      });
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - start, error: e.message };
    }
  }

  // Generic health check for OpenAI-compatible premium providers (Groq/Gemini/HF):
  // a cheap GET /models with the key.
  async checkOpenAICompat(providerName) {
    const start = Date.now();
    try {
      const providerRegistry = require('./providers/provider-registry');
      const key = providerRegistry.nextKey(providerName);
      if (!key) return { ok: false, latencyMs: 0, error: `No ${providerName} key` };
      const cfg = this.providers[providerName].health;
      const https = require('https');
      return new Promise(resolve => {
        const req = https.request({
          hostname: cfg.hostname, port: 443, path: cfg.path, method: 'GET',
          headers: { 'Authorization': `Bearer ${key.key}` }, timeout: 5000,
          agent: pool.httpsAgent,
        }, res => {
          res.on('data', () => {});
          res.on('end', () => {
            const code = res.statusCode;
            resolve({
              ok: code >= 200 && code < 300,
              latencyMs: Date.now() - start,
              // 401/403 is a real verdict about the key. 404/405 means this provider has
              // no models endpoint, which says nothing about whether it can serve a
              // completion — the caller must not read it as degraded.
              authFailed: code === 401 || code === 403,
              probeUnsupported: code === 404 || code === 405 || code === 501,
              statusCode: code,
              error: code < 300 ? null : `HTTP ${code}`,
            });
          });
        });
        req.on('error', e => resolve({ ok: false, latencyMs: Date.now() - start, error: e.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, latencyMs: Date.now() - start, error: 'Timeout' }); });
        req.end();
      });
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - start, error: e.message };
    }
  }

  classifyTask(mode, prompt) {
    const lower = (typeof prompt === 'string' ? prompt : JSON.stringify(prompt) || '').toLowerCase();

    // ── Vision adapter: detect image content in messages ──
    const hasImage = lower.includes('data:image/')
      || lower.includes('"type":"image_url"')
      || lower.includes('"type": "image_url"');
    if (hasImage) {
      return { role: 'vision', tier: 2, label: 'vision-adapter', requiredCap: 'vision' };
    }

    if (mode === 'build') return { role: 'coder', tier: 1, label: 'code' };
    if (mode === 'plan') return { role: 'orchestrator', tier: 2, label: 'plan' };
    if (mode === 'swarm') return { role: 'auto', tier: 0, label: 'swarm' };

    if (lower.includes('code') || lower.includes('implement') || lower.includes('write') || lower.includes('function') || lower.includes('class')) {
      return { role: 'coder', tier: 1, label: 'code' };
    }
    if (lower.includes('plan') || lower.includes('architect') || lower.includes('design') || lower.includes('system')) {
      return { role: 'orchestrator', tier: 2, label: 'plan' };
    }
    if (lower.includes('algorithm') || lower.includes('math') || lower.includes('reason') || lower.includes('explain')) {
      return { role: 'reasoning', tier: 1, label: 'reasoning' };
    }

    return { role: 'general', tier: 0, label: 'general' };
  }

  /**
   * Pick a route for a request.
   * `opts.strategy` overrides the configured strategy for this call only (the
   * x-routing-strategy header), and `opts.exclude` holds providers already tried during
   * failover so the engine never hands back the one that just failed.
   */
  selectProvider(mode, prompt, preferredModel, opts = {}) {
    const task = this.classifyTask(mode, prompt);

    if (preferredModel && preferredModel !== 'auto') {
      const pinned = this.routeByModel(preferredModel, task, opts);
      if (pinned) return pinned;
    }

    return this.routeByTask(task, opts);
  }

  /**
   * Honour an explicitly requested model. Falls through to task routing when the model
   * is unknown, its provider has no keys, or the pair is currently locked out — a pinned
   * model that is 404ing should not pin the request to a dead end.
   */
  routeByModel(model, task, opts = {}) {
    const exclude = new Set(opts.exclude || []);
    for (const [providerName, provider] of Object.entries(this.providers)) {
      if (exclude.has(providerName)) continue;
      if (!this._providerHasKeys(providerName)) continue;   // skip keyless providers
      if (breaker.state(providerName) === 'open') continue;
      for (const [modelName, info] of Object.entries(provider.models)) {
        if (model === modelName || model.endsWith(modelName.split('/').pop())) {
          if (lockout.isLocked(providerName, model)) {
            logger.info('Pinned model is locked out, falling back to task routing', {
              provider: providerName, model, forSec: Math.round(lockout.remainingMs(providerName, model) / 1000),
            });
            return null;
          }
          const route = this._selectKey(providerName, provider, task);
          if (route) {
            route.model = model;                            // honor the requested model
            route.decision = {
              strategy: 'pinned', provider: providerName, model, score: 1,
              rationale: 'explicit model requested', candidates: [], rejected: [],
            };
            engine.noteDecision(route.decision);
            return route;
          }
        }
      }
    }

    return null;
  }

  _providerHasKeys(providerName) {
    const providerRegistry = require('./providers/provider-registry');
    return providerRegistry.usableCount(providerName) > 0;
  }

  _keyStats(providerName) {
    const providerRegistry = require('./providers/provider-registry');
    const accts = providerRegistry.accounts[providerName] || [];
    const usable = providerRegistry.usableCount(providerName);
    return { total: accts.length, usable: usable, cooling: accts.length - usable };
  }

  /** Everything the scorer needs about the machine, gathered once per selection. */
  _runtimeContext() {
    const macRuntime = require('./runtime/mac-runtime');
    const preferRemote = macRuntime.shouldPreferRemote();
    const c = macRuntime.concurrency();
    const localBlocked = c.local === 0;
    return {
      preferRemote,
      localBlocked,
      localReason: localBlocked
        ? `local generation suspended (pressure=${c.pressure}, load=${c.load})`
        : null,
      pressure: c.pressure,
      thermal: c.thermal,
      load: c.load,
    };
  }

  routeByTask(task, opts = {}) {
    const rateLimiter = require('./rate-limiter');
    const providerRegistry = require('./providers/provider-registry');
    const exclude = new Set(opts.exclude || []);
    const runtime = this._runtimeContext();

    const scoreAll = (relaxed) => Object.entries(this.providers)
      .filter(([name]) => !exclude.has(name))
      .filter(([, provider]) => {
        // If the task requires a capability, skip providers that lack it
        if (task.requiredCap && provider.capabilities) {
          return provider.capabilities[task.requiredCap] !== false;
        }
        return true;
      })
      .map(([name, provider]) => engine.score(name, {
        task,
        runtime,
        relaxed,
        models: Object.keys(provider.models || {}),
        providerMeta: {
          status: provider.status,
          latencyMs: provider.latencyMs,
          rolesServed: [...new Set(Object.values(provider.models || {}).map(m => m.role))],
        },
        keyStats: this._keyStats(name),
        quota: providerRegistry.getDailyBudget(name),
        rateHeadroom: rateLimiter.headroom(name),
      }));

    const scored = scoreAll(false);
    let decision = engine.select(scored, opts.strategy, { task });

    if (!decision) {
      // Nothing passed the gates. Before giving up, clear the soft state we own — per-key
      // cooldowns and the failure counters — and re-score with the health gate relaxed to
      // a penalty. Circuit breakers and per-model lockouts are deliberately NOT cleared:
      // those are upstream verdicts we just observed, and stampeding back into them is
      // exactly how the old failover storms started.
      logger.warn('No eligible provider — clearing cooldowns and re-scoring relaxed', {
        rejected: scored.map(s => `${s.provider}:${s.reason}`).join(', '),
      });
      Object.values(this.providers).forEach(p => { p.consecutiveFailures = 0; });

      decision = engine.select(scoreAll(true), opts.strategy, { task });
      if (!decision) return null;
      decision.rationale += ' (relaxed: no provider passed the health gate)';
    }

    const providerName = decision.provider;
    const route = this._selectKey(providerName, this.providers[providerName], task);
    if (!route) return null;

    decision.model = route.model;
    decision.task = task.label;
    route.decision = decision;
    engine.noteDecision(decision);
    return route;
  }

  /**
   * Report the outcome of a real call. Single entry point for every resilience layer —
   * the breaker, the per-model lockout, the latency EWMA and the sticky path all update
   * together, so there is no way to record a failure in one and forget another.
   */
  recordResult(providerName, model, result = {}) {
    engine.recordResult(providerName, model, result);
    const p = this.providers[providerName];
    if (!p) return;
    if (result.ok) {
      p.consecutiveFailures = 0;
      if (result.latencyMs) p.latencyMs = result.latencyMs;
    } else {
      this.recordFailure(providerName);
    }
  }

  _selectKey(providerName, provider, task) {
    const providerRegistry = require('./providers/provider-registry');
    const selected = providerRegistry.nextKey(providerName);

    if (!selected) return null;

    const modelMap = provider.models || {};
    const allModels = Object.keys(modelMap);
    // Never hand back a model this provider has just told us it cannot serve. If every
    // model is locked we fall back to the full list rather than returning nothing — the
    // caller's failover is a better place to give up than here.
    const routable = lockout.usable(providerName, allModels);
    const modelKeys = routable.length ? routable : allModels;

    const matchedModel = modelKeys.find(m => modelMap[m].role === task.role)
      || modelKeys.find(m => modelMap[m].role === 'general')
      || modelKeys[0];

    return {
      keyObj: selected,
      model: matchedModel || selected.recommendedModel || `${providerName}/default`,
      providerName: selected.provider || providerName,
      task,
    };
  }

  getProviderStatus() {
    const statuses = {};
    for (const [name, provider] of Object.entries(this.providers)) {
      statuses[name] = {
        status: provider.status,
        latencyMs: provider.latencyMs,
        consecutiveFailures: provider.consecutiveFailures,
        lastError: provider.lastError,
        models: Object.keys(provider.models),
      };
    }
    return statuses;
  }

  /**
   * Hostnames worth opening a connection to before the first request. Only providers
   * that actually have a key — warming a provider we can never call is a wasted request.
   */
  warmableHosts() {
    const hosts = [];
    for (const [name, provider] of Object.entries(this.providers)) {
      if (!provider.baseUrl || provider.baseUrl === 'subprocess') continue;
      if (!this._providerHasKeys(name)) continue;
      try {
        const url = new URL(provider.baseUrl);
        if (url.protocol !== 'https:') continue;   // local Ollama needs no handshake
        hosts.push(url.hostname);
      } catch (e) { /* malformed baseUrl — nothing to warm */ }
    }
    return [...new Set(hosts)];
  }

  getRouteStats() {
    return {
      providers: this.getProviderStatus(),
      failureHistory: Object.fromEntries(
        Object.entries(this.failureHistory).map(([k, v]) => [k, v.length])
      ),
      routing: engine.stats(),
      catalog: catalog.all(),
    };
  }
}

module.exports = new ProviderRouter();

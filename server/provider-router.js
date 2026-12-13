const http = require('http');
const https = require('https');
const logger = require('./logger');
const engine = require('./routing/engine');
const lockout = require('./routing/model-lockout');
const breaker = require('./routing/circuit-breaker');
const catalog = require('./routing/catalog');
const pool = require('./net/pool');
const settings = require('./settings');
const endpoints = require('./providers/endpoints');
const modelCatalog = require('./providers/model-catalog');
const registry = require('./providers/provider-registry');
const taskProfile = require('./routing/task-profile');
const modelFit = require('./routing/model-fit');

// What a provider can take beyond text. Only used to keep image-bearing requests away
// from providers that would reject them.
const CAPABILITIES = {
  gemini: { vision: true }, openrouter: { vision: true }, ollama: { vision: true },
  openai: { vision: true }, claude: { vision: true }, xai: { vision: true },
};

const FAILURE_WINDOW_MS = 300000;
const LOCAL_PROBE_MS = 60000;

class ProviderRouter {
  constructor() {
    registry.ensureLoaded();
    this.providers = {};
    for (const name of endpoints.list()) {
      const ep = endpoints.get(name);
      this.providers[name] = {
        name: ep.name,
        capabilities: CAPABILITIES[name] || { vision: false },
        status: 'unknown', latencyMs: 0, lastError: null, consecutiveFailures: 0,
      };
    }
    this.failureHistory = Object.fromEntries(Object.keys(this.providers).map((n) => [n, []]));
    this._lastProbe = {};
    // Provider health does not change minute to minute and every remote probe is a real
    // request, so remote providers are probed on the slow cadence from Settings; the
    // local Ollama check is free and runs every minute.
    Object.defineProperty(this, 'DEEP_PROBE_MS', { get: () => settings.get('network.deepProbeMs') });
    this._timer = null;
  }

  /** Model ids this provider can serve right now, best first. */
  modelsOf(name) { return modelCatalog.ids(name); }

  startHealthCheck() {
    if (this._timer) return;
    this.checkAllProviders();
    this._timer = setInterval(() => this.checkAllProviders(), LOCAL_PROBE_MS);
    this._timer.unref();
  }

  async checkAllProviders() {
    const now = Date.now();
    const jobs = [];
    for (const name of Object.keys(this.providers)) {
      const ep = endpoints.get(name);
      const p = this.providers[name];
      if (ep.subprocess) {
        // Claude Code has no endpoint to probe: the CLI being installed plus a logged-in
        // config dir is the best signal there is.
        const cli = require('./providers/claude-code-adapter').isClaudeAvailable();
        p.status = cli && registry.totalCount(name) ? 'healthy' : 'down';
        p.lastError = cli ? null : 'claude CLI not found on PATH';
        continue;
      }
      if (ep.local) { jobs.push(this._probeOllama()); continue; }
      if (!registry.totalCount(name)) { p.status = 'down'; p.lastError = 'no keys'; continue; }
      if (p.status === 'unknown') p.status = 'healthy';   // optimistic until probed
      if (now - (this._lastProbe[name] || 0) < this.DEEP_PROBE_MS) continue;
      this._lastProbe[name] = now;
      jobs.push(this._probeRemote(name, ep));
    }
    await Promise.allSettled(jobs);
    logger.info('Provider health check', {
      providers: Object.entries(this.providers)
        .filter(([n]) => registry.totalCount(n) || this.providers[n].status !== 'down')
        .map(([k, v]) => `${k}=${v.status}`).join(', '),
    });
  }

  /** Authenticated GET on the models (or health) endpoint — no completion quota spent. */
  _probeRemote(name, ep) {
    const acct = registry.peekKey(name);
    const p = this.providers[name];
    if (!acct) { p.status = 'degraded'; p.lastError = 'every account is cooling down'; return Promise.resolve(); }
    const start = Date.now();
    return new Promise((resolve) => {
      const req = https.request({
        hostname: ep.host, port: 443, path: ep.keyPath || ep.modelsPath || ep.healthPath || '/', method: 'GET',
        headers: { Authorization: `Bearer ${acct.key}` }, timeout: 6000, agent: pool.httpsAgent,
      }, (res) => {
        res.resume();
        res.on('end', () => {
          const code = res.statusCode;
          p.latencyMs = Date.now() - start;
          if (code >= 200 && code < 300) {
            p.status = 'healthy'; p.lastError = null; p.consecutiveFailures = 0;
          } else if (code === 401 || code === 403) {
            // A verdict on this key, not on the provider: disable it and let the next one try.
            registry.report(name, acct.id, false, code);
            p.status = registry.usableCount(name) ? 'healthy' : 'down';
            p.lastError = `key ${acct.id} rejected (HTTP ${code})`;
          } else if (code === 404 || code === 405 || code === 501) {
            p.status = 'healthy'; p.lastError = null;   // no listing endpoint — says nothing about chat
          } else {
            p.status = 'degraded'; p.lastError = `HTTP ${code}`; this.recordFailure(name);
          }
          resolve();
        });
      });
      req.on('error', (e) => { p.status = 'degraded'; p.lastError = e.message; this.recordFailure(name); resolve(); });
      req.on('timeout', () => req.destroy(new Error('probe timeout')));
      req.end();
    });
  }

  _probeOllama() {
    const p = this.providers.ollama;
    const start = Date.now();
    return new Promise((resolve) => {
      const req = http.request({ hostname: '127.0.0.1', port: 11434, path: '/api/tags', method: 'GET', timeout: 2000, agent: pool.httpAgent }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let names = [];
          try { names = (JSON.parse(body).models || []).map((m) => m.name); } catch (e) { /* not ollama */ }
          modelCatalog.setOllamaModels(names);
          p.latencyMs = Date.now() - start;
          p.status = res.statusCode === 200 && names.length ? 'healthy' : 'degraded';
          p.lastError = names.length ? null : 'no local models installed';
          resolve();
        });
      });
      // An offline Ollama refuses in ~1ms; that must read as unavailable, not as fast.
      req.on('error', () => { modelCatalog.setOllamaModels([]); p.status = 'degraded'; p.lastError = 'Ollama is not running'; resolve(); });
      req.on('timeout', () => req.destroy());
      req.end();
    });
  }

  recordFailure(provider) {
    const now = Date.now();
    if (!this.failureHistory[provider]) this.failureHistory[provider] = [];
    this.failureHistory[provider].push(now);
    if (this.providers[provider]) this.providers[provider].consecutiveFailures++;
    this.failureHistory[provider] = this.failureHistory[provider].filter((t) => now - t < FAILURE_WINDOW_MS);
  }

  /** What kind of work the request is and how hard (see routing/task-profile.js). */
  classifyTask(mode, prompt) {
    return taskProfile.profile(mode, prompt);
  }

  /**
   * Pick a route for a request.
   *   preferredModel  'auto', or a model the user chose ("groq::openai/gpt-oss-120b")
   *   opts.strategy   per-request strategy override (x-routing-strategy)
   *   opts.exclude    providers already tried during failover
   *   opts.excludeModels  "provider:model" pairs already tried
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
   * Honour an explicitly chosen model. Falls through (null) when it is unknown, keyless,
   * locked out or already tried — a pinned model that is failing should not pin the
   * request to a dead end.
   */
  routeByModel(spec, task, opts = {}) {
    const r = modelCatalog.resolve(spec);
    if (!r) return null;
    const tried = new Set(opts.excludeModels || []);
    if ((opts.exclude || []).includes(r.provider) || tried.has(`${r.provider}:${r.model}`)) return null;
    if (!registry.usableCount(r.provider) || breaker.state(r.provider) === 'open') return null;
    if (lockout.isLocked(r.provider, r.model)) {
      logger.info('Pinned model is locked out, falling back to task routing', {
        provider: r.provider, model: r.model, forSec: Math.round(lockout.remainingMs(r.provider, r.model) / 1000),
      });
      return null;
    }
    const keyObj = registry.nextKey(r.provider);
    if (!keyObj) return null;
    // Half-open admits exactly one trial request; everyone else keeps away until it reports.
    if (!breaker.canAttempt(r.provider)) return null;
    const decision = {
      strategy: 'pinned', provider: r.provider, model: r.model, score: 1,
      rationale: 'model chosen explicitly', candidates: [], rejected: [],
    };
    engine.noteDecision(decision);
    return { keyObj, providerName: r.provider, model: r.model, task, decision };
  }

  _keyStats(name) {
    return { total: registry.totalCount(name), usable: registry.usableCount(name), cooling: registry.totalCount(name) - registry.usableCount(name) };
  }

  _runtimeContext() {
    const macRuntime = require('./runtime/mac-runtime');
    const c = macRuntime.concurrency();
    const localBlocked = c.local === 0;
    return {
      preferRemote: macRuntime.shouldPreferRemote(),
      localBlocked,
      localReason: localBlocked ? `local generation suspended (pressure=${c.pressure}, load=${c.load})` : null,
      pressure: c.pressure, thermal: c.thermal, load: c.load,
    };
  }

  _candidateModels(name, opts = {}) {
    const tried = new Set(opts.excludeModels || []);
    return this.modelsOf(name).filter((m) => !tried.has(`${name}:${m}`));
  }

  /**
   * Ranked (provider, model) pairs for a task across every eligible provider, best fit
   * first, without logging a decision. The multi-agent pipeline uses this so each agent
   * role gets the model that suits its job, through the same gates as a chat request.
   */
  rankForTask(task, opts = {}) {
    let pool = this._scoreProviders(task, opts, false);
    if (!pool.some((s) => s.eligible)) pool = this._scoreProviders(task, opts, true);
    return this._rankModels(pool.filter((s) => s.eligible), task, opts);
  }

  routeByTask(task, opts = {}) {
    const scoreAll = (relaxed) => this._scoreProviders(task, opts, relaxed);
    let pool = scoreAll(false);
    let decision = engine.select(pool, opts.strategy, { task });
    let relaxed = false;
    if (!decision) {
      // Nothing passed the gates. Re-score with the health gate relaxed to a penalty —
      // but never clear breakers or lockouts: those are upstream verdicts we just observed,
      // and stampeding back into them is how failover storms start.
      logger.warn('No eligible provider — re-scoring relaxed', {
        rejected: pool.map((s) => `${s.provider}:${s.reason}`).join(', '),
      });
      pool = scoreAll(true);
      decision = engine.select(pool, opts.strategy, { task });
      if (!decision) return null;
      relaxed = true;
    }
    return this._finishRoute(decision, pool, relaxed, task, opts);
  }

  /** Score every provider for a task (gates + composite), honouring exclusions. */
  _scoreProviders(task, opts = {}, relaxed = false) {
    const rateLimiter = require('./rate-limiter');
    const exclude = new Set(opts.exclude || []);
    const runtime = this._runtimeContext();

    return Object.entries(this.providers)
      .filter(([name]) => !exclude.has(name))
      .filter(([name]) => endpoints.get(name).autoRoute !== false || opts.includeAgents)
      .filter(([, p]) => !task.requiredCap || p.capabilities[task.requiredCap])
      .map(([name, p]) => {
        const models = this._candidateModels(name, opts);
        const scored = engine.score(name, {
          task, runtime, relaxed, models,
          providerMeta: {
            status: p.status, latencyMs: p.latencyMs,
            rolesServed: [...new Set(modelCatalog.models(name).map((m) => m.role))],
          },
          keyStats: this._keyStats(name),
          quota: registry.getDailyBudget(name),
          rateHeadroom: rateLimiter.headroom(name),
        });
        // Every model on this provider already tried this request: nothing left here.
        if (!models.length && modelCatalog.ids(name).length && scored.eligible) {
          return { ...scored, total: 0, eligible: false, reason: 'every model already tried' };
        }
        return scored;
      });
  }

  /** Turn the engine's provider decision into a route with a model and a key. */
  _finishRoute(decision, pool, relaxed, task, opts = {}) {
    // `auto` is model-first: every model on every eligible provider competes on how well
    // it fits this task, with the provider's live score as its reliability. The other
    // strategies are deliberate provider policies (cost, latency, local-first…), so they
    // keep their provider and only the model on it is chosen by fit.
    if (decision.strategy === 'auto') {
      const ranked = this._rankModels(pool.filter((s) => s.eligible), task, opts);
      if (ranked.length) {
        const best = ranked[0];
        decision.provider = best.provider;
        decision.model = best.model;
        decision.score = best.total;
        decision.rationale = modelFit.rationale(task, best.provider, best.model, best);
        decision.factors = (pool.find((s) => s.provider === best.provider) || {}).factors || decision.factors;
        decision.models = ranked.slice(0, 5).map((r) => ({ provider: r.provider, model: r.model, score: r.total, quality: r.quality }));
      }
    }
    if (relaxed) decision.rationale += ' (relaxed: no provider passed the health gate)';

    const route = this._selectKey(decision.provider, task, opts, decision.model);
    if (!route) return null;
    if (!breaker.canAttempt(decision.provider)) {
      // A half-open provider already has its one trial request in flight: go elsewhere.
      return this.routeByTask(task, { ...opts, exclude: [...(opts.exclude || []), decision.provider] });
    }
    decision.model = route.model;
    decision.task = task.label;
    decision.difficulty = task.difficultyName;
    route.decision = decision;
    engine.noteDecision(decision);
    return route;
  }

  /** Models a provider can still serve for this request: not tried, not locked (unless all are), and fitting the context. */
  _modelPool(name, opts = {}) {
    const all = this._candidateModels(name, opts);
    const routable = lockout.usable(name, all);
    const ids = routable.length ? routable : all;
    const models = modelCatalog.models(name).filter((m) => ids.includes(m.id));
    const fitting = models.filter((m) => modelFit.fitsContext(m, opts.promptTokens, opts.maxTokens));
    return fitting.length ? fitting : models;
  }

  /** Every (provider, model) pair across the eligible providers, best fit first. */
  _rankModels(eligible, task, opts = {}) {
    const rows = [];
    for (const s of eligible) {
      for (const m of this._modelPool(s.provider, opts)) {
        const fit = modelFit.score(s.provider, m, task, s.total);
        rows.push({ provider: s.provider, model: m.id, ...fit });
      }
    }
    return rows.sort((a, b) => b.total - a.total);
  }

  /**
   * A key plus a model this provider can serve for the task, skipping locked or tried
   * models. `preferred` is the model the ranking already chose; otherwise the provider's
   * models are ranked by fit.
   */
  _selectKey(name, task, opts = {}, preferred = null) {
    const keyObj = registry.nextKey(name);
    if (!keyObj) return null;
    const models = this._modelPool(name, opts);
    let pick = preferred && models.find((m) => m.id === preferred);
    if (!pick) {
      pick = [...models].sort((a, b) => modelFit.score(name, b, task).total - modelFit.score(name, a, task).total)[0];
    }
    if (!pick) return null;
    return { keyObj, model: pick.id, providerName: name, task };
  }

  /** Same provider, a different model — used when a failure was about the model, not the provider. */
  routeOnProvider(name, task, opts = {}) {
    if (breaker.state(name) === 'open') return null;
    const route = this._selectKey(name, task, opts);
    if (!route || lockout.isLocked(name, route.model)) return null;
    if (!breaker.canAttempt(name)) return null;
    route.decision = {
      strategy: 'failover', provider: name, model: route.model, score: 0,
      rationale: 'previous model rejected — next model on the same provider', candidates: [], rejected: [],
    };
    return route;
  }

  recordResult(providerName, model, result = {}) {
    engine.recordResult(providerName, model, result);
    const p = this.providers[providerName];
    if (!p) return;
    if (result.ok) {
      p.consecutiveFailures = 0;
      if (result.latencyMs) p.latencyMs = result.latencyMs;
      if (p.status === 'degraded') p.status = 'healthy';
    } else if (result.scope !== 'model') {
      this.recordFailure(providerName);
    }
  }

  getProviderStatus() {
    const statuses = {};
    for (const [name, p] of Object.entries(this.providers)) {
      statuses[name] = {
        name: p.name,
        status: p.status,
        latencyMs: p.latencyMs,
        consecutiveFailures: p.consecutiveFailures,
        lastError: p.lastError,
        keys: registry.totalCount(name),
        usableKeys: registry.usableCount(name),
        autoRoute: endpoints.get(name).autoRoute !== false,
        keyUrl: endpoints.get(name).keyUrl || null,
        models: modelCatalog.models(name).map((m) => ({
          id: m.id, role: m.role, live: m.live, locked: lockout.isLocked(name, m.id),
        })),
      };
    }
    return statuses;
  }

  warmableHosts() {
    return [...new Set(endpoints.list()
      .filter((n) => registry.totalCount(n) && !endpoints.get(n).subprocess && !endpoints.get(n).local)
      .map((n) => endpoints.get(n).host))];
  }

  getRouteStats() {
    return {
      providers: this.getProviderStatus(),
      failureHistory: Object.fromEntries(Object.entries(this.failureHistory).map(([k, v]) => [k, v.length])),
      routing: engine.stats(),
      catalog: catalog.all(),
    };
  }
}

module.exports = new ProviderRouter();

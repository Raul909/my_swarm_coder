'use strict';

// ─── Ollama residency governor ───────────────────────────────────────────────
// Local inference is the fallback that makes this app useful when every cloud key is
// spent — so it has to actually work on a 16GB Mac, not just exist. It is also, by a
// wide margin, the hottest and most memory-hungry thing the app can do.
//
// The problem this solves: mac-runtime already computes eviction advice, and nothing
// ever acted on it. `getOllamaAdvice()` was reported through /api/runtime and otherwise
// ignored, so under pressure the app would decline to *route* to Ollama while leaving
// several multi-GB models resident in unified memory — the worst of both worlds. It
// stopped using the memory it was still holding.
//
// Ollama's own defaults make this worse on Apple Silicon. OLLAMA_MAX_LOADED_MODELS
// defaults to 3, and every OLLAMA_NUM_PARALLEL slot carries its own KV cache. Three
// resident models plus their caches does not fit alongside the OS, a browser and Node in
// 16GB, and what happens instead is sustained compressor churn and swap — exactly the
// "app heats the machine up" failure mode.
//
// So: evict for real, on the pressure transition rather than on a poll, and report the
// host environment this machine should be running Ollama with (which we cannot set for
// an already-running `ollama serve`, but the user can).

const http = require('http');
const logger = require('../logger');
const settings = require('../settings');

const HOST = process.env.OLLAMA_HOST_ADDR || '127.0.0.1';
const PORT = parseInt(process.env.OLLAMA_PORT, 10) || 11434;
const BYTES_PER_GB = 1073741824;

// Keep-alive pool: eviction happens in bursts (one call per resident model) and we do
// not want a fresh connection for each.
const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 4 });

function request(method, path, body, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: HOST, port: PORT, path, method, agent, timeout: timeoutMs,
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {},
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ ok: res.statusCode < 400, status: res.statusCode, body: data ? JSON.parse(data) : null }); }
        catch (e) { resolve({ ok: false, status: res.statusCode, body: null, error: e.message }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, status: 0, body: null, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, body: null, error: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

class OllamaGovernor {
  constructor(opts = {}) {
    // Injectable so the behaviour can be tested without a running Ollama.
    this._request = opts.request || request;
    this._runtime = opts.runtime || null;
    // Injectable for tests; otherwise user-owned via Settings → Local models.
    this._enabledOverride = opts.enabled;
    this._lastEnforceAt = 0;
    this._evictions = [];       // recent evictions, for reporting
    this._bound = false;
    this.MIN_ENFORCE_GAP_MS = 5000;
  }

  get enabled() {
    return this._enabledOverride != null ? this._enabledOverride : settings.get('local.governorEnabled');
  }

  set enabled(v) { this._enabledOverride = v; }

  _mac() {
    if (!this._runtime) this._runtime = require('./mac-runtime');
    return this._runtime;
  }

  /**
   * Attach to the governor's pressure transitions. Eviction is driven by the *change*,
   * not by a poll — there is no point re-deciding every 5s when nothing moved, and
   * reacting on the edge means we free memory as the machine tips rather than after it
   * has already started swapping.
   */
  attach() {
    if (this._bound || !this.enabled) return this;
    const mac = this._mac();
    mac.on('change', (event, state) => {
      if (state.pressure === 'normal' && state.load !== 'saturated') return;
      this.enforce(`pressure=${state.pressure} load=${state.load}`).catch(() => {});
    });
    this._bound = true;
    logger.info('Ollama residency governor attached', { host: `${HOST}:${PORT}` });
    return this;
  }

  /** Models currently resident, with their real footprint. */
  async loaded() {
    const res = await this._request('GET', '/api/ps');
    if (!res.ok || !res.body) return { reachable: false, models: [] };
    const models = (res.body.models || []).map(m => ({
      name: m.name || m.model,
      sizeGb: (m.size || 0) / BYTES_PER_GB,
      vramGb: (m.size_vram || 0) / BYTES_PER_GB,
      expiresAt: m.expires_at || null,
    }));
    return { reachable: true, models };
  }

  /** Everything installed, so we can tell whether a model would fit before loading it. */
  async installed() {
    const res = await this._request('GET', '/api/tags');
    if (!res.ok || !res.body) return { reachable: false, models: [] };
    return {
      reachable: true,
      models: (res.body.models || []).map(m => ({ name: m.name, sizeGb: (m.size || 0) / BYTES_PER_GB })),
    };
  }

  /**
   * Unload a model now. `keep_alive: 0` on a generate call with no prompt is Ollama's
   * documented way to drop a model from memory immediately rather than waiting out the
   * five-minute default.
   */
  async evict(model, reason = 'pressure') {
    if (!model) return false;
    const res = await this._request('POST', '/api/generate', { model, keep_alive: 0 }, 10000);
    const ok = res.ok || res.status === 200;
    this._evictions.unshift({ model, reason, at: Date.now(), ok });
    if (this._evictions.length > 20) this._evictions.length = 20;
    if (ok) logger.warn('Evicted local model', { model, reason });
    else logger.warn('Model eviction failed', { model, reason, error: res.error || `HTTP ${res.status}` });
    return ok;
  }

  /**
   * Apply mac-runtime's advice for real. Returns what it did, so the caller (and the
   * API) can see that the advice had consequences rather than being decorative.
   */
  async enforce(reason = 'manual') {
    if (!this.enabled) return { skipped: 'governor disabled' };
    const now = Date.now();
    if (now - this._lastEnforceAt < this.MIN_ENFORCE_GAP_MS) return { skipped: 'debounced' };
    this._lastEnforceAt = now;

    const { reachable, models } = await this.loaded();
    if (!reachable) return { skipped: 'ollama not reachable' };
    if (!models.length) return { evicted: [], kept: [], reason, note: 'nothing resident' };

    const mac = this._mac();
    const advice = mac.getOllamaAdvice(models.map(m => m.name));

    let targets = [];
    if (advice.action === 'evict_all') targets = models.map(m => m.name);
    else if (advice.action === 'evict_some') targets = advice.evict || [];

    // Independent of pressure: never hold more models than the machine can serve at once.
    // Largest first — evicting one 7B model frees more than three small ones.
    const overBudget = models.length - Math.max(1, advice.maxConcurrent || 1);
    if (targets.length === 0 && overBudget > 0) {
      targets = [...models].sort((a, b) => b.sizeGb - a.sizeGb).slice(0, overBudget).map(m => m.name);
    }

    const evicted = [];
    for (const name of targets) {
      if (await this.evict(name, reason)) evicted.push(name);
    }

    const freedGb = models.filter(m => evicted.includes(m.name)).reduce((s, m) => s + m.sizeGb, 0);
    if (evicted.length) {
      logger.warn('Local model residency enforced', {
        reason, action: advice.action, evicted: evicted.join(', '),
        freedGb: Number(freedGb.toFixed(1)),
      });
    }
    return {
      reason,
      action: advice.action,
      evicted,
      kept: models.map(m => m.name).filter(n => !evicted.includes(n)),
      freedGb: Number(freedGb.toFixed(2)),
    };
  }

  /**
   * Can we afford to load this model right now? Checks the model's real size against the
   * governor's budget instead of guessing from the name — a "7b" tag says nothing about
   * quantization, and the difference between q4 and f16 is several gigabytes.
   */
  async canServe(modelName) {
    const mac = this._mac();
    const [{ models: onDisk }, { models: resident }] = await Promise.all([this.installed(), this.loaded()]);

    if (resident.some(m => m.name === modelName || m.name.startsWith(`${modelName}:`))) {
      return { ok: true, reason: 'already resident', sizeGb: 0 };
    }
    const entry = onDisk.find(m => m.name === modelName || m.name.startsWith(`${modelName}:`));
    if (!entry) return { ok: false, reason: `model "${modelName}" is not installed` };

    const verdict = mac.canLoadModel(entry.sizeGb);
    return { ok: verdict.ok, reason: verdict.reason, sizeGb: Number(entry.sizeGb.toFixed(2)) };
  }

  /**
   * The environment this machine should be running `ollama serve` with. We cannot set
   * these for a server that is already up — they are read at startup — so they are
   * surfaced through /api/runtime for the user to apply.
   */
  recommendedEnv() {
    const mac = this._mac();
    const totalGb = mac.totalGb;
    const tight = totalGb <= 18;
    return {
      // Default is 3. On 16GB that is three resident models plus KV caches, which does
      // not fit alongside the OS, a browser and Node.
      OLLAMA_MAX_LOADED_MODELS: String(settings.get('local.maxLoadedModels')),
      // Each parallel slot carries its own KV cache, so this multiplies memory per model.
      OLLAMA_NUM_PARALLEL: '1',
      // Default 5m. Shorter means a model used once stops occupying unified memory while
      // you read the answer it produced.
      OLLAMA_KEEP_ALIVE: tight ? '2m' : '5m',
      // Halves KV cache memory for a negligible quality cost; needs flash attention on.
      OLLAMA_FLASH_ATTENTION: '1',
      OLLAMA_KV_CACHE_TYPE: 'q8_0',
    };
  }

  /** Shell the user can paste to restart Ollama with the recommended settings. */
  recommendedCommand() {
    const env = this.recommendedEnv();
    const assignments = Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' \\\n  ');
    return `# stop the running server first, then:\n${assignments} \\\n  ollama serve`;
  }

  stats() {
    return {
      enabled: this.enabled,
      attached: this._bound,
      host: `${HOST}:${PORT}`,
      recentEvictions: this._evictions.slice(0, 10),
      recommendedEnv: this.recommendedEnv(),
    };
  }
}

module.exports = new OllamaGovernor();
module.exports.OllamaGovernor = OllamaGovernor;

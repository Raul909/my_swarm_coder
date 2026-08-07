const https = require('https');
const http = require('http');
const os = require('os');
const logger = require('./logger');

// Total unified memory. On Apple Silicon this is shared CPU+GPU, so a 12B+ local model
// competes with the OS, Node, and the browser and starts swapping. On ≤18GB machines we
// prefer ≤9B local models to keep the fallback responsive.
const RAM_GB = Math.round(os.totalmem() / 1073741824);

/**
 * Tracks NVIDIA NIM health + latency (passively from real calls, plus a light
 * active probe when idle) and decides when to auto-switch the swarm to local
 * Ollama. Ollama reachability is probed too, so we only switch when there's a
 * healthy local fallback to switch TO.
 *
 * NIM status: 'healthy' | 'slow' | 'down'
 *   - down : recent failure rate too high, or active probe failed
 *   - slow : rolling avg latency above threshold (endpoint under heavy load)
 */
class ProviderHealth {
  constructor() {
    this.WINDOW = 8;                 // rolling samples per provider
    this.SLOW_MS = 12000;            // avg latency above this ⇒ "slow"
    this.DOWN_FAIL_RATE = 0.6;       // ≥60% failures ⇒ "down"
    this.PROBE_EVERY_MS = 25000;
    this.PROBE_IDLE_MS = 20000;      // only actively probe if no real sample recently

    this.nim = { samples: [], status: 'healthy', lastSampleAt: 0, avgLatency: 0, failRate: 0 };
    this.ollama = { reachable: false, models: 0, names: [], lastCheck: 0 };
    this._timer = null;
    // Preference order for picking the best local model by role. Prefer models that
    // reliably return content via the OpenAI-compat endpoint (gemma/llama/codellama);
    // some thinking models (e.g. qwen3.5) return empty content, so they rank last.
    this.OLLAMA_PREF = {
      coder:     [/qwen.*cod/i, /codellama/i, /deepseek.*cod/i, /qwen/i, /llama/i, /gemma/i],
      reasoning: [/deepseek/i, /r1/i, /qwq/i, /qwen/i, /llama/i, /gemma/i],
      general:   [/qwen/i, /llama/i, /gemma/i],
    };
  }

  // Parse a parameter-size tag from a model name (":9b", "-70b", "12b") in billions.
  _paramB(name) {
    const m = /(\d+(?:\.\d+)?)\s*b\b/i.exec(name || '');
    return m ? parseFloat(m[1]) : 0;
  }

  /** Best installed Ollama model for a role, RAM-aware for Apple Silicon. */
  bestOllamaModel(role = 'general') {
    const all = this.ollama.names || [];
    if (all.length === 0) return null;
    // On tight unified memory, drop 12B+ models — but keep them as a last resort so the
    // local fallback still works if nothing smaller is installed.
    const fit = RAM_GB <= 18 ? all.filter(n => this._paramB(n) < 12) : all;
    const names = fit.length ? fit : all;
    const prefs = this.OLLAMA_PREF[role] || this.OLLAMA_PREF.general;
    for (const rx of prefs) {
      const hit = names.find(n => rx.test(n));
      if (hit) return hit;
    }
    return names[0];
  }

  /** Record the outcome of a real provider call (from llm-call / streamLLM). */
  record(provider, ok, latencyMs) {
    if (provider !== 'nvidia') return;
    const s = this.nim;
    s.samples.push({ ok: !!ok, latencyMs: latencyMs || 0, at: Date.now() });
    if (s.samples.length > this.WINDOW) s.samples.shift();
    s.lastSampleAt = Date.now();
    this._recompute();
  }

  _recompute() {
    const s = this.nim;
    if (s.samples.length === 0) return;
    const fails = s.samples.filter(x => !x.ok).length;
    const oks = s.samples.filter(x => x.ok);
    s.failRate = fails / s.samples.length;
    s.avgLatency = oks.length ? Math.round(oks.reduce((a, b) => a + b.latencyMs, 0) / oks.length) : 0;

    let status = 'healthy';
    if (s.failRate >= this.DOWN_FAIL_RATE) status = 'down';
    else if (s.avgLatency > this.SLOW_MS) status = 'slow';
    if (status !== s.status) {
      logger.warn('NIM health changed', { from: s.status, to: status, failRate: s.failRate, avgLatency: s.avgLatency });
    }
    s.status = status;
  }

  isNimDegraded() { return this.nim.status !== 'healthy'; }

  /**
   * The provider the swarm should prefer right now. Switches to local Ollama
   * only when NIM is degraded AND Ollama is actually reachable with models.
   */
  preferredProvider() {
    if (this.isNimDegraded() && this.ollama.reachable && this.ollama.models > 0) return 'ollama';
    return 'nvidia';
  }

  getStatus() {
    return {
      nim: { status: this.nim.status, avgLatencyMs: this.nim.avgLatency, failRate: Number(this.nim.failRate.toFixed(2)), samples: this.nim.samples.length },
      ollama: { reachable: this.ollama.reachable, models: this.ollama.models },
      preferred: this.preferredProvider(),
      switched: this.preferredProvider() === 'ollama',
    };
  }

  startMonitor() {
    if (this._timer) return;
    this.probe().catch(() => {});
    this._timer = setInterval(() => this.probe().catch(() => {}), this.PROBE_EVERY_MS);
    if (this._timer.unref) this._timer.unref();
  }

  async probe() {
    await this._probeOllama();
    // Only actively hit NIM when there's been no recent real traffic (avoid noise/cost).
    if (Date.now() - this.nim.lastSampleAt > this.PROBE_IDLE_MS) {
      await this._probeNim();
    }
  }

  _probeOllama() {
    return new Promise((resolve) => {
      // Use 127.0.0.1 (not 'localhost') to avoid Node's IPv6/IPv4 race → AggregateError.
      const checkTags = new Promise(res => {
        const req = http.request({ hostname: '127.0.0.1', port: 11434, path: '/api/tags', method: 'GET', timeout: 3000 }, (resp) => {
          let b = '';
          resp.on('data', c => b += c);
          resp.on('end', () => {
            try { const j = JSON.parse(b); res((j.models || []).map(m => m.name)); }
            catch (e) { res([]); }
          });
        });
        req.on('error', () => res([]));
        req.on('timeout', () => { req.destroy(); res([]); });
        req.end();
      });

      const checkPs = new Promise(res => {
        const req = http.request({ hostname: '127.0.0.1', port: 11434, path: '/api/ps', method: 'GET', timeout: 3000 }, (resp) => {
          let b = '';
          resp.on('data', c => b += c);
          resp.on('end', () => {
            try {
              const j = JSON.parse(b);
              // ps response: { models: [{ name, size, size_vram }] }
              res(j.models || []);
            }
            catch (e) { res([]); }
          });
        });
        req.on('error', () => res([]));
        req.on('timeout', () => { req.destroy(); res([]); });
        req.end();
      });

      Promise.all([checkTags, checkPs]).then(([names, loaded]) => {
        const reachable = names.length > 0 || loaded.length > 0;
        this.ollama = {
          reachable,
          models: names.length,
          names,
          loaded, // currently running in VRAM
          lastCheck: Date.now()
        };
        resolve();
      });
    });
  }

  _probeNim() {
    const keysManager = require('../keys-manager');
    const key = keysManager.keys.find(k => k.provider === 'nvidia' && k.status !== 'error');
    if (!key) { this.record('nvidia', false, 0); return Promise.resolve(); }
    return new Promise((resolve) => {
      const body = JSON.stringify({ model: 'meta/llama-3.1-8b-instruct', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 });
      const t0 = Date.now();
      const req = https.request({
        hostname: 'integrate.api.nvidia.com', port: 443, path: '/v1/chat/completions', method: 'POST', timeout: 15000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Authorization': `Bearer ${key.key}` },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => { this.record('nvidia', res.statusCode === 200, Date.now() - t0); resolve(); });
      });
      req.on('error', () => { this.record('nvidia', false, Date.now() - t0); resolve(); });
      req.on('timeout', () => { req.destroy(); this.record('nvidia', false, Date.now() - t0); resolve(); });
      req.write(body); req.end();
    });
  }
}

module.exports = new ProviderHealth();

const os = require('os');

// ─── Provider health view ────────────────────────────────────────────────────
// This module used to run its own NVIDIA monitor: while idle it sent a real chat
// completion to NIM every 25 seconds, forever — about 3,400 requests a day — against
// meta/llama-3.1-8b-instruct, which reached end-of-life on 2026-08-26 and answers 410.
// One failed sample marked NIM "down" (fail rate 1.0 ≥ 0.6), which silently switched
// auto mode to local Ollama whenever Ollama happened to be running.
//
// Health now has one owner: the router probes each provider for free (authenticated
// GET /models on a slow cadence; Ollama's /api/tags every minute) and the routing engine
// learns from real traffic through its circuit breakers. What remains here is a
// read-only view for /api/health/switch and the RAM-aware local model choice.

const RAM_GB = Math.round(os.totalmem() / 1073741824);
const OLLAMA_PREF = {
  coder: [/qwen.*cod/i, /codellama/i, /deepseek.*cod/i, /qwen/i, /llama/i, /gemma/i],
  reasoning: [/deepseek/i, /r1/i, /qwq/i, /qwen/i, /llama/i, /gemma/i],
  general: [/qwen/i, /llama/i, /gemma/i],
};

const paramB = (name) => {
  const m = /(\d+(?:\.\d+)?)\s*b\b/i.exec(name || '');
  return m ? parseFloat(m[1]) : 0;
};

class ProviderHealth {
  get ollama() {
    const names = require('./providers/model-catalog').ids('ollama');
    const status = require('./provider-router').providers.ollama.status;
    return { reachable: status === 'healthy', models: names.length, names };
  }

  /** Best installed Ollama model for a role; on ≤18GB unified memory, prefer < 12B. */
  bestOllamaModel(role = 'general') {
    const all = this.ollama.names;
    if (!all.length) return null;
    const fit = RAM_GB <= 18 ? all.filter((n) => paramB(n) < 12) : all;
    const names = fit.length ? fit : all;
    for (const rx of OLLAMA_PREF[role] || OLLAMA_PREF.general) {
      const hit = names.find((n) => rx.test(n));
      if (hit) return hit;
    }
    return names[0];
  }

  /** Kept for callers that still report outcomes; the routing engine is the record now. */
  record() {}

  isNimDegraded() {
    return require('./routing/circuit-breaker').state('nvidia') !== 'closed';
  }

  preferredProvider() {
    return this.isNimDegraded() && this.ollama.reachable ? 'ollama' : 'nvidia';
  }

  getStatus() {
    const breaker = require('./routing/circuit-breaker').stats().nvidia || {};
    const router = require('./provider-router').providers.nvidia;
    return {
      nim: { status: this.isNimDegraded() ? 'down' : 'healthy', circuit: breaker.state || 'closed', latencyMs: router.latencyMs, lastError: router.lastError },
      ollama: { reachable: this.ollama.reachable, models: this.ollama.models },
      preferred: this.preferredProvider(),
      switched: this.preferredProvider() === 'ollama',
    };
  }

  /** The router owns probing now; nothing to start. */
  startMonitor() {}
}

module.exports = new ProviderHealth();

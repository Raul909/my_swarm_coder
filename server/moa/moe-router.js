const logger = require('../logger');
const registry = require('../providers/provider-registry');
const modelCatalog = require('../providers/model-catalog');
const breaker = require('../routing/circuit-breaker');
const lockout = require('../routing/model-lockout');

// ─── Mixture-of-Experts model selection ──────────────────────────────────────
// Each MoA role gets the best model it can actually reach right now. This used to be a
// table of hardcoded NVIDIA ids (all end-of-life since 2026-08-26) plus Groq ids that no
// longer exist, gated on the deprecated keys-manager — which never registered Groq keys,
// so the "premium" Groq/Gemini routing it describes never switched on. Selection now
// reads the live model catalog, the per-model lockouts, the circuit breakers and the key
// registry: a role lands on a provider that has a usable key, a closed circuit and a
// model that has not just been refused.

// What each role needs from a model.
const ROLE_NEEDS = {
  planner: 'general', research: 'general', critic: 'general',
  coding: 'coder', math: 'reasoning', aggregator: 'orchestrator',
};

// Fastest and cheapest first; local last (it costs heat and memory, not money).
const PROVIDER_ORDER = ['groq', 'gemini', 'nvidia', 'deepseek', 'moonshot', 'mistral', 'cohere', 'openai',
  'openrouter', 'together', 'fireworks', 'xai', 'hf', 'ollama'];

const TIMEOUTS = { planner: 20000, research: 25000, coding: 45000, math: 50000, critic: 18000, aggregator: 45000 };

function reachable(provider) {
  if (!registry.usableCount(provider)) return false;
  if (breaker.state(provider) === 'open') return false;
  if (provider === 'ollama') {
    const c = require('../runtime/mac-runtime').concurrency();
    if (c.local === 0) return false;
  }
  return modelCatalog.ids(provider).length > 0;
}

/** Models on a provider for a need, best first, skipping locked-out ones. */
function modelsFor(provider, need) {
  const ms = modelCatalog.models(provider).filter((m) => !lockout.isLocked(provider, m.id));
  const rank = (m) => (m.role === need ? 0 : m.role === 'general' ? 1 : 2);
  return [...ms].sort((a, b) => rank(a) - rank(b));
}

class MoERouter {
  constructor() {
    this.expertUsage = {};
    for (const name of Object.keys(ROLE_NEEDS)) this.expertUsage[name] = { calls: 0, failures: 0 };
  }

  /**
   * @param agentName role key (planner, research, coding, math, critic, aggregator)
   * @param taskContext task text (hook for task-aware routing)
   * @param override { provider, model, speed } — the user's model choice and speed flag
   */
  selectExpert(agentName, taskContext, override = {}) {
    if (this.expertUsage[agentName]) this.expertUsage[agentName].calls++;
    const need = ROLE_NEEDS[agentName] || 'general';
    const fast = override && override.speed === 'fast';
    const timeoutMs = Math.round((TIMEOUTS[agentName] || 30000) * (fast ? 0.6 : 1));

    // 1) The user picked a model: run every role on it, with that provider's other models as fallbacks.
    if (override && override.model && override.model !== 'auto') {
      const r = modelCatalog.resolve(override.model) || { provider: override.provider || 'nvidia', model: override.model };
      const rest = modelsFor(r.provider, need).map((m) => m.id).filter((id) => id !== r.model).slice(0, 2);
      return { provider: r.provider, model: r.model, fallbackModels: rest, timeoutMs: r.provider === 'ollama' ? 90000 : timeoutMs, reasoning: need === 'reasoning' };
    }

    // 2) Fast mode: the general (smallest, quickest) model on the quickest reachable provider.
    // 3) Quality: the role's best model on the first reachable provider.
    for (const provider of PROVIDER_ORDER) {
      if (!reachable(provider)) continue;
      const ms = modelsFor(provider, fast ? 'general' : need);
      if (!ms.length) continue;
      return {
        provider, model: ms[0].id, fallbackModels: ms.slice(1, 3).map((m) => m.id),
        timeoutMs: provider === 'ollama' ? 90000 : timeoutMs, reasoning: need === 'reasoning', fast,
      };
    }

    logger.warn('MoE: no reachable provider for role', { agentName });
    const nim = modelCatalog.ids('nvidia');
    return { provider: 'nvidia', model: nim[0] || 'nvidia/nemotron-3-ultra-550b-a55b', fallbackModels: nim.slice(1, 3), timeoutMs, reasoning: need === 'reasoning' };
  }

  recordFailure(agentName) {
    if (this.expertUsage[agentName]) this.expertUsage[agentName].failures++;
  }

  getStats() {
    return {
      experts: this.expertUsage,
      routing: Object.fromEntries(Object.keys(ROLE_NEEDS).map((role) => {
        const e = this.selectExpertPreview(role);
        return [role, e ? `${e.provider}::${e.model}` : null];
      })),
    };
  }

  /** What selectExpert would pick, without counting a call. */
  selectExpertPreview(role) {
    const saved = this.expertUsage[role] ? this.expertUsage[role].calls : 0;
    const pick = this.selectExpert(role, '', {});
    if (this.expertUsage[role]) this.expertUsage[role].calls = saved;
    return pick;
  }
}

module.exports = new MoERouter();
module.exports.ROLE_NEEDS = ROLE_NEEDS;

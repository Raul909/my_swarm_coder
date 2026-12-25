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
  planner: 'general', research: 'general', critic: 'general', writing: 'general',
  coding: 'coder', math: 'reasoning', aggregator: 'orchestrator',
};

// Fastest and cheapest first; local last (it costs heat and memory, not money).
const PROVIDER_ORDER = ['groq', 'gemini', 'nvidia', 'deepseek', 'moonshot', 'mistral', 'cohere', 'openai',
  'openrouter', 'together', 'fireworks', 'xai', 'hf', 'ollama'];

// The kind of work each role does (task-profile categories), and the least difficulty
// it is treated as: the planner, critic and aggregator steer the whole run.
const ROLE_CATEGORY = {
  planner: 'plan', research: 'general', critic: 'reasoning', writing: 'writing',
  coding: 'code', math: 'reasoning', aggregator: 'plan',
};
const ROLE_FLOOR = { planner: 1, critic: 1, aggregator: 1, math: 1, coding: 1 };

const TIMEOUTS = { planner: 20000, research: 25000, coding: 45000, math: 50000, writing: 30000, critic: 18000, aggregator: 45000 };

// Several agents on one model give one opinion, and a critic on the author's model shares its
// blind spots. A model that is not in use yet is taken when it is about as good for the job:
// this close to the best score (0 to 1), and not below the quality bar the best one meets.
const ABOUT_AS_GOOD = 0.06;
const modelKey = (provider, model) => `${provider}::${model}`;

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
   * @param agentName role key (planner, research, coding, math, writing, critic, aggregator)
   * @param taskContext task text (hook for task-aware routing)
   * @param override { provider, model, speed, avoid } — the user's model choice and speed flag,
   *   and the models other agents of the run are on (a Set of modelKey values)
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

    // 2) Task-aware: rank every reachable model for this role's job, through the same
    //    gates and fit scoring as a chat request. The planner, critic and aggregator need
    //    a capable model (a bad plan or a lax review spoils the whole run); a worker's
    //    bar follows its task description. Fast mode treats every role as easy.
    try {
      const pick = this._rankedPick(agentName, taskContext, fast, override && override.avoid);
      if (pick) {
        return {
          provider: pick.provider, model: pick.model, fallbackModels: pick.fallbackModels,
          timeoutMs: pick.provider === 'ollama' ? 90000 : timeoutMs, reasoning: need === 'reasoning', fast,
          rationale: pick.rationale,
        };
      }
    } catch (e) {
      logger.warn('MoE: ranked pick failed, using provider order', { agentName, error: e.message });
    }

    // 3) Fallback: the role's best model on the first reachable provider in a fixed order.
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

  /** The best-fitting reachable model for a role, with same-provider fallbacks. */
  _rankedPick(agentName, taskContext, fast, avoid) {
    const router = require('../provider-router');
    const { difficultyOf } = require('../routing/task-profile');
    const modelFit = require('../routing/model-fit');
    const category = ROLE_CATEGORY[agentName] || 'general';
    let difficulty = fast ? 0 : Math.max(ROLE_FLOOR[agentName] ?? 0, difficultyOf(String(taskContext || ''), category).level);
    if (fast) difficulty = 0;
    const task = { category, difficulty, difficultyName: ['easy', 'medium', 'hard'][difficulty], role: ROLE_NEEDS[agentName] || 'general', label: `moa-${agentName}` };
    const ranked = router.rankForTask(task).filter((r) => reachable(r.provider));
    if (!ranked.length) return null;
    const best = ranked[0];
    const free = (r) => !avoid || !avoid.has(modelKey(r.provider, r.model));
    const top = ranked.find((r) => free(r) && r.meetsBar === best.meetsBar && best.total - r.total <= ABOUT_AS_GOOD) || best;
    return {
      provider: top.provider,
      model: top.model,
      fallbackModels: ranked.filter((r) => r.provider === top.provider && r.model !== top.model).slice(0, 2).map((r) => r.model),
      rationale: modelFit.rationale(task, top.provider, top.model, top),
    };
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
module.exports.modelKey = modelKey;

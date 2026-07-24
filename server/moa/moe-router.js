const logger = require('../logger');
const keysManager = require('../../keys-manager');

const FAST_MODEL = 'meta/llama-3.1-8b-instruct';
const SMART_MODEL = 'nvidia/llama-3.3-nemotron-super-49b-v1'; // verified available; reasoning-capable
const BIG_MODEL   = 'meta/llama-3.1-70b-instruct';            // verified available (slower under load)

// Free NIM models per role — all VERIFIED available on the key pool — each with an
// ordered fallback chain (primary → 2nd → 3rd → fast 8B). If NIM is exhausted,
// llm-call falls through to Ollama (local) then OpenRouter automatically.
//   • nemotron-super-49b → strong + reasoning-capable (emits <think>), faster than 70B
//   • llama-3.1-70b      → heavy general fallback
//   • llama-3.1-8b       → fast fallback / fast workers
const EXPERT_MODELS = {
  // Planner emits structured JSON — the fast 8B handles it well and shaves ~5-15s off
  // every run vs. the 49B (which also burns time on <think> tokens). SMART stays as fallback.
  planner:    { provider: 'nvidia', model: FAST_MODEL,  chain: [SMART_MODEL],            timeoutMs: 22000, reasoning: false },
  research:   { provider: 'nvidia', model: FAST_MODEL,  chain: [SMART_MODEL],            timeoutMs: 30000, reasoning: false },
  coding:     { provider: 'nvidia', model: SMART_MODEL, chain: [BIG_MODEL, FAST_MODEL], timeoutMs: 50000, reasoning: false },
  math:       { provider: 'nvidia', model: SMART_MODEL, chain: [BIG_MODEL, FAST_MODEL], timeoutMs: 55000, reasoning: true },
  critic:     { provider: 'nvidia', model: FAST_MODEL,  chain: [SMART_MODEL],            timeoutMs: 20000, reasoning: false },
  aggregator: { provider: 'nvidia', model: SMART_MODEL, chain: [BIG_MODEL, FAST_MODEL], timeoutMs: 50000, reasoning: false },
};

// ─── Premium fast providers (activate automatically when a key is present) ────
// Groq LPU is the fastest option by a wide margin; Gemini Flash is the free-tier
// fallback. Heterogeneous role routing = the "Mixture of Agents" done right: each
// role runs on the model that's genuinely best for it, and it's still fast.
// Only stable, always-available Groq models — the distilled-R1 reasoning model 400s
// intermittently on the free tier, so we route math to the reliable 70B instead
// (fewer wasted calls, no fallback thrash).
const GROQ = { fast: 'llama-3.1-8b-instant', strong: 'llama-3.3-70b-versatile' };
const GEMINI_FAST = 'gemini-2.0-flash';

function hasProvider(p) {
  return keysManager.keys.some(k => k.provider === p && k.status !== 'error');
}

// Best model per role when a premium provider is available (quality mode).
function premiumExpert(role) {
  if (hasProvider('groq')) {
    const R = {
      planner:    { model: GROQ.fast,   fallbackModels: [GROQ.strong], timeoutMs: 18000, reasoning: false },
      research:   { model: GROQ.fast,   fallbackModels: [GROQ.strong], timeoutMs: 18000, reasoning: false },
      coding:     { model: GROQ.strong, fallbackModels: [GROQ.fast],   timeoutMs: 28000, reasoning: false },
      math:       { model: GROQ.strong, fallbackModels: [GROQ.fast],   timeoutMs: 30000, reasoning: false },
      critic:     { model: GROQ.fast,   fallbackModels: [GROQ.strong], timeoutMs: 15000, reasoning: false },
      aggregator: { model: GROQ.strong, fallbackModels: [GROQ.fast],   timeoutMs: 28000, reasoning: false },
    }[role] || { model: GROQ.strong, fallbackModels: [GROQ.fast], timeoutMs: 28000, reasoning: false };
    return { provider: 'groq', ...R, premium: true };
  }
  if (hasProvider('gemini')) {
    const heavy = role === 'coding' || role === 'math' || role === 'aggregator';
    return { provider: 'gemini', model: GEMINI_FAST, fallbackModels: [], timeoutMs: heavy ? 35000 : 20000, reasoning: role === 'math', premium: true };
  }
  return null;
}

// Fast mode: everything on the quickest model available. Light roles → instant 8B,
// heavy roles (coding/math/aggregator) → the fast-but-strong 70B, still on the LPU.
function fastExpert(role) {
  const heavy = role === 'coding' || role === 'math' || role === 'aggregator';
  if (hasProvider('groq')) {
    return { provider: 'groq', model: heavy ? GROQ.strong : GROQ.fast, fallbackModels: [GROQ.fast], timeoutMs: heavy ? 22000 : 12000, reasoning: false, fast: true };
  }
  if (hasProvider('gemini')) {
    return { provider: 'gemini', model: GEMINI_FAST, fallbackModels: [], timeoutMs: 18000, reasoning: false, fast: true };
  }
  const providerHealth = require('../provider-health');
  if (providerHealth.preferredProvider() === 'ollama') {
    const chain = localChain();
    return { provider: 'ollama', model: chain[0] || FAST_MODEL, fallbackModels: chain.slice(1), timeoutMs: 60000, reasoning: false, fast: true };
  }
  return { provider: 'nvidia', model: FAST_MODEL, fallbackModels: [], timeoutMs: 20000, reasoning: false, fast: true };
}

// Local Ollama fallback chain — built from the models actually installed
// (best-for-role first), falling back to sensible defaults if the probe is cold.
function localChain(role = 'coder') {
  const providerHealth = require('../provider-health');
  const names = providerHealth.ollama && providerHealth.ollama.names ? providerHealth.ollama.names : [];
  if (names.length) {
    const best = providerHealth.bestOllamaModel(role);
    return [...new Set([best, ...names].filter(Boolean))];
  }
  const ollamaKey = keysManager.keys.find(k => k.provider === 'ollama' && k.status !== 'error');
  const preferred = ollamaKey && ollamaKey.recommendedModel ? ollamaKey.recommendedModel : null;
  return [...new Set([preferred, 'qwen3.5:9b', 'gemma4:12b'].filter(Boolean))];
}

const AGENT_ROLE_MAP = {
  planner: 'orchestrator', research: 'general', coding: 'coder',
  math: 'reasoning', critic: 'orchestrator', aggregator: 'orchestrator',
};

class MoERouter {
  constructor() {
    this.expertUsage = {};
    for (const name of Object.keys(EXPERT_MODELS)) {
      this.expertUsage[name] = { calls: 0, failures: 0 };
    }
  }

  /**
   * @param agentName role key
   * @param taskContext task text (unused for now; hook for future task-aware routing)
   * @param override { provider, model } — user's explicit model choice (e.g. an ollama model)
   */
  selectExpert(agentName, taskContext, override) {
    const expert = EXPERT_MODELS[agentName] || EXPERT_MODELS.aggregator;
    if (this.expertUsage[agentName]) this.expertUsage[agentName].calls++;

    // 1) User forced a specific local (ollama) model → run the whole pipeline locally.
    if (override && override.provider === 'ollama' && override.model) {
      const model = override.model.replace(/^ollama\//, '');
      return { provider: 'ollama', model, fallbackModels: localChain().filter(m => m !== model), timeoutMs: 90000, reasoning: /r1|reason|think|qwq/i.test(model) };
    }

    // 2) User forced a specific NIM/OpenRouter model → use it, then role fallbacks.
    if (override && override.model && override.model !== 'auto') {
      return { provider: override.provider || expert.provider, model: override.model, fallbackModels: expert.chain || [FAST_MODEL], timeoutMs: expert.timeoutMs, reasoning: expert.reasoning };
    }

    // 2a) FAST mode → the quickest model available for this role (Groq/Gemini/8B).
    if (override && override.speed === 'fast') {
      return fastExpert(agentName);
    }

    // 2a2) Premium role routing: when Groq/Gemini keys exist, they're both faster AND
    //      stronger than the local/NIM defaults, so prefer them (heterogeneous MoA).
    const prem = premiumExpert(agentName);
    if (prem) return prem;

    // 2b) Auto-switch: if NIM is degraded (errors / high latency) and local Ollama
    //     is reachable, run this role locally instead. NIM stays as a fallback.
    const providerHealth = require('../provider-health');
    if (providerHealth.preferredProvider() === 'ollama') {
      const chain = localChain();
      const localModel = chain[0] || FAST_MODEL;
      return { provider: 'ollama', model: localModel, fallbackModels: [...chain.slice(1), expert.model], timeoutMs: 90000, reasoning: /r1|reason|think|qwq/i.test(localModel), switched: true };
    }

    // 3) Auto: best free NIM model for this role, if a NIM key is healthy.
    const hasNvidiaKey = keysManager.keys.some(k => k.provider === 'nvidia' && k.status !== 'error');
    if (hasNvidiaKey) {
      return { provider: 'nvidia', model: expert.model, fallbackModels: expert.chain || [], timeoutMs: expert.timeoutMs, reasoning: expert.reasoning };
    }

    // 4) No NIM key → local, else whatever key is healthy.
    const ollamaKey = keysManager.keys.find(k => k.provider === 'ollama' && k.status !== 'error');
    if (ollamaKey) {
      const chain = localChain();
      return { provider: 'ollama', model: chain[0] || FAST_MODEL, fallbackModels: chain.slice(1), timeoutMs: 90000, reasoning: false };
    }
    const anyKey = keysManager.keys.find(k => k.status !== 'error');
    if (anyKey) {
      logger.warn('MoE: falling back provider', { agentName, provider: anyKey.provider });
      return { provider: anyKey.provider, model: anyKey.recommendedModel || expert.model, fallbackModels: [], timeoutMs: expert.timeoutMs, reasoning: false };
    }
    return { provider: 'nvidia', model: expert.model, fallbackModels: expert.chain || [], timeoutMs: expert.timeoutMs, reasoning: expert.reasoning };
  }

  recordFailure(agentName) {
    if (this.expertUsage[agentName]) {
      this.expertUsage[agentName].failures++;
    }
  }

  getStats() {
    return {
      experts: this.expertUsage,
      keys: keysManager.keys.map(k => ({ id: k.id, provider: k.provider, status: k.status })),
    };
  }
}

module.exports = new MoERouter();

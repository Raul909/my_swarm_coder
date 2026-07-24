const logger = require('../logger');
const keysManager = require('../../keys-manager');

const FAST_MODEL = 'meta/llama-3.1-8b-instruct';

// Best-in-class FREE NIM models per role, each with an ordered fallback chain
// (primary → 2nd → 3rd → fast 8B). If every NIM model is exhausted, llm-call
// falls through to Ollama (local) then OpenRouter automatically.
//   • nemotron-70b  → strongest instruction-following (planning, synthesis)
//   • llama-3.3-70b → best general 70B (coding, review)
//   • deepseek-r1   → explicit chain-of-thought reasoning (math) → real think-out-loud
const EXPERT_MODELS = {
  planner:    { provider: 'nvidia', model: 'nvidia/llama-3.1-nemotron-70b-instruct', chain: ['meta/llama-3.3-70b-instruct', 'meta/llama-3.1-70b-instruct', FAST_MODEL], timeoutMs: 35000, reasoning: false },
  research:   { provider: 'nvidia', model: 'meta/llama-3.1-8b-instruct',            chain: ['meta/llama-3.1-70b-instruct'], timeoutMs: 30000, reasoning: false },
  coding:     { provider: 'nvidia', model: 'meta/llama-3.3-70b-instruct',            chain: ['meta/llama-3.1-70b-instruct', FAST_MODEL], timeoutMs: 45000, reasoning: false },
  math:       { provider: 'nvidia', model: 'deepseek-ai/deepseek-r1',                chain: ['nvidia/llama-3.1-nemotron-70b-instruct', 'meta/llama-3.1-70b-instruct', FAST_MODEL], timeoutMs: 55000, reasoning: true },
  critic:     { provider: 'nvidia', model: 'meta/llama-3.3-70b-instruct',            chain: ['meta/llama-3.1-70b-instruct', FAST_MODEL], timeoutMs: 28000, reasoning: false },
  aggregator: { provider: 'nvidia', model: 'nvidia/llama-3.1-nemotron-70b-instruct', chain: ['meta/llama-3.3-70b-instruct', 'meta/llama-3.1-70b-instruct', FAST_MODEL], timeoutMs: 45000, reasoning: false },
};

// When the user forces a local Ollama model, the whole pipeline runs on it.
// A sensible local fallback chain (best local models first) is applied.
function localChain() {
  const ollamaKey = keysManager.keys.find(k => k.provider === 'ollama' && k.status !== 'error');
  const preferred = ollamaKey && ollamaKey.recommendedModel ? ollamaKey.recommendedModel : null;
  const known = ['qwen3.5:9b', 'gemma4:12b', 'ornith:9b'];
  const chain = [...new Set([preferred, ...known].filter(Boolean))];
  return chain;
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

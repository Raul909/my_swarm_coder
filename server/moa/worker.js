'use strict';

// ─── One specialist at work ──────────────────────────────────────────────────
// The specialists (research, coding, math, writing) differ in their instructions and their
// limits. Everything else is the same and lives here: choose a model for the task, put
// together what the agent needs to know, stream the answer, and say which model gave it.

const { callToEnd } = require('./llm-call');
const { brief } = require('./prompt');
const moeRouter = require('./moe-router');

/**
 * @param {{ agent: string, system: string, temperature: number, maxTokens: number, gather?: () => Promise<string> }} spec
 *   `gather` collects material for the task first (the research agent's web search).
 * @param {any} task     from the plan: { id, description }
 * @param {string} query what the person asked for
 * @param {any} context  what the orchestrator collected: { history, memory, retrieved, skills, upstream, revise }
 * @param {(ev: any) => void} emit
 * @param {AbortSignal} signal
 * @param {any} modelPref the run's model choice, speed, models in use and usage tally
 * @returns {Promise<{ text: string, provider: string, model: string, truncated: boolean }>} rejects when no model could answer
 */
async function runWorker(spec, task, query, context, emit, signal, modelPref) {
  const pref = modelPref || {};
  const at = { taskId: task.id, agent: spec.agent };
  const expert = moeRouter.selectExpert(spec.agent, task.description, pref);
  // Taken from now on: the next agent of this run prefers another model of the same class.
  if (pref.avoid) pref.avoid.add(moeRouter.modelKey(expert.provider, expert.model));
  emit({ type: 'agent_start', ...at, description: task.description, provider: expert.provider, model: expert.model, revision: !!(context && context.revise) });

  const known = spec.gather ? { ...context, found: await spec.gather() } : context;
  const info = {};
  const text = await callToEnd({
    provider: expert.provider, model: expert.model, fallbackModels: expert.fallbackModels, timeoutMs: expert.timeoutMs,
    temperature: spec.temperature, maxTokens: spec.maxTokens, signal, info, tally: pref.tally,
    messages: (room) => [
      { role: 'system', content: spec.system },
      { role: 'user', content: brief(room - spec.system.length, { query, task: task.description, context: known }) },
    ],
    onChunk: (content) => emit({ type: 'agent_chunk', ...at, content }),
    onReasoning: (content) => emit({ type: 'agent_reasoning', ...at, content }),
    onRestart: () => emit({ type: 'agent_restart', ...at }),
  });
  return { text, provider: info.provider, model: info.model, truncated: !!info.truncated };
}

module.exports = { runWorker };

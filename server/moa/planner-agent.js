const { callLLM } = require('./llm-call');
const { recentTurns } = require('./prompt');
const moeRouter = require('./moe-router');
const { profile } = require('../routing/task-profile');
const logger = require('../logger');

const PLANNER_PROMPT = `You are the MoA Planner Agent. Your role is to decompose the user's query into subtasks for specialist agents.

For each query, output a JSON array of tasks with this structure:
{
  "tasks": [
    {
      "id": "task-1",
      "agent": "research|coding|math|writing",
      "description": "specific task description",
      "dependencies": [],
      "priority": 1
    }
  ],
  "original_query": "the original user query",
  "thinking": "brief reasoning about the decomposition"
}

Rules:
- Prefer the FEWEST tasks that fully cover the query. A simple, self-contained request (e.g. "write function X") is ONE task — do not invent extra steps.
- Only add a research task when the query genuinely needs external, current, or factual information the model can't be expected to know. Never add research for pure coding/math.
- Use 2-5 tasks only for genuinely multi-part or cross-domain queries.
- Coding tasks: writing code, fixing bugs, implementing features
- Math tasks: algorithms, logic, calculations, reasoning
- Writing tasks: everything answered in words, such as explanations, plans, summaries, emails, documents, stories
- Set dependencies correctly (e.g., research before coding if code depends on research, code before the tests or the documentation of that code)
- Make each description complete on its own. When the query refers to the conversation ("it", "the second one"), say what is meant
- Do not add a task that reviews, combines or repeats the others: that happens by itself
- Output ONLY valid JSON, no markdown, no explanation`;

/** The specialist that suits a piece of work, from what it says. What is neither code nor maths is done in words. */
const agentFor = (text) => ({ code: 'coding', reasoning: 'math' }[profile('simple', String(text || '')).category] || 'writing');

/** A plan with one task, for the specialist that suits the request. */
function singleTask(query, thinking) {
  const q = String(query || '').trim();
  return {
    tasks: [{ id: 'task-1', agent: agentFor(q), description: q.slice(0, 600), dependencies: [], priority: 1 }],
    original_query: query,
    thinking,
  };
}

// Fast-path: a short, single-intent request needs no LLM planning round. Routing it straight to
// ONE task skips the planner call AND (being a single task) lets the orchestrator skip the
// critic + aggregator — the biggest latency win for the common case.
// Deliberately conservative: any multi-part / cross-domain signal falls through to the real
// planner, and so does one whose kind is not clear from its words ("create a snake game").
// False negatives just forgo the shortcut (harmless); only false positives would under-plan,
// so the guards err toward the LLM planner.
function trivialSingleTask(query) {
  const q = (query || '').trim();
  if (!q || q.length > 280) return null;
  const lower = q.toLowerCase();
  if (/\b(and|then|also|additionally|plus|research|compare|versus|vs|explain|after that)\b|[;\n]|[-*]\s|\d\.\s/.test(lower)) return null;
  if (q.split(/[.!?]+/).map(s => s.trim()).filter(Boolean).length > 1) return null;
  const startsWork = /^(write|create|implement|fix|refactor|add|build|generate|code|make|convert|optimi[sz]e|debug|rewrite|port)\b/.test(lower);
  const mentionsCode = /\b(function|class|component|script|endpoint|regex|method|snippet|algorithm|query|api|parser|hook)\b/.test(lower);
  if (!startsWork && !mentionsCode) return null;
  if (profile('simple', q).category === 'general') return null;
  return { ...singleTask(q, 'One self-contained request, so it went straight to one agent.'), shortcut: true };
}

class PlannerAgent {
  async plan(query, history = [], onEvent, signal, modelPref, memoryContext = '') {
    // Bypass the planning LLM entirely for an obvious single request.
    const shortcut = trivialSingleTask(query);
    if (shortcut) {
      if (onEvent) {
        onEvent({ type: 'planner_start', model: 'heuristic', provider: 'local' });
        onEvent({ type: 'planner_done', tasks: shortcut.tasks, thinking: shortcut.thinking });
      }
      return shortcut;
    }

    const expert = moeRouter.selectExpert('planner', query, modelPref);

    if (onEvent) onEvent({ type: 'planner_start', model: expert.model, provider: expert.provider });

    const systemContent = memoryContext
      ? `${PLANNER_PROMPT}\n\n[SESSION MEMORY — use to keep the plan consistent with prior context; do not restate it]\n${memoryContext.substring(0, 1200)}`
      : PLANNER_PROMPT;

    const messages = [
      { role: 'system', content: systemContent },
      ...recentTurns(history).slice(-4),
      { role: 'user', content: query },
    ];

    try {
      const result = await callLLM({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        retries: 1,
        signal,
        messages,
        temperature: 0.3,
        maxTokens: 2500,       // a reasoning model spends part of this before it writes the plan
        responseFormat: 'json_object',
        tally: modelPref && modelPref.tally,
      });

      let plan;
      try {
        const cleaned = result.replace(/```json\s*/gi, '').replace(/```\s*$/gm, '').trim();
        plan = JSON.parse(cleaned);
      } catch (e) {
        try {
          const match = result.match(/\{[\s\S]*"tasks"[\s\S]*\}/);
          if (match) plan = JSON.parse(match[0]);
          else throw e;
        } catch (e2) {
          plan = singleTask(query, 'The planner gave no usable plan, so one agent took the whole request.');
        }
      }

      if (onEvent) onEvent({ type: 'planner_done', tasks: plan.tasks, thinking: plan.thinking });
      return plan;
    } catch (err) {
      moeRouter.recordFailure('planner');
      logger.error('Planner agent failed', { error: err.message });
      if (onEvent) onEvent({ type: 'planner_error', error: err.message });
      return singleTask(query, 'The planner could not be reached, so one agent took the whole request.');
    }
  }
}

module.exports = new PlannerAgent();
module.exports.singleTask = singleTask;
module.exports.agentFor = agentFor;

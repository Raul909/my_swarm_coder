const { callLLM } = require('./llm-call');
const moeRouter = require('./moe-router');
const logger = require('../logger');

const PLANNER_PROMPT = `You are the MoA Planner Agent. Your role is to decompose the user's query into subtasks for specialist agents.

For each query, output a JSON array of tasks with this structure:
{
  "tasks": [
    {
      "id": "task-1",
      "agent": "research|coding|math",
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
- Set dependencies correctly (e.g., research before coding if code depends on research)
- Output ONLY valid JSON, no markdown, no explanation`;

// Fast-path: a short, single-intent coding request needs no LLM planning round. Routing it
// straight to ONE coding task skips the planner call AND (being a single task) lets the
// orchestrator skip the critic + aggregator — the biggest latency win for the common case.
// Deliberately conservative: any multi-part / cross-domain signal, or a non-coding phrasing,
// falls through to the real planner. False negatives just forgo the shortcut (harmless);
// only false positives would under-plan, so the guards err toward the LLM planner.
function trivialSingleTask(query) {
  const q = (query || '').trim();
  if (!q || q.length > 280) return null;
  const lower = q.toLowerCase();
  if (/\b(and|then|also|additionally|plus|research|compare|versus|vs|explain|after that)\b|[;\n]|[-*]\s|\d\.\s/.test(lower)) return null;
  if (q.split(/[.!?]+/).map(s => s.trim()).filter(Boolean).length > 1) return null;
  const startsCoding = /^(write|create|implement|fix|refactor|add|build|generate|code|make|convert|optimi[sz]e|debug|rewrite|port)\b/.test(lower);
  const mentionsCode = /\b(function|class|component|script|endpoint|regex|method|snippet|algorithm|query|api|parser|hook)\b/.test(lower);
  if (!startsCoding && !mentionsCode) return null;
  return {
    tasks: [{ id: 'task-1', agent: 'coding', description: q.slice(0, 240), dependencies: [], priority: 1 }],
    original_query: query,
    thinking: 'Single self-contained coding request — routed directly to the coding agent (planner bypass).',
    shortcut: true,
  };
}

class PlannerAgent {
  async plan(query, history = [], onEvent, signal, modelPref, memoryContext = '') {
    // Bypass the planning LLM entirely for an obvious single coding request.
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
      ...history.slice(-4).map(h => ({ role: h.role, content: h.content })),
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
        maxTokens: 1536,
        responseFormat: 'json_object',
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
          plan = {
            tasks: [
              { id: 'task-1', agent: 'research', description: `Research: ${query.substring(0, 200)}`, dependencies: [], priority: 1 },
              { id: 'task-2', agent: 'coding', description: `Implement based on research: ${query.substring(0, 200)}`, dependencies: ['task-1'], priority: 2 },
            ],
            original_query: query,
            thinking: 'Auto-decomposed (JSON parse failed)',
          };
        }
      }

      if (onEvent) onEvent({ type: 'planner_done', tasks: plan.tasks, thinking: plan.thinking });
      return plan;
    } catch (err) {
      moeRouter.recordFailure('planner');
      logger.error('Planner agent failed', { error: err.message });
      if (onEvent) onEvent({ type: 'planner_error', error: err.message });
      return {
        tasks: [
          { id: 'task-1', agent: 'research', description: `Research: ${query.substring(0, 200)}`, dependencies: [], priority: 1 },
        ],
        original_query: query,
        thinking: 'Fallback plan after planner failure',
      };
    }
  }
}

module.exports = new PlannerAgent();

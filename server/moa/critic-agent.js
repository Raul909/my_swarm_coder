const { callLLM } = require('./llm-call');
const { share, fit, conversation, sections } = require('./prompt');
const moeRouter = require('./moe-router');
const logger = require('../logger');

// Batched critic: reviews ALL agent outputs in a SINGLE call and returns one review per
// output id. This keeps the pipeline to one critic request per run (instead of one per
// task) — important for free-tier providers like Groq where request count is the limit.
const CRITIC_PROMPT = `You are the MoA Critic Agent. Review EACH agent output below and evaluate:
1. Correctness  2. Completeness  3. Consistency with the query  4. Quality  5. Security

Return ONLY this JSON (no prose, no markdown fences):
{
  "reviews": [
    {
      "id": "<the output id you are reviewing>",
      "scores": { "correctness": 0-10, "completeness": 0-10, "consistency": 0-10, "quality": 0-10, "security": 0-10 },
      "issues": ["at most 2 short items"],
      "suggestions": ["at most 2 short items"],
      "verdict": "approved|changes_requested|rejected",
      "summary": "one short sentence"
    }
  ]
}
Include exactly one review object per output id. "approved" = no changes, "changes_requested" = minor, "rejected" = major problems.
A long output may be shown to you shortened, with a note where text was left out. That is not a fault of the output: judge what you can see.`;

const VERDICTS = ['approved', 'changes_requested', 'rejected'];

/** One review per output. An output the critic said nothing about has none: a missing review is not an opinion. */
function matchReviews(parsed, outputs) {
  const rows = (Array.isArray(parsed && parsed.reviews) ? parsed.reviews : []).filter((r) => r && VERDICTS.includes(r.verdict));
  const idOf = (r) => String(r.id).replace(/^\s*id\s*=\s*/i, '').trim();
  const named = outputs.map((o) => rows.find((r) => idOf(r) === String(o.taskId)) || null);
  // The right number of reviews but not one known id: they are in the order of the outputs.
  return named.some(Boolean) || rows.length !== outputs.length ? named : rows;
}

class CriticAgent {
  /** Resolves one { taskId, agent, review, result } per output; `review` is null when the critic gave none. */
  async review(agentOutputs, originalQuery, tasks, onEvent, signal, modelPref, history = []) {
    onEvent({ type: 'critic_start' });

    // Not a model that wrote one of the outputs, when another one is about as good.
    const avoid = new Set(agentOutputs.filter((o) => o.model).map((o) => moeRouter.modelKey(o.provider, o.model)));
    const expert = moeRouter.selectExpert('critic', originalQuery, { ...modelPref, avoid });

    let reviews = agentOutputs.map(() => null);
    try {
      const result = await callLLM({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        retries: 1,
        signal,
        tally: modelPref && modelPref.tally,
        messages: (room) => {
          const ask = `[THE USER'S REQUEST]\n${fit(originalQuery, room * 0.2)}\n\nReturn the JSON with one review per output id.`;
          const before = sections(room * 0.15, [{ title: 'CONVERSATION SO FAR', text: conversation(history), head: 0.3 }]);
          const heads = agentOutputs.map((o) => `### Output id=${o.taskId} (agent=${o.agent})\nTask: ${fit((tasks.find((t) => t.id === o.taskId) || {}).description || o.taskId, 400)}\n`);
          const left = room - CRITIC_PROMPT.length - ask.length - before.length - heads.join('').length - 20;
          const shown = share(left, agentOutputs.map((o) => ({ text: o.result || '' })));
          return [
            { role: 'system', content: CRITIC_PROMPT },
            { role: 'user', content: [before, ...heads.map((h, i) => h + shown[i]), ask].filter(Boolean).join('\n\n') },
          ];
        },
        temperature: 0.2,
        maxTokens: 2500,       // a reasoning model spends part of this before it writes the reviews
        responseFormat: 'json_object',
      });

      let parsed;
      try {
        parsed = JSON.parse(result.replace(/```json\s*/gi, '').replace(/```/g, '').trim());
      } catch (e) {
        const match = result.match(/\{[\s\S]*"reviews"[\s\S]*\}/);
        if (match) parsed = JSON.parse(match[0]);
      }
      reviews = matchReviews(parsed, agentOutputs);
      if (!reviews.some(Boolean)) onEvent({ type: 'critic_error', error: 'The reviewer gave no usable review.' });
    } catch (err) {
      moeRouter.recordFailure('critic');
      logger.error('Critic agent failed', { error: err.message });
      onEvent({ type: 'critic_error', error: err.message });
    }

    const items = agentOutputs.map((o, i) => ({ taskId: o.taskId, agent: o.agent, review: reviews[i], result: o.result }));
    for (const r of items) if (r.review) onEvent({ type: 'critic_review', taskId: r.taskId, agent: r.agent, review: r.review });
    onEvent({ type: 'critic_done', reviewed: items.filter((r) => r.review).length });
    return items;
  }
}

module.exports = new CriticAgent();
module.exports.matchReviews = matchReviews;

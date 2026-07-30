const { callLLM } = require('./llm-call');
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
Include exactly one review object per output id. "approved" = no changes, "changes_requested" = minor, "rejected" = major problems.`;

const DEFAULT_REVIEW = (summary) => ({
  scores: { correctness: 7, completeness: 7, consistency: 7, quality: 7, security: 8 },
  issues: [], suggestions: [], verdict: 'changes_requested',
  summary: (summary || 'Could not parse structured review').substring(0, 200),
});

class CriticAgent {
  async review(agentOutputs, originalQuery, tasks, onEvent, signal, modelPref) {
    if (onEvent) onEvent({ type: 'critic_start' });
    if (!agentOutputs.length) {
      if (onEvent) onEvent({ type: 'critic_done', reviews: [] });
      return [];
    }

    const expert = moeRouter.selectExpert('critic', originalQuery, modelPref);

    const outputsText = agentOutputs.map((o) => {
      const task = tasks.find(t => t.id === o.taskId);
      return `### Output id=${o.taskId} (agent=${o.agent})\nTask: ${task ? task.description : o.taskId}\n${(o.result || '').substring(0, 3500)}`;
    }).join('\n\n');

    let reviewsById = {};
    try {
      const result = await callLLM({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        retries: 1,
        signal,
        messages: [
          { role: 'system', content: CRITIC_PROMPT },
          { role: 'user', content: `Original Query: ${originalQuery}\n\n${outputsText}\n\nReturn the JSON with one review per output id.` },
        ],
        temperature: 0.2,
        maxTokens: 1400,
        responseFormat: 'json_object',
      });

      let parsed;
      try {
        parsed = JSON.parse(result.replace(/```json\s*/gi, '').replace(/```/g, '').trim());
      } catch (e) {
        const match = result.match(/\{[\s\S]*"reviews"[\s\S]*\}/);
        if (match) parsed = JSON.parse(match[0]);
      }
      for (const r of (parsed && parsed.reviews) || []) {
        if (r && r.id != null) reviewsById[String(r.id)] = r;
      }
    } catch (err) {
      moeRouter.recordFailure('critic');
      logger.error('Critic agent failed', { error: err.message });
    }

    const reviewItems = agentOutputs.map((o) => {
      const review = reviewsById[String(o.taskId)] || DEFAULT_REVIEW();
      if (onEvent) onEvent({ type: 'critic_review', taskId: o.taskId, agent: o.agent, review });
      return { taskId: o.taskId, agent: o.agent, review, result: o.result };
    });

    if (onEvent) onEvent({ type: 'critic_done', reviews: reviewItems.map(r => ({ taskId: r.taskId, agent: r.agent, verdict: r.review?.verdict || 'unknown' })) });
    return reviewItems;
  }
}

module.exports = new CriticAgent();

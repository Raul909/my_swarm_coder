const { callLLM } = require('./llm-call');
const moeRouter = require('./moe-router');
const logger = require('../logger');

const CRITIC_PROMPT = `You are the MoA Critic Agent. Your role is to review and provide constructive feedback on outputs from other agents.

For each piece of content you review, evaluate:
1. Correctness - Is it technically accurate?
2. Completeness - Does it fully address the task?
3. Consistency - Is it consistent with the original query?
4. Quality - Is it well-structured and clear?
5. Security - Are there any security concerns?

Output your review as JSON:
{
  "scores": { "correctness": 0-10, "completeness": 0-10, "consistency": 0-10, "quality": 0-10, "security": 0-10 },
  "issues": ["list of specific issues"],
  "suggestions": ["list of improvements"],
  "verdict": "approved|changes_requested|rejected",
  "summary": "brief overall assessment"
}

Be thorough but fair. "approved" means no changes needed. "changes_requested" means minor fixes. "rejected" means major problems.
Respond with ONLY the JSON object — no prose, no markdown fences. Keep issues/suggestions to at most 3 short items each so the review returns quickly.`;

class CriticAgent {
  async review(agentOutputs, originalQuery, tasks, onEvent, signal, modelPref) {
    if (onEvent) onEvent({ type: 'critic_start' });

    const expert = moeRouter.selectExpert('critic', originalQuery, modelPref);

    const reviewItems = await Promise.all(agentOutputs.map(async (output) => {
      const task = tasks.find(t => t.id === output.taskId);
      const messages = [
        { role: 'system', content: CRITIC_PROMPT },
        { role: 'user', content: [
          `Original Query: ${originalQuery}`,
          `Task: ${task ? task.description : output.taskId}`,
          `Agent Output (${output.agent}):`,
          (output.result || '').substring(0, 6000),
        ].join('\n\n') },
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
          temperature: 0.2,
          maxTokens: 1024,
        });

        let review;
        try {
          const cleaned = result.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
          review = JSON.parse(cleaned);
        } catch (e) {
          const match = result.match(/\{[\s\S]*"scores"[\s\S]*\}/);
          if (match) review = JSON.parse(match[0]);
          else {
            review = {
              scores: { correctness: 7, completeness: 7, consistency: 7, quality: 7, security: 8 },
              issues: ['Could not parse structured review'],
              suggestions: [],
              verdict: 'changes_requested',
              summary: result.substring(0, 300),
            };
          }
        }

        if (onEvent) onEvent({ type: 'critic_review', taskId: output.taskId, agent: output.agent, review });
        return { taskId: output.taskId, agent: output.agent, review, result: output.result };
      } catch (err) {
        moeRouter.recordFailure('critic');
        logger.error('Critic agent failed', { taskId: output.taskId, error: err.message });
        return { taskId: output.taskId, agent: output.agent, review: null, result: output.result };
      }
    }));

    if (onEvent) onEvent({ type: 'critic_done', reviews: reviewItems.map(r => ({ taskId: r.taskId, agent: r.agent, verdict: r.review?.verdict || 'unknown' })) });
    return reviewItems;
  }
}

module.exports = new CriticAgent();

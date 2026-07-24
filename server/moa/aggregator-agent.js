const { callLLM } = require('./llm-call');
const moeRouter = require('./moe-router');
const logger = require('../logger');

const AGGREGATOR_PROMPT = `You are the MoA Aggregator Agent. Your role is to synthesize outputs from multiple specialist agents into a single coherent final response.

Given the original query, the agent outputs, and reviews from the critic, produce a unified response that:
1. Directly answers the original query
2. Integrates the best parts of each agent's output
3. Addresses any issues identified by the critic
4. Removes redundancy and contradiction
5. Presents a clear, structured final answer

Output the final response as a well-formatted, complete answer. No meta-commentary.`;

class AggregatorAgent {
  async aggregate(agentOutputs, reviews, originalQuery, plan, onEvent, signal, modelPref, retrievedContext = '') {
    if (onEvent) onEvent({ type: 'aggregator_start' });

    const expert = moeRouter.selectExpert('aggregator', originalQuery, modelPref);

    const outputsText = agentOutputs.map(o => {
      const task = plan.tasks.find(t => t.id === o.taskId);
      return `[${o.agent.toUpperCase()} AGENT - ${task ? task.description : o.taskId}]\n${o.result.substring(0, 4000)}`;
    }).join('\n\n---\n\n');

    const reviewsText = reviews.filter(r => r.review).map(r => {
      return `[REVIEW - ${r.agent}] ${r.review.verdict}: ${r.review.summary}\nIssues: ${(r.review.issues || []).join(', ')}`;
    }).join('\n');

    const messages = [
      { role: 'system', content: AGGREGATOR_PROMPT },
      { role: 'user', content: [
        `Original Query: ${originalQuery}`,
        retrievedContext ? `\n${retrievedContext.substring(0, 3000)}` : '',
        `\nAgent Outputs:\n${outputsText}`,
        reviewsText ? `\nCritic Reviews:\n${reviewsText}` : '',
        '\nProduce the final integrated response. Ground it in the retrieved codebase/knowledge context where relevant:',
      ].join('\n') },
    ];

    try {
      let fullText = '';
      const result = await callLLM({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        retries: 1,
        signal,
        messages,
        temperature: 0.2,
        maxTokens: 8192,
        onChunk: onEvent ? (chunk) => {
          fullText += chunk;
          onEvent({ type: 'aggregator_chunk', content: chunk });
        } : undefined,
      });

      if (onEvent) onEvent({ type: 'aggregator_done', tokens: (result || fullText).length });
      return result || fullText;
    } catch (err) {
      moeRouter.recordFailure('aggregator');
      logger.error('Aggregator agent failed', { error: err.message });
      if (onEvent) onEvent({ type: 'aggregator_error', error: err.message });
      return agentOutputs.map(o => o.result).join('\n\n');
    }
  }
}

module.exports = new AggregatorAgent();

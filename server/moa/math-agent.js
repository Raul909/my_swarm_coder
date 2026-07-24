const { callLLM } = require('./llm-call');
const moeRouter = require('./moe-router');
const logger = require('../logger');

// "detailed thinking on" enables nemotron-super's chain-of-thought (<think>…</think>),
// which llm-call routes to the reasoning track for real think-out-loud.
const MATH_PROMPT = `detailed thinking on

You are the MoA Math & Reasoning Agent. Your role is to solve algorithmic, mathematical, and logical problems.

Given a task description, provide a rigorous solution with reasoning.

Guidelines:
- Show step-by-step reasoning
- Prove correctness where applicable
- Analyze time/space complexity
- Use formal notation when helpful
- Output the final answer clearly
- For code, provide the algorithm/pseudocode`;

class MathAgent {
  async execute(task, query, researchContext, onEvent, signal, modelPref) {
    const expert = moeRouter.selectExpert('math', task.description, modelPref);
    if (onEvent) onEvent({ type: 'math_start', taskId: task.id, description: task.description, model: expert.model, provider: expert.provider });

    const messages = [
      { role: 'system', content: MATH_PROMPT },
      { role: 'user', content: [
        `Query: ${query}`,
        `Task: ${task.description}`,
        researchContext ? `Context:\n${researchContext.substring(0, 4000)}` : null,
      ].filter(Boolean).join('\n\n') },
    ];

    try {
      let fullText = '';
      const result = await callLLM({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        signal,
        messages,
        temperature: 0.2,
        maxTokens: 3072,
        onChunk: onEvent ? (chunk) => {
          fullText += chunk;
          onEvent({ type: 'math_chunk', taskId: task.id, content: chunk });
        } : undefined,
        onReasoning: onEvent ? (r) => onEvent({ type: 'agent_reasoning', taskId: task.id, agent: 'math', content: r }) : undefined,
      });

      if (onEvent) onEvent({ type: 'math_done', taskId: task.id, result: result || fullText, tokens: (result || fullText).length });
      return result || fullText;
    } catch (err) {
      moeRouter.recordFailure('math');
      logger.error('Math agent failed', { taskId: task.id, error: err.message });
      if (onEvent) onEvent({ type: 'math_error', taskId: task.id, error: err.message });
      return `Math/Reasoning failed for task "${task.description}": ${err.message}`;
    }
  }
}

module.exports = new MathAgent();

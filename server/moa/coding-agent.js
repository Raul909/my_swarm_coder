const { callLLM } = require('./llm-call');
const moeRouter = require('./moe-router');
const logger = require('../logger');

const CODING_PROMPT = `You are the MoA Coding Agent. Your role is to write production-ready code.

Given a task description and any research context, implement the requested code.

Guidelines:
- Output complete, working code with standard Markdown code blocks
- Include all necessary imports and dependencies
- Handle errors appropriately
- Follow the project's existing conventions
- Do NOT explain the code unless asked
- Output ONLY code and essential comments`;

class CodingAgent {
  async execute(task, query, researchContext, onEvent, signal, modelPref) {
    const expert = moeRouter.selectExpert('coding', task.description, modelPref);
    if (onEvent) onEvent({ type: 'coding_start', taskId: task.id, description: task.description, model: expert.model, provider: expert.provider });

    const messages = [
      { role: 'system', content: CODING_PROMPT },
      { role: 'user', content: [
        `Query: ${query}`,
        `Task: ${task.description}`,
        researchContext ? `Research Context:\n${researchContext.substring(0, 6000)}` : null,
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
        temperature: 0.1,
        maxTokens: 8192,
        onChunk: onEvent ? (chunk) => {
          fullText += chunk;
          onEvent({ type: 'coding_chunk', taskId: task.id, content: chunk });
        } : undefined,
        onReasoning: onEvent ? (r) => onEvent({ type: 'agent_reasoning', taskId: task.id, agent: 'coding', content: r }) : undefined,
      });

      if (onEvent) onEvent({ type: 'coding_done', taskId: task.id, result: result || fullText, tokens: (result || fullText).length });
      return result || fullText;
    } catch (err) {
      moeRouter.recordFailure('coding');
      logger.error('Coding agent failed', { taskId: task.id, error: err.message });
      if (onEvent) onEvent({ type: 'coding_error', taskId: task.id, error: err.message });
      return `Coding failed for task "${task.description}": ${err.message}`;
    }
  }
}

module.exports = new CodingAgent();

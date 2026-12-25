const { runWorker } = require('./worker');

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
  execute(task, query, context, onEvent, signal, modelPref) {
    return runWorker({ agent: 'math', system: MATH_PROMPT, temperature: 0.2, maxTokens: 4096 }, task, query, context, onEvent, signal, modelPref);
  }
}

module.exports = new MathAgent();

const { callToEnd } = require('./llm-call');
const { share, fit, conversation, sections } = require('./prompt');
const { PartSplicer } = require('./splice');
const moeRouter = require('./moe-router');
const logger = require('../logger');

const AGGREGATOR_PROMPT = `You are the MoA Aggregator Agent. Several specialists have each done a part of what the user asked for. Write the one answer the user reads.

Placing a part:
- To put a part into the answer exactly as it was written, write its marker alone on a line, without a code fence, for example [[part-1]]. The marker is replaced with the full text of the part.
- Use markers for code and for everything long. Never retype them: it is slow and it introduces mistakes. A part may be shown to you shortened; its marker always gives all of it.
- Rewrite a part yourself only when it is short, when parts repeat or contradict each other, or when the review found a mistake that is not fixed yet. Leave its marker out then.

The answer:
- Answers the request directly and completely, in the order that helps the user most.
- Around the markers it holds only what the user needs: how the parts fit together, how to use them, what to watch out for.
- Never mentions agents, parts, markers or reviews.`;

/** What a review means for the final answer, in a line. */
function verdictLine(name, review) {
  if (!review) return '';
  const issues = (review.issues || []).filter(Boolean).join('; ');
  if (review.verdict === 'approved') return `${name}: approved.`;
  if (review.verdict === 'revised') return `${name}: had mistakes, which its author has corrected in the text you have.`;
  return `${name}: ${review.verdict === 'rejected' ? 'has serious problems that are not fixed' : 'small changes suggested'}. ${review.summary || ''}${issues ? ` Issues: ${issues}` : ''}`;
}

class AggregatorAgent {
  /** Combines the outputs into one answer. `context` is { history, skills, retrieved }. */
  async aggregate(agentOutputs, reviews, originalQuery, plan, onEvent, signal, modelPref, context = {}) {
    const titled = agentOutputs.map((o, i) => ({
      ...o,
      name: `part-${i + 1}`,
      title: (plan.tasks.find((t) => t.id === o.taskId) || {}).description || o.taskId,
    }));
    const parts = new Map(titled.map((o) => [o.name, o.result]));
    const reviewOf = (o) => (reviews.find((r) => r.taskId === o.taskId) || {}).review;
    const expert = moeRouter.selectExpert('aggregator', originalQuery, modelPref);
    onEvent({ type: 'aggregator_start', provider: expert.provider, model: expert.model });

    const emit = (content) => onEvent({ type: 'aggregator_chunk', content });
    let splicer = new PartSplicer(parts, emit);
    let shortened = new Set();       // parts the model could not read in full
    const info = {};
    try {
      await callToEnd({
        provider: expert.provider,
        model: expert.model,
        fallbackModels: expert.fallbackModels,
        timeoutMs: expert.timeoutMs,
        retries: 1,
        signal,
        info,
        tally: modelPref && modelPref.tally,
        messages: (room) => {
          const verdicts = titled.map((o) => verdictLine(o.name, reviewOf(o))).filter(Boolean).join('\n');
          const ask = [
            verdicts ? `[WHAT THE REVIEW FOUND]\n${fit(verdicts, room * 0.15)}` : '',
            `[THE USER'S REQUEST]\n${fit(originalQuery, room * 0.25)}`,
            'Write the final answer now. Use the markers for code and long parts.',
          ].filter(Boolean).join('\n\n');
          const before = sections(room * 0.25, [
            { title: 'CONVERSATION SO FAR', text: conversation(context.history), weight: 2, head: 0.3 },
            { title: 'SKILLS TO FOLLOW', text: context.skills, weight: 2 },
            { title: 'FROM THE PROJECT AND EARLIER WORK', text: context.retrieved, weight: 1 },
          ]);
          const heads = titled.map((o) => `### [[${o.name}]] (${o.agent}): ${fit(o.title, 300)}\n`);
          const left = room - AGGREGATOR_PROMPT.length - ask.length - before.length - heads.join('').length - 40;
          const shown = share(left, titled.map((o) => ({ text: o.result })));
          shortened = new Set(titled.filter((o, i) => shown[i] !== o.result).map((o) => o.name));
          return [
            { role: 'system', content: AGGREGATOR_PROMPT },
            { role: 'user', content: [before, ...heads.map((h, i) => h + shown[i]), ask].filter(Boolean).join('\n\n') },
          ];
        },
        temperature: 0.2,
        maxTokens: 8192,
        onChunk: (c) => splicer.push(c),
        onRestart: () => {
          splicer = new PartSplicer(parts, emit);
          onEvent({ type: 'aggregator_restart' });
        },
      });
      splicer.end();
    } catch (err) {
      if (!signal || !signal.aborted) {
        moeRouter.recordFailure('aggregator');
        logger.error('Aggregator agent failed', { error: err.message });
        onEvent({ type: 'aggregator_error', error: err.message });
      }
      // The parts are the work. Without anyone to combine them they are the answer.
      onEvent({ type: 'aggregator_restart' });
      const all = titled.map((o) => `### ${o.title}\n\n${o.result}`).join('\n\n');
      emit(all);
      return all;
    }

    // Code must not get lost. It did when the model left a part out that it could not read in
    // full (it cannot have rewritten what it never saw), or wrote an answer without any code.
    let text = splicer.text;
    const noCode = !/```/.test(text);
    for (const o of titled) {
      if (o.agent !== 'coding' || splicer.used.has(o.name)) continue;
      if (!noCode && !shortened.has(o.name) && !info.truncated) continue;
      const extra = `${text.endsWith('\n') ? '\n' : '\n\n'}### ${o.title}\n\n${o.result.trim()}\n`;
      text += extra;
      emit(extra);
    }
    onEvent({ type: 'aggregator_done', truncated: !!info.truncated });
    return text.trim();
  }
}

module.exports = new AggregatorAgent();

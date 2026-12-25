const { callLLM } = require('./llm-call');
const { runWorker } = require('./worker');
const codeExecutor = require('../code-executor');
const logger = require('../logger');

// Auto-running model-generated code is powerful but is arbitrary local code execution,
// so it stays OFF unless explicitly enabled. Enable with:  MOA_EXEC_REPAIR=1
const EXEC_REPAIR_ON = /^(1|true|yes|on)$/i.test(process.env.MOA_EXEC_REPAIR || '');
const RUNNABLE = { python: 'python', py: 'python', javascript: 'javascript', js: 'javascript', node: 'javascript' };

const CODING_PROMPT = `You are the MoA Coding Agent. Your role is to write production-ready code.

Given a task and what is already known about it, implement the requested code.

Guidelines:
- Output complete, working code with standard Markdown code blocks
- When there is more than one file, put its path on the line above its code block
- Include all necessary imports and dependencies
- Handle errors appropriately
- Follow the project's existing conventions
- Do NOT explain the code unless asked
- Output ONLY code and essential comments`;

class CodingAgent {
  async execute(task, query, context, onEvent, signal, modelPref) {
    const out = await runWorker({ agent: 'coding', system: CODING_PROMPT, temperature: 0.1, maxTokens: 8192 }, task, query, context, onEvent, signal, modelPref);
    // Execute→observe→repair: run the snippet, and on a runtime error do ONE repair
    // pass that feeds the error back. Gated + skipped in fast mode (adds a run + a call).
    if (EXEC_REPAIR_ON && !(modelPref && modelPref.speed === 'fast')) {
      out.text = await this._verifyAndRepair(out.text, task, query, out, signal, onEvent);
    }
    return out;
  }

  // Pull the first fenced code block + its language tag.
  _extractBlock(text) {
    const m = /```(\w+)?\s*\n([\s\S]*?)```/.exec(text || '');
    if (!m) return null;
    return { lang: (m[1] || '').toLowerCase(), code: m[2], start: m.index, end: m.index + m[0].length };
  }

  // Only run self-contained demo scripts — something that actually produces output —
  // so we don't execute library/framework fragments that error purely on missing deps.
  _isRunnableDemo(lang, code) {
    if (lang === 'python') return /(^|\n)\s*(print\(|if\s+__name__\s*==)/.test(code);
    if (lang === 'javascript') return /console\.(log|error|info)\(/.test(code);
    return false;
  }

  async _verifyAndRepair(text, task, query, author, signal, onEvent) {
    try {
      const block = this._extractBlock(text);
      if (!block) return text;
      const lang = RUNNABLE[block.lang];
      const code = block.code.trim();
      if (!lang || code.length < 20 || code.length > 8000 || !this._isRunnableDemo(lang, code)) return text;

      const emit = (content) => onEvent && onEvent({ type: 'agent_reasoning', taskId: task.id, agent: 'coding', content });
      emit(`\n⟳ Verifying: running the generated ${lang} snippet…`);
      const run = await codeExecutor.execute(lang, code);

      // A clean run (no process error, no traceback in stderr) → ship as-is.
      const stderrErr = run.stderr && /\b(Error|Exception|Traceback|SyntaxError)\b/.test(run.stderr);
      if (run.ok && !stderrErr) { emit(' ✓ ran clean.'); return text; }
      if (run.unsupported) return text;

      const errText = (run.error ? run.error + '\n' : '') + (run.stderr || '');
      emit(` ✗ runtime error:\n${errText.slice(0, 400)}\n↻ Repairing…`);

      const revised = await callLLM({
        provider: author.provider,
        model: author.model,
        signal,
        temperature: 0.1,
        maxTokens: 8192,
        messages: [
          { role: 'system', content: `You are a debugging agent. The ${lang} code below failed at runtime. Return ONLY the corrected, complete code in a single fenced \`\`\`${lang} block — no prose.` },
          { role: 'user', content: `Task: ${task.description}\n\nCode:\n\`\`\`${lang}\n${code}\n\`\`\`\n\nRuntime error:\n${errText.slice(0, 1500)}` },
        ],
      });

      const fixed = this._extractBlock(revised);
      const fixedCode = fixed ? fixed.code.trim() : (revised || '').trim();
      if (!fixedCode) return text;
      emit(' ✓ repaired.');
      // Splice the fix back into the original answer, preserving any surrounding prose.
      return text.slice(0, block.start) + '```' + lang + '\n' + fixedCode + '\n```' + text.slice(block.end);
    } catch (e) {
      logger.warn('Verify/repair skipped', { taskId: task.id, error: e.message });
      return text;
    }
  }
}

module.exports = new CodingAgent();

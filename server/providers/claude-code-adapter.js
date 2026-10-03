'use strict';

// ─── Claude Code as a chat model ─────────────────────────────────────────────
// When the user picks a Claude model in Simple chat (or MoA falls back to it), the reply
// comes from the user's own Claude Code install in headless mode, with no tools and its
// agent system prompt replaced by ours — a plain completion, billed to the user's Claude
// login, with exact token counts and cost straight from Claude Code's result event.
//
// Before this, the router could pick "claude" but streamLLM had no branch for it: the
// request went to openrouter.ai with the config-dir path as a Bearer token and failed.
//
// The full agent — tools, edits, sessions, resume — is server/claude/agent.js.

const cli = require('../claude/cli');
const registry = require('./provider-registry');

/** Flatten an OpenAI-style conversation into a system prompt and one user prompt. */
function toPrompt(messages = []) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const turns = messages.filter((m) => m.role !== 'system');
  const last = turns[turns.length - 1];
  const earlier = turns.slice(0, -1);
  let prompt = '';
  if (earlier.length) {
    prompt += '<conversation_so_far>\n';
    for (const m of earlier) prompt += `<${m.role}>\n${m.content}\n</${m.role}>\n`;
    prompt += '</conversation_so_far>\n\n';
  }
  prompt += last ? String(last.content) : '';
  return { system, prompt };
}

/**
 * Same contract as llm/stream.js streamChat: resolves { text, reasoning, usage, ttftMs,
 * durationMs, tps, costUsd } or rejects with an Error carrying statusCode.
 */
function claudeChat({ account, model, messages, signal, onToken, onReasoning, ttftBudgetMs = 60000 }) {
  const { system, prompt } = toPrompt(messages);
  if (!prompt.trim()) return Promise.reject(Object.assign(new Error('Empty prompt'), { statusCode: 400 }));
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', '', '--max-turns', '1', '--no-session-persistence'];
  if (system) args.push('--system-prompt', system);
  if (model && model !== 'default') args.push('--model', model);

  const start = Date.now();
  let ttftMs = 0;
  let text = '';
  let reasoning = '';
  let firstTimer = null;

  const { proc, done } = cli.run(args, {
    configDir: account && account.key,
    onEvent: (ev) => {
      if (ev.parent) return;
      if (ev.type === 'text') {
        if (!ttftMs) { ttftMs = Date.now() - start; clearTimeout(firstTimer); }
        text += ev.text;
        if (onToken) onToken(ev.text);
      } else if (ev.type === 'thinking') {
        if (!ttftMs) { ttftMs = Date.now() - start; clearTimeout(firstTimer); }
        reasoning += ev.text;
        if (onReasoning) onReasoning(ev.text);
      } else if (ev.type === 'rate_limit') {
        require('../usage/ledger').noteRateLimit(ev.info, account && account.key);
      }
    },
  });

  return new Promise((resolve, reject) => {
    if (!proc) return done.catch((e) => reject(Object.assign(e, { statusCode: 503 })));
    const onAbort = () => { cli.stop(proc); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    firstTimer = setTimeout(() => {
      if (ttftMs) return;
      cli.stop(proc);
      reject(Object.assign(new Error(`Claude Code sent nothing within ${Math.round(ttftBudgetMs / 1000)}s`), { statusCode: 408, latencyMs: ttftBudgetMs }));
    }, ttftBudgetMs);
    done.then(({ result, stderr, code }) => {
      clearTimeout(firstTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (!result || result.isError) {
        const msg = (result && result.result) || stderr || `claude exited with code ${code}`;
        const limited = /rate.?limit|usage limit|429/i.test(msg);
        const auth = /log ?in|auth|credential|401/i.test(msg);
        return reject(Object.assign(new Error(`Claude Code: ${String(msg).slice(0, 300)}`), {
          statusCode: limited ? 429 : auth ? 401 : 502, latencyMs: Date.now() - start,
        }));
      }
      if (!text && result.result) { text = result.result; if (onToken) onToken(text); }
      const usage = cli.ledgerUsage(result);
      usage.totalTokens = usage.promptTokens + usage.completionTokens;
      const durationMs = Date.now() - start;
      resolve({
        text, reasoning, usage, costUsd: usage.costUsd, ttftMs: ttftMs || durationMs, durationMs,
        tps: Math.round(usage.completionTokens / Math.max(0.05, (durationMs - (ttftMs || durationMs)) / 1000)),
        model,
      });
    }, (err) => {
      clearTimeout(firstTimer);
      reject(Object.assign(err, { statusCode: 503, latencyMs: Date.now() - start }));
    });
  });
}

/** Legacy MoA interface: resolve the full text, stream chunks through onChunk. */
async function callClaude({ messages, prompt, onChunk, onDone, onReasoning, signal, model = 'sonnet' }) {
  const account = registry.nextKey('claude');
  if (!account) throw new Error('No Claude Code login found (~/.claude)');
  const msgs = messages || [{ role: 'user', content: prompt || '' }];
  const out = await claudeChat({ account, model, messages: msgs, signal, onToken: onChunk, onReasoning });
  registry.report('claude', account.id, true, 200, out.ttftMs, out.usage.totalTokens);
  if (onDone) onDone(out.text);
  return out.text;
}

function isClaudeAvailable() { return cli.isAvailable(); }

async function probe() {
  if (!cli.isAvailable()) return { ok: false, error: 'CLI not installed' };
  return { ok: !!registry.peekKey('claude'), version: cli.version(), accounts: registry.totalCount('claude') };
}

module.exports = { claudeChat, callClaude, probe, isClaudeAvailable, toPrompt };

'use strict';

// ─── Claude Code Headless Multi-Account Adapter ──────────────────────────────
// Runs Claude Code as a subprocess in headless mode (`claude -p "..." --output-format stream-json`)
// and parses the NDJSON stream. Each "account" is a separate CLAUDE_CONFIG_DIR,
// allowing rotation across multiple logged-in Claude Code sessions.
//
// The adapter conforms to the same callLLM() interface as the HTTP providers so
// the MoA orchestrator and the main chat endpoint can use it interchangeably.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const logger = require('../logger');
const registry = require('./provider-registry');

// Locate the claude binary — prefer a local install, then global
const CLAUDE_BIN = (() => {
  const local = path.join(__dirname, '..', '..', 'node_modules', '.bin', 'claude');
  if (fs.existsSync(local)) return local;
  return 'claude'; // rely on PATH
})();

// Check whether claude is installed
let _claudeAvailable = null;
function isClaudeAvailable() {
  if (_claudeAvailable !== null) return _claudeAvailable;
  try {
    const { execFileSync } = require('child_process');
    execFileSync(CLAUDE_BIN, ['--version'], { encoding: 'utf8', timeout: 5000 });
    _claudeAvailable = true;
  } catch (err) {
    _claudeAvailable = false;
    logger.info('Claude Code CLI not found — Claude adapter disabled');
  }
  return _claudeAvailable;
}

/**
 * Call Claude Code in headless mode with multi-account rotation.
 *
 * @param {Object} opts
 * @param {string} opts.prompt       - The prompt to send
 * @param {Array}  opts.messages     - OpenAI-format messages (last user message used as prompt)
 * @param {Function} opts.onChunk    - Streaming callback (text chunk)
 * @param {Function} opts.onDone     - Completion callback (full text)
 * @param {Function} opts.onReasoning - Reasoning/thinking callback
 * @param {number} opts.maxTokens    - Max tokens (mapped to --max-tokens)
 * @param {number} opts.timeoutMs    - Abort if no output in this time
 * @param {AbortSignal} opts.signal  - Cancellation signal
 * @returns {Promise<string>}        - The full response text
 */
async function callClaude({
  prompt, messages, onChunk, onDone, onReasoning,
  maxTokens = 4096, timeoutMs = 120000, signal,
}) {
  if (!isClaudeAvailable()) {
    throw new Error('Claude Code CLI not installed');
  }

  // Resolve the prompt from messages if not provided directly
  const resolvedPrompt = prompt || (() => {
    if (!messages || messages.length === 0) return '';
    // Build a prompt from the messages array
    const systemMsg = messages.find(m => m.role === 'system');
    const userMsgs = messages.filter(m => m.role === 'user');
    const lastUser = userMsgs[userMsgs.length - 1];
    let p = '';
    if (systemMsg) p += systemMsg.content + '\n\n';
    if (lastUser) p += lastUser.content;
    return p;
  })();

  if (!resolvedPrompt) throw new Error('No prompt provided to Claude adapter');

  // Get the next available Claude account
  const account = registry.nextKey('claude');
  if (!account) {
    throw new Error('No Claude Code accounts available');
  }

  const configDir = account.key; // For Claude, the "key" is the config directory
  const t0 = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let fullText = '';
    let lastActivity = Date.now();

    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(activityTimer);
      fn(arg);
    };

    if (signal?.aborted) return reject(new Error('Aborted'));

    // Build the claude command
    const args = [
      '-p', resolvedPrompt,
      '--output-format', 'stream-json',
    ];
    if (maxTokens) args.push('--max-turns', '1');

    const env = { ...process.env };
    // Set the config directory for this specific account
    if (configDir && configDir !== 'claude-default') {
      env.CLAUDE_CONFIG_DIR = configDir;
    }

    const proc = spawn(CLAUDE_BIN, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });

    // Activity timer — abort if no output for too long
    const activityTimer = setInterval(() => {
      if (Date.now() - lastActivity > Math.min(timeoutMs, 60000)) {
        logger.warn('Claude subprocess idle timeout', { account: account.id });
        proc.kill('SIGTERM');
        done(reject, new Error('Claude subprocess idle timeout'));
      }
    }, 5000);
    if (activityTimer.unref) activityTimer.unref();

    // Cooperative cancellation
    let onAbort = null;
    if (signal) {
      onAbort = () => {
        proc.kill('SIGTERM');
        done(reject, new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    let buf = '';
    proc.stdout.on('data', (chunk) => {
      lastActivity = Date.now();
      buf += chunk.toString();

      // Parse NDJSON lines
      const lines = buf.split('\n');
      buf = lines.pop(); // keep incomplete line

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        try {
          const event = JSON.parse(trimmed);

          if (event.type === 'assistant' && event.message) {
            // Claude streams content blocks
            const blocks = event.message.content || [];
            for (const block of blocks) {
              if (block.type === 'text' && block.text) {
                fullText += block.text;
                if (onChunk) onChunk(block.text);
              } else if (block.type === 'thinking' && block.thinking) {
                if (onReasoning) onReasoning(block.thinking);
              }
            }
          } else if (event.type === 'content_block_delta') {
            // Streaming delta
            const delta = event.delta || {};
            if (delta.type === 'text_delta' && delta.text) {
              fullText += delta.text;
              if (onChunk) onChunk(delta.text);
            } else if (delta.type === 'thinking_delta' && delta.thinking) {
              if (onReasoning) onReasoning(delta.thinking);
            }
          } else if (event.type === 'result') {
            // Final result
            const resultText = event.result || '';
            if (resultText && !fullText.includes(resultText)) {
              fullText += resultText;
              if (onChunk) onChunk(resultText);
            }
          } else if (event.type === 'rate_limit_event' || event.type === 'error') {
            // Rate limit hit — report so registry rotates to next account
            const latency = Date.now() - t0;
            registry.report('claude', account.id, false, 429, latency);
            logger.warn('Claude rate limit event', { account: account.id, event: event.type });
            // Don't reject immediately — let the process finish if it has partial output
          }
        } catch (e) {
          // Not valid JSON — might be a log line, ignore
        }
      }
    });

    proc.on('close', (code) => {
      clearInterval(activityTimer);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch (e) {}
      }

      const latency = Date.now() - t0;

      if (fullText) {
        // We got output — report success
        const estimatedTokens = Math.ceil(fullText.length / 4);
        registry.report('claude', account.id, true, 200, latency, estimatedTokens);
        if (onDone) onDone(fullText);
        done(resolve, fullText);
      } else if (code !== 0) {
        registry.report('claude', account.id, false, 500, latency);
        const errMsg = stderrBuf.trim().slice(0, 200) || `Claude exited with code ${code}`;
        done(reject, new Error(errMsg));
      } else {
        registry.report('claude', account.id, true, 200, latency);
        if (onDone) onDone('');
        done(resolve, '');
      }
    });

    proc.on('error', (err) => {
      const latency = Date.now() - t0;
      registry.report('claude', account.id, false, 500, latency);
      done(reject, err);
    });

    // Close stdin to signal we're done writing
    proc.stdin.end();
  });
}

/** Quick check if Claude subprocess can start. */
async function probe() {
  if (!isClaudeAvailable()) return { ok: false, error: 'CLI not installed' };
  const acct = registry.nextKey('claude');
  if (!acct) return { ok: false, error: 'No Claude accounts configured' };
  return { ok: true, accounts: (registry.accounts.claude || []).length };
}

module.exports = { callClaude, probe, isClaudeAvailable };

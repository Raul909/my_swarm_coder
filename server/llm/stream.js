'use strict';

// ─── One streamed completion ─────────────────────────────────────────────────
// Transport only: one provider, one account, one model, one attempt. Routing and
// failover live in gateway.js. Everything provider-specific comes from endpoints.js, so
// there is exactly one table to keep current.
//
// Token counts are exact whenever the provider reports them: stream_options.include_usage
// asks OpenAI-compatible APIs to append a usage frame to the stream (verified on NVIDIA
// and Groq). Providers that reject the option are remembered and retried without it, and
// only then do we fall back to the chars/4 estimate — flagged `exact: false` so the usage
// dashboard can say which numbers are measured.

const http = require('http');
const https = require('https');
const endpoints = require('../providers/endpoints');
const { httpsAgent, httpAgent } = require('../net/pool');
const { isOffline } = require('../providers/availability');

const usageOptOut = new Set();
// Providers whose native JSON mode (`response_format`) is reliable enough to ask for.
const JSON_MODE = ['groq', 'gemini', 'openrouter', 'moonshot', 'cohere', 'openai', 'deepseek', 'mistral'];
const MAX_ERROR_BODY = 4096;

const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

function parseRetryAfter(header) {
  if (!header) return 0;
  const secs = parseInt(header, 10);
  if (Number.isFinite(secs) && String(secs) === String(header).trim()) return Math.max(0, secs * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

/**
 * Splits <think>…</think> chain-of-thought (DeepSeek-R1 style, inline in content) from the
 * visible answer. Holds back a possible partial tag that straddles two chunks.
 */
class ThinkSplitter {
  constructor(onText, onThink) {
    this.onText = onText; this.onThink = onThink;
    this.inThink = false; this.carry = '';
  }

  push(text) {
    let s = this.carry + text;
    this.carry = '';
    // Hold back exactly the longest suffix that could be the start of a tag. (Holding a
    // fixed 8 characters re-split tags that had already arrived whole, leaking reasoning
    // into the visible answer when a chunk ended mid-"</think>".)
    let keep = 0;
    for (const tag of ['<think>', '</think>']) {
      for (let i = Math.min(tag.length - 1, s.length); i > keep; i--) {
        if (s.endsWith(tag.slice(0, i))) { keep = i; break; }
      }
    }
    if (keep) { this.carry = s.slice(-keep); s = s.slice(0, -keep); }
    while (s.length) {
      if (!this.inThink) {
        const i = s.indexOf('<think>');
        if (i === -1) { this.onText(s); return; }
        if (i > 0) this.onText(s.slice(0, i));
        this.inThink = true; s = s.slice(i + 7);
      } else {
        const j = s.indexOf('</think>');
        if (j === -1) { this.onThink(s); return; }
        if (j > 0) this.onThink(s.slice(0, j));
        this.inThink = false; s = s.slice(j + 8);
      }
    }
  }

  flush() {
    if (!this.carry) return;
    const s = this.carry; this.carry = '';
    if (this.inThink) this.onThink(s); else this.onText(s);
  }
}

function normalizeUsage(u) {
  if (!u) return null;
  const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
  const completion = u.completion_tokens ?? u.output_tokens ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? 0,
    cachedTokens: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0,
    exact: true,
  };
}

function makeError(message, fields) {
  return Object.assign(new Error(message), fields);
}

/**
 * Stream one chat completion.
 * Resolves { text, reasoning, usage, ttftMs, durationMs, tps, model }.
 * Rejects with an Error carrying statusCode, retryAfterMs, latencyMs and body — or an
 * AbortError when `signal` fires (the client went away), which callers must not treat
 * as a provider failure.
 */
function streamChat(opts) {
  const ep = endpoints.get(opts.provider);
  if (!ep) return Promise.reject(makeError(`Unknown provider "${opts.provider}"`, { statusCode: 0 }));
  if (ep.subprocess) return require('../providers/claude-code-adapter').claudeChat(opts);
  return attempt(opts, ep, ep.usage && !usageOptOut.has(opts.provider));
}

function attempt(opts, ep, withUsage) {
  const {
    provider, account, model, messages, temperature = 0.2, maxTokens = 4096,
    signal, ttftBudgetMs = 9000, idleTimeoutMs, totalTimeoutMs, onToken, onReasoning, responseFormat,
  } = opts;
  const totalMs = totalTimeoutMs || (ep.local ? 600000 : 300000);

  const body = {
    model: endpoints.wireModel(provider, model),
    messages,
    temperature: ep.maxTemperature != null ? Math.min(temperature, ep.maxTemperature) : temperature,
    max_tokens: maxTokens,
    stream: true,
  };
  if (withUsage) body.stream_options = { include_usage: true };
  if (responseFormat && JSON_MODE.includes(provider)) body.response_format = typeof responseFormat === 'string' ? { type: responseFormat } : responseFormat;
  const payload = JSON.stringify(body);

  const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Accept: 'text/event-stream' };
  if (ep.auth !== 'none') headers.Authorization = `Bearer ${account.key}`;
  Object.assign(headers, ep.headers || {});

  const isHttp = ep.protocol === 'http';
  const mod = isHttp ? http : https;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeError('Aborted', { name: 'AbortError' }));
    const start = Date.now();
    let ttftMs = 0;
    let text = '';
    let reasoning = '';
    let usage = null;
    let settled = false;
    let firstTokenTimer = null;
    let totalTimer = null;
    // A body that just stops is a cut stream, not an answer: it only counts as finished when
    // the provider said so, with [DONE] or a finish_reason on a choice.
    let sawDone = false;
    let finishReason = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(firstTokenTimer);
      clearTimeout(totalTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      req.destroy();
      finish(reject, makeError('Aborted', { name: 'AbortError', latencyMs: Date.now() - start }));
    };
    const markFirst = () => {
      if (ttftMs) return;
      ttftMs = Date.now() - start;
      clearTimeout(firstTokenTimer);
    };

    const splitter = new ThinkSplitter(
      (t) => { markFirst(); text += t; if (onToken) onToken(t); },
      (t) => { markFirst(); reasoning += t; if (onReasoning) onReasoning(t); },
    );

    const req = mod.request({
      hostname: ep.host, port: ep.port || (isHttp ? 80 : 443), path: ep.path, method: 'POST',
      headers, agent: isHttp ? httpAgent : httpsAgent,
    }, (res) => {
      if (res.statusCode !== 200) {
        let errBody = '';
        res.on('data', (c) => { if (errBody.length < MAX_ERROR_BODY) errBody += c; });
        res.on('end', () => {
          if (settled) return;
          // Some OpenAI-compatible APIs reject stream_options outright. Remember that and
          // go again without it — this is not a provider failure, and must not lock the
          // model out or cool the key down.
          if (withUsage && res.statusCode === 400 && /stream_options|include_usage/i.test(errBody)) {
            usageOptOut.add(provider);
            settled = true;
            clearTimeout(firstTokenTimer);
            clearTimeout(totalTimer);
            if (signal) signal.removeEventListener('abort', onAbort);
            attempt(opts, ep, false).then(resolve, reject);
            return;
          }
          finish(reject, makeError(`${ep.name} returned HTTP ${res.statusCode}: ${errBody.slice(0, 400)}`, {
            statusCode: res.statusCode,
            retryAfterMs: parseRetryAfter(res.headers['retry-after']),
            latencyMs: Date.now() - start,
            body: errBody,
          }));
        });
        return;
      }

      let buf = '';
      res.setEncoding('utf8');
      const handleLine = (line) => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const data = t.slice(5).trim();
        if (data === '[DONE]') { sawDone = true; return; }
        if (!data) return;
        let parsed;
        try { parsed = JSON.parse(data); } catch (e) { return; }
        if (parsed.error) {
          finish(reject, makeError(`${ep.name} stream error: ${JSON.stringify(parsed.error).slice(0, 300)}`, {
            statusCode: parsed.error.code && Number(parsed.error.code) >= 400 ? Number(parsed.error.code) : 502,
            latencyMs: Date.now() - start,
          }));
          req.destroy();
          return;
        }
        const choice = parsed.choices?.[0];
        const delta = choice?.delta || {};
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const r = delta.reasoning_content || delta.reasoning || '';
        if (r) { markFirst(); reasoning += r; if (onReasoning) onReasoning(r); }
        if (delta.content) splitter.push(delta.content);
        const u = parsed.usage || parsed.x_groq?.usage || choice?.usage;
        if (u) usage = normalizeUsage(u);
      };
      res.on('data', (chunk) => {
        if (settled) return;
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) handleLine(line);
      });
      res.on('end', () => {
        if (settled) return;
        if (buf) handleLine(buf);
        if (settled) return;
        splitter.flush();
        const durationMs = Date.now() - start;
        if (!sawDone && !finishReason) {
          finish(reject, makeError(`${ep.name} stream ended before [DONE] or a finish_reason: the answer is incomplete`, {
            statusCode: 502, latencyMs: durationMs,
          }));
          return;
        }
        if (!usage) {
          usage = {
            promptTokens: estimateTokens(JSON.stringify(messages)),
            completionTokens: estimateTokens(text) + estimateTokens(reasoning),
            reasoningTokens: estimateTokens(reasoning),
            cachedTokens: 0,
            exact: false,
          };
        }
        usage.totalTokens = usage.promptTokens + usage.completionTokens;
        const genSec = Math.max(0.05, (durationMs - (ttftMs || durationMs)) / 1000);
        finish(resolve, {
          text, reasoning, usage, ttftMs: ttftMs || durationMs, durationMs, finishReason,
          tps: Math.round(usage.completionTokens / genSec), model,
        });
      });
      res.on('error', (e) => finish(reject, makeError(e.message, { statusCode: 502, latencyMs: Date.now() - start })));
      res.on('close', () => {
        if (!res.complete) finish(reject, makeError(`${ep.name} closed the stream early`, { statusCode: 502, latencyMs: Date.now() - start }));
      });
    });

    // First-token budget, scaled per provider by the caller from observed latency.
    firstTokenTimer = setTimeout(() => {
      if (ttftMs || settled) return;
      req.destroy();
      finish(reject, makeError(`${ep.name} sent no first token within ${ttftBudgetMs}ms`, { statusCode: 408, latencyMs: ttftBudgetMs }));
    }, ttftBudgetMs);

    // Idle (between-chunk) timeout once streaming has started.
    req.setTimeout(idleTimeoutMs || (ep.local ? 120000 : 60000), () => {
      req.destroy();
      finish(reject, makeError(`${ep.name} stream went idle`, { statusCode: 408, latencyMs: Date.now() - start }));
    });

    // Whole-call limit, so a provider that keeps sending a byte now and then cannot hold a
    // request open for ever (the idle timer above never fires for it).
    totalTimer = setTimeout(() => {
      req.destroy();
      finish(reject, makeError(`${ep.name} did not finish within ${Math.round(totalMs / 1000)}s`, { statusCode: 408, latencyMs: Date.now() - start }));
    }, totalMs);

    req.on('error', (e) => finish(reject, makeError(e.message, {
      statusCode: e.code === 'ECONNREFUSED' ? 503 : 502, latencyMs: Date.now() - start, offline: !ep.local && isOffline(e),
    })));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.end(payload);
  });
}

module.exports = { streamChat, ThinkSplitter, estimateTokens, parseRetryAfter, normalizeUsage, _usageOptOut: usageOptOut };

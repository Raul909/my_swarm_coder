'use strict';

// ─── Prompt compression ──────────────────────────────────────────────────────
// OmniRoute stacks a dozen compression engines and claims 78–95% on mixed workloads.
// Most of those (LLMLingua-2 semantic pruning, caveman prose rewriting, context-as-image)
// trade fidelity for tokens, and this app sends code — a rewrite that drops a decorator
// or renames a variable produces a confidently wrong answer, which is worse than a
// larger bill. So the engines here are the lossless-for-code ones only, and each states
// exactly what it is allowed to touch.
//
//   lite    whitespace and embedded blobs. Never touches indentation — collapsing
//           leading spaces would silently break every Python snippet in the history.
//   dedup   the big one for this app. A project chat re-sends the same retrieved file
//           on every turn; after the first occurrence the block becomes a short
//           back-reference that says where the original is.
//   rtk     caps oversized blocks in OLD history, keeping head and tail so the shape
//           and the conclusion survive. Never applied to the live turn.
//
// Everything is bounded to history: the system prompt, the retrieved-context block and
// the message the user just typed are passed through untouched, because those are what
// the answer is actually about.

const logger = require('../logger');

const MODES = ['off', 'lite', 'balanced', 'aggressive'];

const DEFAULTS = {
  // Blocks shorter than this are not worth a reference marker.
  minDedupChars: 320,
  // rtk keeps this much of the head and tail of an over-long block.
  rtkHeadChars: 700,
  rtkTailChars: 400,
  rtkTriggerChars: 2500,
  // Turns at the end of the conversation that are never compressed.
  preserveLastTurns: 2,
  // Data URIs / base64 blobs longer than this get elided.
  blobTriggerChars: 256,
};

const chars = (messages) => messages.reduce((n, m) => n + ((m.content || '').length), 0);

/** Cheap, stable block id for the dedup back-reference. */
function blockId(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36).slice(0, 8);
}

// ── lite ────────────────────────────────────────────────────────────────────
// Trailing whitespace, runs of blank lines, and embedded binary blobs. Leading
// whitespace is deliberately untouched.
function lite(text) {
  return text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .replace(/(data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,)[A-Za-z0-9+/=]{256,}/gi,
      (_m, prefix) => `${prefix}…[base64 elided]`)
    .replace(/\b[A-Za-z0-9+/]{512,}={0,2}\b/g, (m) => `…[${m.length}-char blob elided]`);
}

// Split a message into fenced code blocks and prose, so engines can treat them
// differently without regex-ing across a fence boundary.
function segments(text) {
  const out = [];
  const rx = /```[\s\S]*?```/g;
  let last = 0, m;
  while ((m = rx.exec(text)) !== null) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index) });
    out.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out;
}

// ── rtk ─────────────────────────────────────────────────────────────────────
// Keep the head and tail of a large block. A truncated file still tells the model what
// the file is and how it ends; the middle is what it can least often use.
function rtk(text, cfg) {
  return segments(text).map(seg => {
    if (!seg.code || seg.text.length <= cfg.rtkTriggerChars) return seg.text;
    const head = seg.text.slice(0, cfg.rtkHeadChars);
    const tail = seg.text.slice(-cfg.rtkTailChars);
    const cut = seg.text.length - cfg.rtkHeadChars - cfg.rtkTailChars;
    return `${head}\n… [${cut} chars elided from the middle of this block] …\n${tail}`;
  }).join('');
}

/**
 * Compress a message array.
 * Returns a NEW array — the caller's messages are never mutated, because they are also
 * what gets appended to conversation history.
 */
function compress(messages, opts = {}) {
  const mode = MODES.includes(opts.mode) ? opts.mode : (MODES.includes(process.env.COMPRESSION_MODE) ? process.env.COMPRESSION_MODE : 'balanced');
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  const before = chars(messages);

  if (mode === 'off' || !messages.length) {
    return { messages, stats: { mode: 'off', engines: [], beforeChars: before, afterChars: before, savedChars: 0, ratio: 0 } };
  }

  const engines = [];
  const out = messages.map(m => ({ ...m }));

  // Which messages are eligible for the history-only engines. The system prompt carries
  // the RAG block and the instructions; the tail is the live exchange.
  const lastIdx = out.length - 1;
  const protectedFrom = Math.max(0, lastIdx - (cfg.preserveLastTurns - 1));
  const isHistory = (i) => out[i].role !== 'system' && i < protectedFrom;

  // lite: applies everywhere, including the system prompt, because it cannot change
  // meaning — only trailing whitespace and blobs.
  for (const m of out) if (typeof m.content === 'string') m.content = lite(m.content);
  engines.push('lite');

  if (mode === 'balanced' || mode === 'aggressive') {
    // dedup: first occurrence stays whole and gets an anchor; later identical blocks
    // become a pointer to it. Scans oldest → newest so the anchor is always the
    // earliest copy, which is the one with the most surrounding context.
    const seen = new Map();
    let replaced = 0;
    for (let i = 0; i < out.length; i++) {
      if (!isHistory(i) || typeof out[i].content !== 'string') continue;
      out[i].content = segments(out[i].content).map(seg => {
        if (!seg.code || seg.text.length < cfg.minDedupChars) return seg.text;
        const key = seg.text.trim();
        const id = blockId(key);
        if (!seen.has(id)) {
          seen.set(id, i);
          return `${seg.text}\n[block:${id}]`;
        }
        replaced += seg.text.length;
        return `[identical to block:${id} shown earlier in this conversation — ${seg.text.length} chars]`;
      }).join('');
    }
    if (replaced > 0) engines.push('dedup');
  }

  if (mode === 'aggressive') {
    for (let i = 0; i < out.length; i++) {
      if (!isHistory(i) || typeof out[i].content !== 'string') continue;
      out[i].content = rtk(out[i].content, cfg);
    }
    engines.push('rtk');
  }

  const after = chars(out);
  const saved = before - after;
  const stats = {
    mode,
    engines,
    beforeChars: before,
    afterChars: after,
    savedChars: saved,
    ratio: before > 0 ? Number((saved / before).toFixed(4)) : 0,
    // chars ≈ tokens * 4 is the same approximation the token accounting already uses.
    approxTokensSaved: Math.round(saved / 4),
  };

  if (saved > 2000) {
    logger.info('Prompt compressed', {
      mode, engines: engines.join('+'),
      savedChars: saved, ratio: `${(stats.ratio * 100).toFixed(1)}%`,
    });
  }

  return { messages: out, stats };
}

/** Compact header value, mirroring OmniRoute's X-OmniRoute-Compression. */
function headerFor(stats) {
  if (!stats || stats.mode === 'off') return 'mode=off';
  return `mode=${stats.mode}; engines=${stats.engines.join('+')}; saved=${stats.savedChars}c/~${stats.approxTokensSaved}t; ratio=${(stats.ratio * 100).toFixed(1)}%`;
}

module.exports = { compress, headerFor, MODES, DEFAULTS };

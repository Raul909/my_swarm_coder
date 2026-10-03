'use strict';

// ─── Usage ledger ────────────────────────────────────────────────────────────
// Every completed (or failed) model call becomes one line in .swarm/usage/ledger.jsonl.
// The old counters lived in one in-memory object, were reset by every restart, mixed
// exact and guessed token counts without saying which was which, and only counted the
// chat path. This keeps the raw records, so any statistic can be computed after the fact.
//
// Writes are buffered and appended asynchronously (never on the request path); reads
// aggregate in memory on demand. 90 days of records at realistic volume is a few MB.

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const paths = require('../paths');
const logger = require('../logger');

const RETENTION_MS = 90 * 24 * 3600 * 1000;
const MAX_MEMORY = 200000;
const FLUSH_MS = 1000;
const COMPACT_BYTES = 32 * 1024 * 1024;

const RANGES = {
  '1h': { ms: 3600e3, bucket: 2 * 60e3 },
  '24h': { ms: 24 * 3600e3, bucket: 3600e3 },
  '7d': { ms: 7 * 24 * 3600e3, bucket: 6 * 3600e3 },
  '30d': { ms: 30 * 24 * 3600e3, bucket: 24 * 3600e3 },
  '90d': { ms: 90 * 24 * 3600e3, bucket: 3 * 24 * 3600e3 },
};

const num = (v) => (Number.isFinite(v) ? v : 0);

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function sortedNums(arr) {
  return arr.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
}

class UsageLedger extends EventEmitter {
  constructor({ file } = {}) {
    super();
    this.file = file || paths.state('usage', 'ledger.jsonl');
    this.records = [];
    this._pending = [];
    this._timer = null;
    this._loaded = false;
    this.lastRateLimit = null;   // Claude subscription windows, from Claude Code's rate_limit_event
    this.claudeLimits = {};      // config dir → latest windows for that Claude account
  }

  load() {
    if (this._loaded) return this;
    this._loaded = true;
    try {
      if (!fs.existsSync(this.file)) return this;
      const cutoff = Date.now() - RETENTION_MS;
      const lines = fs.readFileSync(this.file, 'utf8').split('\n');
      for (const line of lines) {
        if (!line) continue;
        try {
          const r = JSON.parse(line);
          if (r.t >= cutoff) this.records.push(r);
        } catch (e) { /* torn last line from a crash — skip it */ }
      }
      if (this.records.length > MAX_MEMORY) this.records = this.records.slice(-MAX_MEMORY);
      logger.info('Usage ledger loaded', { records: this.records.length });
    } catch (e) {
      logger.warn('Usage ledger unreadable — starting fresh', { error: e.message });
    }
    return this;
  }

  /**
   * Record one model call. Fields beyond the ones normalised here are kept as-is.
   * kind: chat | moa | claude | dispatch · ok: false for failed attempts (failovers).
   */
  record(entry) {
    const r = {
      t: entry.t || Date.now(),
      kind: entry.kind || 'chat',
      provider: entry.provider || 'unknown',
      model: entry.model || '',
      mode: entry.mode || '',
      owner: entry.owner || null,
      ok: entry.ok !== false,
      cached: !!entry.cached,
      exact: !!entry.exact,
      prompt: num(entry.promptTokens),
      completion: num(entry.completionTokens),
      reasoning: num(entry.reasoningTokens),
      cacheRead: num(entry.cachedTokens),
      cacheWrite: num(entry.cacheWriteTokens),
      ttft: num(entry.ttftMs),
      dur: num(entry.durationMs),
      tps: num(entry.tps),
      cost: num(entry.costUsd),
      saved: num(entry.compressionSavedTokens),
    };
    if (entry.status) r.status = entry.status;
    if (entry.error) r.error = String(entry.error).slice(0, 200);
    if (entry.failover) r.failover = true;
    if (entry.partial) r.partial = true;
    if (entry.chatId) r.chat = entry.chatId;
    if (entry.account) r.account = entry.account;
    this.records.push(r);
    if (this.records.length > MAX_MEMORY) this.records.splice(0, this.records.length - MAX_MEMORY);
    this._pending.push(JSON.stringify(r));
    if (!this._timer) {
      this._timer = setTimeout(() => this.flush(), FLUSH_MS);
      this._timer.unref();
    }
    this.emit('record', r);
    return r;
  }

  noteRateLimit(info, account) {
    if (!info) return;
    this.lastRateLimit = { ...info, at: Date.now(), account: account || null };
    if (account) this.claudeLimits[account] = this.lastRateLimit;
  }

  flush() {
    clearTimeout(this._timer);
    this._timer = null;
    if (!this._pending.length) return;
    const chunk = this._pending.join('\n') + '\n';
    this._pending = [];
    try {
      paths.ensureDir(path.dirname(this.file));
      fs.appendFileSync(this.file, chunk, { mode: 0o600 });
      if (fs.statSync(this.file).size > COMPACT_BYTES) this.compact();
    } catch (e) {
      logger.warn('Usage ledger write failed', { error: e.message });
    }
  }

  /** Rewrite the file with only retained records. */
  compact() {
    const cutoff = Date.now() - RETENTION_MS;
    this.records = this.records.filter((r) => r.t >= cutoff);
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, this.records.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  clear(owner) {
    this.records = owner === undefined ? [] : this.records.filter((r) => r.owner !== owner);
    this._pending = [];
    try { this.compact(); } catch (e) { /* nothing on disk yet */ }
  }

  _select({ range = '24h', owner } = {}) {
    const spec = RANGES[range] || RANGES['24h'];
    const to = Date.now();
    const from = to - spec.ms;
    const rows = this.records.filter((r) => r.t >= from && (owner === undefined || !r.owner || r.owner === owner));
    return { spec, from, to, rows };
  }

  summary(opts = {}) {
    const { spec, from, to, rows } = this._select(opts);
    const ok = rows.filter((r) => r.ok);
    const billed = ok.filter((r) => !r.cached);

    const totals = {
      requests: rows.length,
      completed: ok.length,
      failed: rows.length - ok.length,
      cachedResponses: ok.filter((r) => r.cached).length,
      promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      costUsd: 0, compressionSavedTokens: 0, exactRequests: 0,
    };
    for (const r of ok) {
      totals.promptTokens += r.prompt;
      totals.completionTokens += r.completion;
      totals.reasoningTokens += r.reasoning;
      totals.cacheReadTokens += r.cacheRead;
      totals.cacheWriteTokens += r.cacheWrite;
      totals.costUsd += r.cost;
      totals.compressionSavedTokens += r.saved;
      if (r.exact) totals.exactRequests++;
    }
    totals.totalTokens = totals.promptTokens + totals.completionTokens;
    totals.exactShare = ok.length ? totals.exactRequests / ok.length : 0;
    totals.cacheHitRate = ok.length ? totals.cachedResponses / ok.length : 0;
    totals.successRate = rows.length ? ok.length / rows.length : 0;
    totals.costUsd = Number(totals.costUsd.toFixed(4));

    const ttfts = sortedNums(billed.map((r) => r.ttft));
    const tpss = sortedNums(billed.map((r) => r.tps));
    const durs = sortedNums(billed.map((r) => r.dur));
    const latency = {
      ttftP50: percentile(ttfts, 50), ttftP95: percentile(ttfts, 95),
      durationP50: percentile(durs, 50), durationP95: percentile(durs, 95),
      tpsP50: percentile(tpss, 50),
      tpsAvg: tpss.length ? Math.round(tpss.reduce((a, b) => a + b, 0) / tpss.length) : 0,
    };

    const promptSizes = sortedNums(billed.map((r) => r.prompt));
    const completionSizes = sortedNums(billed.map((r) => r.completion));
    const totalSizes = sortedNums(billed.map((r) => r.prompt + r.completion));
    const distribution = {
      promptP50: percentile(promptSizes, 50), promptP90: percentile(promptSizes, 90),
      completionP50: percentile(completionSizes, 50), completionP90: percentile(completionSizes, 90),
      totalP50: percentile(totalSizes, 50), totalP90: percentile(totalSizes, 90),
      totalMax: totalSizes.length ? totalSizes[totalSizes.length - 1] : 0,
      histogram: this._histogram(totalSizes),
    };

    const group = (keyFn) => {
      const m = new Map();
      for (const r of rows) {
        const k = keyFn(r);
        let g = m.get(k);
        if (!g) { g = { key: k, requests: 0, failed: 0, prompt: 0, completion: 0, reasoning: 0, cost: 0, ttfts: [], tpss: [], exact: 0 }; m.set(k, g); }
        g.requests++;
        if (!r.ok) { g.failed++; continue; }
        g.prompt += r.prompt; g.completion += r.completion; g.reasoning += r.reasoning; g.cost += r.cost;
        if (r.exact) g.exact++;
        if (!r.cached) { if (r.ttft) g.ttfts.push(r.ttft); if (r.tps) g.tpss.push(r.tps); }
      }
      return [...m.values()].map((g) => {
        const t = sortedNums(g.ttfts); const s = sortedNums(g.tpss);
        return {
          key: g.key, requests: g.requests, failed: g.failed,
          promptTokens: g.prompt, completionTokens: g.completion, reasoningTokens: g.reasoning,
          totalTokens: g.prompt + g.completion, costUsd: Number(g.cost.toFixed(4)),
          exactShare: g.requests - g.failed ? g.exact / (g.requests - g.failed) : 0,
          ttftP50: percentile(t, 50), ttftP95: percentile(t, 95),
          tpsAvg: s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length) : 0,
        };
      }).sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
    };

    const byProvider = group((r) => r.provider).map(({ key, ...rest }) => ({ provider: key, ...rest }));
    const byModel = group((r) => `${r.provider}::${r.model}`).slice(0, 15)
      .map(({ key, ...rest }) => { const [provider, model] = key.split('::'); return { provider, model, ...rest }; });
    const byKind = group((r) => r.kind).map(({ key, ...rest }) => ({ kind: key, ...rest }));

    const buckets = Math.ceil((to - from) / spec.bucket);
    const start = to - buckets * spec.bucket;
    const series = Array.from({ length: buckets }, (_, i) => ({
      t: start + i * spec.bucket, promptTokens: 0, completionTokens: 0, requests: 0, failed: 0, costUsd: 0,
    }));
    for (const r of rows) {
      // A record stamped in the same millisecond as `to` belongs to the current bucket,
      // not one past the end of the series.
      const i = Math.min(buckets - 1, Math.floor((r.t - start) / spec.bucket));
      const b = series[i];
      if (!b) continue;
      b.requests++;
      if (!r.ok) { b.failed++; continue; }
      b.promptTokens += r.prompt; b.completionTokens += r.completion; b.costUsd += r.cost;
    }

    const recent = rows.slice(-30).reverse().map((r) => ({
      t: r.t, kind: r.kind, provider: r.provider, model: r.model, ok: r.ok, cached: r.cached, exact: r.exact,
      promptTokens: r.prompt, completionTokens: r.completion, reasoningTokens: r.reasoning,
      ttftMs: r.ttft, durationMs: r.dur, tps: r.tps, costUsd: r.cost, status: r.status, error: r.error, failover: !!r.failover,
    }));

    return {
      range: opts.range || '24h', from, to, bucketMs: spec.bucket,
      totals, latency, distribution, byProvider, byModel, byKind, series, recent,
      claude: { rateLimit: this.lastRateLimit, accounts: this.claudeLimits },
      allTime: { requests: this.records.length, since: this.records.length ? this.records[0].t : null },
    };
  }

  _histogram(sortedTotals) {
    const edges = [0, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, Infinity];
    const labels = ['<500', '500–1k', '1–2k', '2–4k', '4–8k', '8–16k', '16–32k', '32–64k', '64k+'];
    const counts = new Array(labels.length).fill(0);
    for (const v of sortedTotals) {
      const i = edges.findIndex((e, idx) => v >= e && v < edges[idx + 1]);
      if (i >= 0) counts[i]++;
    }
    return labels.map((label, i) => ({ label, count: counts[i] }));
  }

  /** Back-compat shape for /api/tokens/stats (sidebar HUD and the mobile app). */
  legacyStats(owner) {
    const { rows } = this._select({ range: '90d', owner });
    const ok = rows.filter((r) => r.ok);
    const last = [...ok].reverse().find((r) => !r.cached && r.ttft);
    const providerBreakdown = {};
    const modelBreakdown = {};
    let prompt = 0; let completion = 0;
    for (const r of ok) {
      prompt += r.prompt; completion += r.completion;
      const p = providerBreakdown[r.provider] || (providerBreakdown[r.provider] = { requests: 0, tokens: 0, failovers: 0 });
      p.requests++; p.tokens += r.prompt + r.completion;
      modelBreakdown[r.model] = (modelBreakdown[r.model] || 0) + r.prompt + r.completion;
    }
    for (const r of rows) if (!r.ok && providerBreakdown[r.provider]) providerBreakdown[r.provider].failovers++;
    return {
      totalPromptTokens: prompt, totalCompletionTokens: completion, totalTokens: prompt + completion,
      totalRequests: ok.length, totalCachedRequests: ok.filter((r) => r.cached).length,
      totalFailovers: rows.filter((r) => !r.ok).length,
      totalRateLimited: rows.filter((r) => r.status === 429).length,
      costUsd: Number(ok.reduce((s, r) => s + r.cost, 0).toFixed(4)),
      lastTtftMs: last ? last.ttft : 0, lastTps: last ? last.tps : 0,
      providerBreakdown, modelBreakdown,
    };
  }
}

const ledger = new UsageLedger();
module.exports = ledger;
module.exports.UsageLedger = UsageLedger;
module.exports.RANGES = RANGES;
module.exports.percentile = percentile;

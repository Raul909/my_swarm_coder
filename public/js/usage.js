// ─── Token usage statistics ──────────────────────────────────────────────────
// Everything here comes from the server's usage ledger: one record per model call,
// with exact provider-reported token counts where available and a flag where not.

import { api, on, emit } from './api.js';
import { $, h, icon, toast, confirmDialog, fmtNum, fmtInt, fmtMs, fmtUsd, fmtPct, fmtAgo, debounce, storage } from './ui.js';
import { openTab } from './layout.js';
import { stackedColumns, hbars, histogram, legend, table } from './charts.js';

const RANGES = [['1h', '1 hour'], ['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days']];
let range = storage.get('usageRange', '24h');
let data = null;
let showTable = false;
let live = null;
let visible = false;

const SERIES = [
  { key: 'promptTokens', label: 'Input', color: 'var(--series-1)' },
  { key: 'completionTokens', label: 'Output', color: 'var(--series-2)' },
];

function bucketLabel(t, bucketMs) {
  const d = new Date(t);
  if (bucketMs < 3600e3) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (bucketMs < 24 * 3600e3) return d.toLocaleString([], { weekday: range === '24h' ? undefined : 'short', hour: 'numeric' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function openUsage() {
  openTab({ id: 'usage', kind: 'usage', title: 'Usage', icon: 'chart', onActivate: () => { $('#view-usage').hidden = false; visible = true; refresh(); } });
}

async function refresh() {
  const root = $('#view-usage');
  if (!root.firstChild) build(root);
  root.querySelector('.page-inner').classList.add('loading');
  try {
    data = await api(`/api/usage/summary?range=${range}`);
    paint();
  } catch (e) {
    toast(`Usage unavailable: ${e.message}`, 'crit');
  } finally {
    root.querySelector('.page-inner')?.classList.remove('loading');
  }
}

function build(root) {
  const seg = h('div', { class: 'seg', role: 'tablist', 'aria-label': 'Time range' }, RANGES.map(([k, label]) => {
    const b = h('button', { class: k === range ? 'on' : '', title: `Last ${label}` }, k);
    b.addEventListener('click', () => { range = k; storage.set('usageRange', k); for (const x of seg.children) x.classList.toggle('on', x === b); refresh(); });
    return b;
  }));
  root.append(h('div', { class: 'page' }, h('div', { class: 'page-inner' },
    h('div', { class: 'page-head' },
      h('h2', {}, 'Token usage'), seg,
      h('span', { class: 'badge good', id: 'usage-live', title: 'Updates as calls happen' }, h('span', { class: 'dot good' }), 'live'),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn sm', onclick: refresh }, icon('refresh', 'sm'), 'Refresh'),
      h('button', { class: 'btn sm danger', onclick: clearHistory }, icon('trash', 'sm'), 'Clear history')),
    h('div', { id: 'u-kpis', class: 'grid kpis' }),
    h('div', { class: 'card', style: { marginBottom: '12px' } },
      h('div', { class: 'card-head' }, h('div', { class: 'grow' }, h('h3', {}, 'Tokens over time'), h('div', { class: 'sub', id: 'u-series-sub' })),
        h('button', { class: 'btn sm ghost', id: 'u-table-toggle', onclick: () => { showTable = !showTable; paint(); } }, icon('list', 'sm'), 'Table')),
      h('div', { id: 'u-legend', style: { marginBottom: '10px' } }),
      h('div', { id: 'u-series' })),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h3', {}, 'By provider'), h('div', { class: 'sub' }, 'Total tokens · hover for latency and reliability'), h('div', { id: 'u-providers' })),
      h('div', { class: 'card' }, h('h3', {}, 'Tokens per request'), h('div', { class: 'sub', id: 'u-dist-sub' }), h('div', { id: 'u-dist' }))),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h3', {}, 'By mode'), h('div', { class: 'sub' }, 'Chat, multi-agent, Claude Code and phone dispatch'), h('div', { id: 'u-kinds' })),
      h('div', { class: 'card' }, h('h3', {}, 'Claude subscription'), h('div', { class: 'sub' }, 'Usage windows reported by Claude Code, per account'), h('div', { id: 'u-claude' }))),
    h('div', { class: 'card', style: { marginBottom: '12px' } }, h('h3', {}, 'By model'), h('div', { class: 'sub' }, 'Top models by tokens in this range'), h('div', { id: 'u-models' })),
    h('div', { class: 'card' }, h('h3', {}, 'Recent requests'), h('div', { class: 'sub' }, 'Every call, including failed attempts that triggered a failover'), h('div', { id: 'u-recent' })))));
}

function stat(label, value, detail, { hero = false, title } = {}) {
  return h('div', { class: `card stat ${hero ? 'hero' : ''}`, title },
    h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), detail ? h('div', { class: 'detail' }, detail) : null);
}

function paint() {
  if (!data) return;
  const t = data.totals; const l = data.latency; const dist = data.distribution;
  $('#u-kpis').replaceChildren(
    stat('Total tokens', fmtNum(t.totalTokens), `${fmtNum(t.promptTokens)} in · ${fmtNum(t.completionTokens)} out${t.reasoningTokens ? ` · ${fmtNum(t.reasoningTokens)} thinking` : ''}`, { hero: true, title: fmtInt(t.totalTokens) }),
    stat('Requests', fmtInt(t.completed), t.failed ? `${fmtInt(t.failed)} failed attempt${t.failed === 1 ? '' : 's'} (failovers)` : 'no failures'),
    stat('Exact counts', fmtPct(t.exactShare), 'reported by the provider; the rest ≈ chars ÷ 4', { title: 'Share of completed requests whose token counts came from the provider itself' }),
    stat('First token', fmtMs(l.ttftP50), l.ttftP95 ? `p95 ${fmtMs(l.ttftP95)}` : 'median time to first token'),
    stat('Speed', l.tpsAvg ? `${fmtInt(l.tpsAvg)} tok/s` : '—', l.tpsP50 ? `median ${fmtInt(l.tpsP50)} tok/s` : 'average generation speed'),
    stat('Cache', fmtPct(t.cacheHitRate), `${fmtInt(t.cachedResponses)} answer${t.cachedResponses === 1 ? '' : 's'} replayed${t.compressionSavedTokens ? ` · ${fmtNum(t.compressionSavedTokens)} tokens compressed away` : ''}`),
    stat('Claude Code spend', fmtUsd(t.costUsd), 'exact, from Claude Code'));

  // Time series
  const rows = data.series.map((b) => ({ t: b.t, label: bucketLabel(b.t, data.bucketMs), short: bucketLabel(b.t, data.bucketMs), values: { promptTokens: b.promptTokens, completionTokens: b.completionTokens }, requests: b.requests, failed: b.failed }));
  $('#u-series-sub').textContent = `${RANGES.find((r) => r[0] === range)[1]} · one column per ${data.bucketMs >= 86400e3 ? `${Math.round(data.bucketMs / 86400e3)} day${data.bucketMs > 86400e3 ? 's' : ''}` : data.bucketMs >= 3600e3 ? `${Math.round(data.bucketMs / 3600e3)} hour${data.bucketMs > 3600e3 ? 's' : ''}` : `${Math.round(data.bucketMs / 60e3)} minutes`}`;
  $('#u-legend').replaceChildren(legend(SERIES.map((s) => ({ label: s.label, color: s.color, value: fmtNum(t[s.key]) }))));
  $('#u-table-toggle').classList.toggle('active', showTable);
  if (showTable) {
    $('#u-series').replaceChildren(table([
      { label: 'Period', value: (r) => r.label },
      { label: 'Requests', right: true, value: (r) => fmtInt(r.requests) },
      { label: 'Failed', right: true, value: (r) => fmtInt(r.failed) },
      { label: 'Input', right: true, value: (r) => fmtInt(r.values.promptTokens) },
      { label: 'Output', right: true, value: (r) => fmtInt(r.values.completionTokens) },
    ], rows.filter((r) => r.requests)));
  } else {
    stackedColumns($('#u-series'), { series: SERIES, data: rows });
  }

  hbars($('#u-providers'), data.byProvider.filter((p) => p.provider !== 'cache').map((p) => ({ label: p.provider, value: p.totalTokens, row: p })), {
    detail: ({ row: p }) => [['requests', fmtInt(p.requests)], ['failed attempts', fmtInt(p.failed)], ['first token p50', fmtMs(p.ttftP50)], ['avg speed', p.tpsAvg ? `${fmtInt(p.tpsAvg)} tok/s` : '—'], ['exact counts', fmtPct(p.exactShare)], ...(p.costUsd ? [['cost', fmtUsd(p.costUsd)]] : [])],
    empty: 'No calls in this range.',
  });

  $('#u-dist-sub').textContent = dist.totalP50 ? `median ${fmtNum(dist.totalP50)} · p90 ${fmtNum(dist.totalP90)} · largest ${fmtNum(dist.totalMax)} tokens (input + output)` : 'Input + output tokens per completed request';
  histogram($('#u-dist'), dist.histogram);

  const kindName = { chat: 'Chat', moa: 'Multi-agent', claude: 'Claude Code', dispatch: 'Phone dispatch' };
  hbars($('#u-kinds'), data.byKind.map((k) => ({ label: kindName[k.kind] || k.kind, value: k.totalTokens, row: k })), {
    detail: ({ row: k }) => [['requests', fmtInt(k.requests)], ['input', fmtInt(k.promptTokens)], ['output', fmtInt(k.completionTokens)], ...(k.costUsd ? [['cost', fmtUsd(k.costUsd)]] : [])],
    empty: 'No calls in this range.',
  });

  paintClaude();

  $('#u-models').replaceChildren(data.byModel.length ? table([
    { label: 'Model', value: (m) => h('span', {}, h('span', { class: 'muted' }, `${m.provider} · `), m.model), wrap: true },
    { label: 'Requests', right: true, value: (m) => fmtInt(m.requests) },
    { label: 'Input', right: true, value: (m) => fmtInt(m.promptTokens) },
    { label: 'Output', right: true, value: (m) => fmtInt(m.completionTokens) },
    { label: 'First token p50', right: true, value: (m) => fmtMs(m.ttftP50) },
    { label: 'Speed', right: true, value: (m) => (m.tpsAvg ? `${fmtInt(m.tpsAvg)}/s` : '—') },
    { label: 'Exact', right: true, value: (m) => fmtPct(m.exactShare) },
    { label: 'Cost', right: true, value: (m) => (m.costUsd ? fmtUsd(m.costUsd) : '—') },
  ], data.byModel) : h('p', { class: 'hint' }, 'No calls in this range.'));

  $('#u-recent').replaceChildren(data.recent.length ? table([
    { label: 'When', value: (r) => fmtAgo(r.t) },
    { label: 'Mode', value: (r) => ({ chat: 'Chat', moa: 'Multi-agent', claude: 'Claude Code', dispatch: 'Dispatch' }[r.kind] || r.kind) },
    { label: 'Model', value: (r) => `${r.provider} · ${r.model}`, wrap: true },
    { label: 'Result', value: (r) => (r.ok
      ? (r.cached ? h('span', { class: 'badge accent' }, 'cached') : r.failover ? h('span', { class: 'badge warn' }, icon('repeat', 'sm'), 'after failover') : h('span', { class: 'badge good' }, icon('check', 'sm'), 'ok'))
      : h('span', { class: 'badge crit', title: r.error || '' }, icon('x', 'sm'), r.status ? `HTTP ${r.status}` : 'failed')) },
    { label: 'Input', right: true, value: (r) => (r.ok ? `${r.exact ? '' : '≈'}${fmtInt(r.promptTokens)}` : '—') },
    { label: 'Output', right: true, value: (r) => (r.ok ? `${r.exact ? '' : '≈'}${fmtInt(r.completionTokens)}` : '—') },
    { label: 'First token', right: true, value: (r) => fmtMs(r.ttftMs) },
    { label: 'Speed', right: true, value: (r) => (r.tps ? `${fmtInt(r.tps)}/s` : '—') },
    { label: 'Cost', right: true, value: (r) => (r.costUsd ? fmtUsd(r.costUsd) : '—') },
  ], data.recent) : h('p', { class: 'hint' }, 'Nothing yet — send a message and it appears here.'));
}

function meter(label, w) {
  if (!w || !Number.isFinite(w.utilization)) return null;
  const f = w.utilization;
  const cls = f >= 0.9 ? 'crit' : f >= 0.7 ? 'warn' : '';
  return h('div', { class: `meter ${cls}` },
    h('div', { class: 'row' }, h('span', {}, label, cls ? h('span', { class: `badge ${cls}`, style: { marginLeft: '6px' } }, icon('alert', 'sm'), cls === 'crit' ? 'near limit' : 'high') : null),
      h('span', { class: 'num' }, fmtPct(f), w.resetsAt ? h('span', { class: 'muted' }, ` · resets ${new Date(w.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`) : null)),
    h('div', { class: 'track' }, h('i', { style: { width: `${Math.min(100, f * 100)}%` } })));
}

function paintClaude() {
  const host = $('#u-claude');
  const accts = (data.claude && data.claude.accounts) || {};
  const entries = Object.entries(accts);
  if (!entries.length && data.claude && data.claude.rateLimit) entries.push(['Claude', data.claude.rateLimit]);
  if (!entries.length) { host.replaceChildren(h('p', { class: 'hint' }, 'Appears after the first Claude Code request — the windows come from Claude Code itself.')); return; }
  host.replaceChildren(...entries.map(([dir, rl]) => {
    const w = rl.unifiedWindows || {};
    return h('div', { style: { marginBottom: '10px' } },
      h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, dir.split('/').pop().replace(/^\.claude-?/, '') || 'default', h('span', { class: 'muted', style: { fontWeight: 400 } }, ` · updated ${fmtAgo(rl.at)}`)),
      meter('5-hour window', w.five_hour), meter('7-day window', w.seven_day),
      rl.status === 'rejected' ? h('div', { class: 'notice warn', style: { marginTop: '8px' } }, icon('alert'), h('div', { class: 'grow' }, 'Limit reached on this account — switch accounts in Claude Code to keep going.')) : null);
  }));
}

async function clearHistory() {
  if (!(await confirmDialog('Clear usage history?', 'Every recorded request is deleted from the usage ledger. This cannot be undone.', { confirm: 'Clear history', danger: true }))) return;
  await api('/api/usage/clear', { method: 'POST', body: {} });
  toast('Usage history cleared', 'good');
  refresh();
  emit('usage-changed');
}

// ── Titlebar chip & live updates ─────────────────────────────────────────────
const refreshChip = debounce(async () => {
  try {
    const d = await api('/api/usage/summary?range=24h');
    $('#chip-tokens').textContent = fmtNum(d.totals.totalTokens);
    $('#chip-usage').title = `${fmtInt(d.totals.totalTokens)} tokens in the last 24 hours (${fmtInt(d.totals.completed)} requests) — open the dashboard`;
  } catch (e) { /* offline */ }
}, 400);

const refreshVisible = debounce(() => { if (visible && !$('#view-usage').hidden) refresh(); }, 700);

function startLive() {
  if (live) return;
  try {
    live = new EventSource('/api/usage/live');
    live.onmessage = () => { refreshChip(); refreshVisible(); };
    live.onerror = () => { const b = $('#usage-live'); if (b) b.className = 'badge'; };
    live.onopen = () => { const b = $('#usage-live'); if (b) b.className = 'badge good'; };
  } catch (e) { /* no SSE */ }
}

export function initUsage() {
  on('open-usage', openUsage);
  on('usage-changed', () => { refreshChip(); refreshVisible(); });
  on('tab-activated', (t) => { visible = t.kind === 'usage'; });
  on('theme-changed', () => { if (visible) paint(); });
  on('layout-resized', debounce(() => { if (visible) paint(); }, 150));
  refreshChip();
  startLive();
}

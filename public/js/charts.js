// ─── Charts (inline SVG) ─────────────────────────────────────────────────────
// Thin marks, a 2px surface gap between stacked segments, 4px rounded data ends,
// hairline gridlines, a legend for every multi-series chart, hover tooltips by
// default and a table view so no value lives only in a tooltip. Colors come from
// validated CSS tokens (--series-1..3), never from the data's rank.

import { h, svgEl, fmtNum, fmtInt, tooltip } from './ui.js';

let tip = null;
const tt = () => (tip || (tip = tooltip()));

function niceMax(v, ticks = 4) {
  if (!(v > 0)) return 1;
  const raw = v / ticks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) || 10 * pow;
  return { max: step * ticks, step };
}

function roundedTop(x, y, w, hgt, r) {
  // Rounded data end (top), square at the baseline.
  if (hgt <= 0) return '';
  const rr = Math.min(r, hgt, w / 2);
  return `M${x},${y + hgt}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + hgt}Z`;
}

/**
 * Stacked columns over time.
 *   series: [{ key, label, color }]   bottom → top
 *   data:   [{ t, label, values: { key: number } }]
 */
export function stackedColumns(host, { series, data, height = 200, format = fmtNum, emptyText = 'No usage in this range yet.' }) {
  host.replaceChildren();
  const total = data.reduce((s, d) => s + series.reduce((a, se) => a + (d.values[se.key] || 0), 0), 0);
  if (!total) { host.append(h('p', { class: 'hint', style: { padding: '24px 0', textAlign: 'center' } }, emptyText)); return; }
  const width = Math.max(320, host.clientWidth || 640);
  const pad = { l: 44, r: 8, t: 8, b: 22 };
  const plotW = width - pad.l - pad.r; const plotH = height - pad.t - pad.b;
  const peak = Math.max(...data.map((d) => series.reduce((a, se) => a + (d.values[se.key] || 0), 0)));
  const { max, step } = niceMax(peak);
  const band = plotW / data.length;
  const barW = Math.max(2, Math.min(24, band * 0.62));
  const y = (v) => pad.t + plotH - (v / max) * plotH;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'img', 'aria-label': 'Stacked token columns over time' });
  for (let v = 0; v <= max + 1e-9; v += step) {
    const yy = Math.round(y(v)) + 0.5;
    svg.append(svgEl('line', { class: v === 0 ? 'base-line' : 'tick-line', x1: pad.l, x2: width - pad.r, y1: yy, y2: yy }));
    const t = svgEl('text', { x: pad.l - 6, y: yy + 3.5, 'text-anchor': 'end', class: 'num' });
    t.textContent = format(v);
    svg.append(t);
  }
  const labelEvery = Math.ceil(data.length / Math.max(2, Math.floor(plotW / 70)));
  data.forEach((d, i) => {
    const cx = pad.l + band * i + band / 2;
    const x = cx - barW / 2;
    let acc = 0;
    const g = svgEl('g', { tabindex: 0, role: 'img' });
    const stackTotal = series.reduce((a, se) => a + (d.values[se.key] || 0), 0);
    let topKey = null;
    for (const se of series) if (d.values[se.key] > 0) topKey = se.key;
    for (const se of series) {
      const v = d.values[se.key] || 0;
      if (v <= 0) continue;
      const y0 = y(acc); const y1 = y(acc + v);
      // 2px surface gap between stacked segments (never a stroke around them).
      const gap = acc > 0 ? 2 : 0;
      const hgt = Math.max(0, y0 - y1 - gap);
      if (hgt > 0) {
        const path = se.key === topKey ? roundedTop(x, y1, barW, hgt, 4) : `M${x},${y1}h${barW}v${hgt}h${-barW}Z`;
        g.append(svgEl('path', { d: path, fill: se.color }));
      }
      acc += v;
    }
    // Hit target wider and taller than the marks.
    g.append(svgEl('rect', { x: pad.l + band * i, y: pad.t, width: band, height: plotH, fill: 'transparent' }));
    g.setAttribute('aria-label', `${d.label}: ${series.map((se) => `${se.label} ${fmtInt(d.values[se.key] || 0)}`).join(', ')}`);
    const show = (ev) => {
      g.style.filter = 'brightness(1.15)';
      const r = ev.clientX ? { x: ev.clientX, y: ev.clientY } : (() => { const b = g.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + 20 }; })();
      tt().show(r.x, r.y, [h('div', { class: 'tt-title' }, d.label),
        ...[...series].reverse().map((se) => h('div', { class: 'tt-row' }, h('i', { class: 'ln', style: { background: se.color } }), h('b', {}, fmtInt(d.values[se.key] || 0)), h('span', {}, se.label))),
        h('div', { class: 'tt-row' }, h('i', { class: 'ln', style: { background: 'transparent' } }), h('b', {}, fmtInt(stackTotal)), h('span', {}, 'total'))]);
    };
    const hide = () => { g.style.filter = ''; tt().hide(); };
    g.addEventListener('pointermove', show);
    g.addEventListener('pointerleave', hide);
    g.addEventListener('focus', show);
    g.addEventListener('blur', hide);
    svg.append(g);
    if (i % labelEvery === 0) {
      const t = svgEl('text', { x: cx, y: height - 6, 'text-anchor': 'middle' });
      t.textContent = d.short || d.label;
      svg.append(t);
    }
  });
  host.append(h('div', { class: 'chart' }, svg));
}

/** Horizontal bars, one hue — identity comes from the row label, not the color. */
export function hbars(host, rows, { format = fmtNum, detail, color = 'var(--series-1)', empty = 'Nothing yet.' } = {}) {
  host.replaceChildren();
  if (!rows.length) { host.append(h('p', { class: 'hint' }, empty)); return; }
  const max = Math.max(...rows.map((r) => r.value), 1);
  for (const r of rows) {
    const row = h('div', { class: 'hbar', tabindex: 0 },
      h('span', { class: 'name', title: r.label }, r.label),
      h('span', { class: 'track' }, h('i', { class: 'fill', style: { width: `${Math.max(0.5, (r.value / max) * 100)}%`, background: color } })),
      h('span', { class: 'val' }, format(r.value)));
    if (detail) {
      const show = (ev) => {
        const b = row.getBoundingClientRect();
        tt().show(ev.clientX || b.left + b.width / 2, ev.clientY || b.top, [h('div', { class: 'tt-title' }, r.label), ...detail(r).map(([k, v]) => h('div', { class: 'tt-row' }, h('b', {}, v), h('span', {}, k)))]);
      };
      row.addEventListener('pointermove', show);
      row.addEventListener('pointerleave', () => tt().hide());
      row.addEventListener('focus', show);
      row.addEventListener('blur', () => tt().hide());
    }
    host.append(row);
  }
}

/** Single-series columns for a distribution (no legend: the title names the series). */
export function histogram(host, bins, { height = 150, color = 'var(--series-1)', unit = 'requests' } = {}) {
  host.replaceChildren();
  const total = bins.reduce((s, b) => s + b.count, 0);
  if (!total) { host.append(h('p', { class: 'hint', style: { padding: '18px 0', textAlign: 'center' } }, 'No completed requests in this range.')); return; }
  const width = Math.max(280, host.clientWidth || 420);
  const pad = { l: 30, r: 6, t: 14, b: 22 };
  const plotW = width - pad.l - pad.r; const plotH = height - pad.t - pad.b;
  const { max, step } = niceMax(Math.max(...bins.map((b) => b.count)), 3);
  const band = plotW / bins.length;
  const barW = Math.max(2, Math.min(24, band * 0.62));
  const y = (v) => pad.t + plotH - (v / max) * plotH;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'img', 'aria-label': 'Tokens per request distribution' });
  for (let v = 0; v <= max + 1e-9; v += step) {
    const yy = Math.round(y(v)) + 0.5;
    svg.append(svgEl('line', { class: v === 0 ? 'base-line' : 'tick-line', x1: pad.l, x2: width - pad.r, y1: yy, y2: yy }));
    const t = svgEl('text', { x: pad.l - 5, y: yy + 3.5, 'text-anchor': 'end' });
    t.textContent = fmtNum(v);
    svg.append(t);
  }
  bins.forEach((b, i) => {
    const cx = pad.l + band * i + band / 2;
    const g = svgEl('g', { tabindex: 0, role: 'img', 'aria-label': `${b.label} tokens: ${b.count} ${unit}` });
    if (b.count > 0) {
      g.append(svgEl('path', { d: roundedTop(cx - barW / 2, y(b.count), barW, plotH + pad.t - y(b.count), 4), fill: color }));
      // Selective direct label: only the tallest bin.
      if (b.count === Math.max(...bins.map((x) => x.count))) {
        const t = svgEl('text', { x: cx, y: y(b.count) - 4, 'text-anchor': 'middle', style: 'fill: var(--text-2)' });
        t.textContent = fmtInt(b.count);
        g.append(t);
      }
    }
    g.append(svgEl('rect', { x: pad.l + band * i, y: pad.t, width: band, height: plotH, fill: 'transparent' }));
    const show = (ev) => { const r = g.getBoundingClientRect(); tt().show(ev.clientX || r.left + r.width / 2, ev.clientY || r.top, [h('div', { class: 'tt-title' }, `${b.label} tokens`), h('div', { class: 'tt-row' }, h('b', {}, fmtInt(b.count)), h('span', {}, unit))]); };
    g.addEventListener('pointermove', show);
    g.addEventListener('pointerleave', () => tt().hide());
    g.addEventListener('focus', show);
    g.addEventListener('blur', () => tt().hide());
    svg.append(g);
    const t = svgEl('text', { x: cx, y: height - 6, 'text-anchor': 'middle' });
    t.textContent = b.label;
    svg.append(t);
  });
  host.append(h('div', { class: 'chart' }, svg));
}

export function legend(items) {
  return h('div', { class: 'legend' }, items.map((it) => h('span', { class: 'key' },
    h('i', { class: it.line ? 'ln' : 'sw', style: { background: it.color } }), it.label, it.value != null ? h('span', { class: 'v' }, it.value) : null)));
}

export function table(columns, rows) {
  return h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.right ? 'r' : '' }, c.label)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, columns.map((c) => {
      const v = c.value(r);
      const text = v instanceof Node ? v.textContent : String(v);
      return h('td', { class: `${c.right ? 'r' : ''} ${c.wrap ? 'wrap' : ''}`, title: c.wrap ? text : null }, v instanceof Node ? v : text);
    }))))));
}

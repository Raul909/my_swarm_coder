// ─── Resource settings ───────────────────────────────────────────────────────
// Rendered straight from the server's schema (server/settings.js), so a setting added
// there appears here with its own range, help text and provenance badge.

import { api } from './api.js';
import { $, $$, h, icon } from './ui.js';

const GROUP_META = {
  memory: { label: 'Memory', icon: 'database' },
  cpu: { label: 'CPU & workers', icon: 'cpu' },
  thermal: { label: 'Pressure & heat', icon: 'gauge' },
  local: { label: 'Local models', icon: 'layers' },
  network: { label: 'Network', icon: 'globe' },
  context: { label: 'Context & routing', icon: 'repeat' },
};

let doc = null;

const fmtValue = (s) => {
  if (s.type === 'bool') return s.value ? 'on' : 'off';
  if (s.type === 'enum') return String(s.value);
  if (s.unit === 'ms' && s.value >= 1000) return `${s.value / 1000}s`;
  return `${s.value}${s.unit ? ` ${s.unit}` : ''}`;
};

function setStatus(msg, kind) {
  const el = $('#settings-status');
  el.textContent = msg || '';
  el.className = `settings-status${kind ? ` ${kind}` : ''}`;
}

function control(s) {
  if (s.type === 'bool') return h('input', { type: 'checkbox', checked: s.value || undefined, 'aria-label': s.label });
  if (s.type === 'enum') return h('select', { 'aria-label': s.label }, s.options.map((o) => h('option', { value: o, selected: o === s.value || undefined }, o)));
  return [h('input', { type: 'range', min: s.min, max: s.max, step: s.step || 1, value: s.value, 'aria-label': s.label }), h('span', { class: 'setting-value' }, fmtValue(s))];
}

function render(d) {
  doc = d;
  const m = d.machine;
  const cores = m.hybrid ? `${m.performanceCores} performance + ${m.efficiencyCores} efficiency cores` : `${m.logicalCores || m.performanceCores} cores`;
  $('#settings-machine').textContent = `${m.chip ? `${m.chip} · ` : ''}${m.totalGb} GB ${m.unifiedMemory ? 'unified memory' : 'memory'} · ${cores}. Defaults and presets are worked out from this machine; changes apply immediately unless marked "restart".`;
  $('#settings-presets').replaceChildren(...d.presets.map((p) => {
    const b = h('button', { class: `preset-btn ${d.preset === p.key ? 'active' : ''}`, 'data-preset': p.key }, h('span', { class: 'pb-label' }, p.label), h('span', { class: 'pb-desc' }, p.description));
    b.addEventListener('click', () => applyPreset(p.key));
    return b;
  }), ...(d.preset === 'custom' ? [h('button', { class: 'preset-btn active', disabled: true }, h('span', { class: 'pb-label' }, 'Custom'), h('span', { class: 'pb-desc' }, 'Your own mix of the values below.'))] : []));
  $('#settings-groups').replaceChildren(...Object.entries(d.groups).map(([g, items]) => {
    const meta = GROUP_META[g] || { label: g, icon: 'sliders' };
    return h('div', { class: 'settings-group' }, h('h4', {}, icon(meta.icon, 'sm'), meta.label), items.map((s) => h('div', { class: 'setting-row' },
      h('div', {}, h('div', { class: 'setting-name' }, s.label,
        s.source === 'env' ? h('span', { class: 'setting-tag env', title: `Set by ${s.env}` }, 'env') : null,
        s.source === 'user' ? h('span', { class: 'setting-tag user' }, 'custom') : null,
        s.live ? null : h('span', { class: 'setting-tag restart' }, 'restart')),
      h('div', { class: 'setting-help' }, s.help)),
      h('div', { class: 'setting-control', 'data-key': s.key }, control(s)))));
  }));
  for (const el of $$('#settings-groups .setting-control input, #settings-groups .setting-control select')) bind(el);
}

function bind(el) {
  const key = el.closest('.setting-control').dataset.key;
  const spec = Object.values(doc.groups).flat().find((s) => s.key === key);
  const read = () => (spec.type === 'bool' ? el.checked : spec.type === 'enum' ? el.value : spec.type === 'float' ? parseFloat(el.value) : parseInt(el.value, 10));
  if (el.type === 'range') {
    el.addEventListener('input', () => { el.parentElement.querySelector('.setting-value').textContent = fmtValue({ ...spec, value: read() }); });
  }
  // Sliders save on release, not on every step of a drag.
  el.addEventListener('change', () => save(key, read()));
}

async function save(key, value) {
  setStatus('Saving…');
  try {
    const res = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: value }) });
    const j = await res.json();
    const rejected = Object.entries(j.rejected || {});
    if (rejected.length) setStatus(`${rejected[0][0]}: ${rejected[0][1]}`, 'err');
    else {
      const applied = j.applied[key];
      setStatus(applied !== value ? `Clamped to ${applied} — the most this machine can honour` : 'Saved', 'ok');
      if (j.restartRequired) $('#settings-restart').hidden = false;
    }
    await load(true);
  } catch (e) { setStatus(`Could not save: ${e.message}`, 'err'); }
}

async function applyPreset(preset) {
  setStatus('Applying…');
  try {
    await api('/api/settings/preset', { method: 'POST', body: { preset } });
    $('#settings-restart').hidden = false;
    await load(true);
    setStatus('Preset applied', 'ok');
  } catch (e) { setStatus(`Could not apply preset: ${e.message}`, 'err'); }
}

async function load(keepStatus = false) {
  try {
    render(await (await fetch('/api/settings')).json());
    if (!keepStatus) setStatus('');
  } catch (e) {
    $('#settings-groups').replaceChildren(h('p', { class: 'modal-desc' }, `Could not load settings: ${e.message}`));
  }
}

export function openSettings() {
  const modal = $('#settings-modal');
  modal.hidden = false;
  $('#settings-restart').hidden = true;
  load();
  $('#close-settings-modal').focus();
}

export function initSettings() {
  const modal = $('#settings-modal');
  $('#close-settings-modal').addEventListener('click', () => { modal.hidden = true; });
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) modal.hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) modal.hidden = true; });
  $('#settings-reset').addEventListener('click', async () => {
    await api('/api/settings/reset', { method: 'POST', body: {} });
    $('#settings-restart').hidden = false;
    await load(true);
    setStatus('Reset to machine defaults', 'ok');
  });
}

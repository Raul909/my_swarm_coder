#!/usr/bin/env node
'use strict';

// ─── Settings tests ──────────────────────────────────────────────────────────
// The failure mode a settings screen has to avoid is being decorative — storing a value
// that nothing reads. So the important half of this file is not "does set() persist",
// it is "does changing this value visibly change what the subsystem does".
// Run with `npm run settings:check`.

// Throwaway data folder: these checks read and change settings, and must neither touch
// nor depend on the real ones (a user's Battery saver once made them fail, and a run
// once left the user's preset changed).
process.env.SWARM_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-test-'));
const fs = require('fs');
const settings = require('../server/settings');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

async function main() {
  console.log('\nSettings tests');
  console.log('─'.repeat(70));

  const original = JSON.parse(JSON.stringify(settings.values));
  const originalPreset = settings.preset;
  const restore = () => { settings.values = JSON.parse(JSON.stringify(original)); settings.preset = originalPreset; settings._notify({}); };

  settings.reset();

  // ── Schema & machine-derived defaults ─────────────────────────────────────
  {
    const d = settings.describe();
    check('machine shape is reported', d.machine.totalGb > 0 && d.machine.performanceCores > 0,
      `${d.machine.totalGb}GB, ${d.machine.performanceCores}P + ${d.machine.efficiencyCores}E`);
    check('every setting names the code that reads it',
      Object.values(d.groups).flat().every(s => !!s.consumer),
      'nothing is stored that nothing consumes');
    check('every setting has help text', Object.values(d.groups).flat().every(s => (s.help || '').length > 20));
    check('heap default scales to the machine',
      settings.get('memory.heapMb') < d.machine.totalGb * 1024 * 0.6,
      `${settings.get('memory.heapMb')}MB on a ${d.machine.totalGb}GB host`);
    check('non-live settings are flagged',
      Object.values(d.groups).flat().some(s => !s.live),
      'the UI can tell the user a restart is needed');
  }

  // ── Validation ────────────────────────────────────────────────────────────
  {
    const max = settings.describe().groups.memory.find(s => s.key === 'memory.heapMb').max;
    const r1 = settings.set({ 'memory.heapMb': 999999 });
    check('out-of-range values are clamped, not rejected', r1.applied['memory.heapMb'] === max,
      `999999 → ${r1.applied['memory.heapMb']}MB (ceiling for this machine)`);

    const r2 = settings.set({ 'context.compressionMode': 'nonsense' });
    check('a bad enum is rejected with the valid options',
      /off, lite, balanced, aggressive/.test(r2.rejected['context.compressionMode'] || ''),
      r2.rejected['context.compressionMode']);

    const r3 = settings.set({ 'not.a.setting': 1 });
    check('unknown keys are rejected', r3.rejected['not.a.setting'] === 'unknown setting');

    const r4 = settings.set({ 'memory.heapMb': 3072 });
    check('changing a non-live setting reports restartNeeded',
      r4.restartNeeded.includes('memory.heapMb'), r4.restartNeeded.join(', '));

    const r5 = settings.set({ 'cpu.maxRemoteConcurrency': 8 });
    check('changing a live setting does not', r5.restartNeeded.length === 0);
    settings.reset();
  }

  // ── Precedence ────────────────────────────────────────────────────────────
  {
    settings.reset();
    check('with nothing set, the source is the machine default',
      settings.sourceOf('network.sseFrameMs') === 'default');

    process.env.SSE_FRAME_MS = '40';
    check('an env var is picked up', settings.get('network.sseFrameMs') === 40
      && settings.sourceOf('network.sseFrameMs') === 'env', 'source=env');

    settings.set({ 'network.sseFrameMs': 8 });
    check('an explicit user setting outranks the env var',
      settings.get('network.sseFrameMs') === 8 && settings.sourceOf('network.sseFrameMs') === 'user',
      'otherwise typing a value would silently do nothing');

    settings.reset('network.sseFrameMs');
    check('resetting one key falls back to the env var', settings.get('network.sseFrameMs') === 40);
    delete process.env.SSE_FRAME_MS;
    settings.reset();
  }

  // ── Presets ───────────────────────────────────────────────────────────────
  {
    const perf = settings.applyPreset('performance');
    const perfRemote = settings.get('cpu.maxRemoteConcurrency');
    const saver = settings.applyPreset('battery-saver');
    const saverRemote = settings.get('cpu.maxRemoteConcurrency');
    check('presets move the knobs in the right direction', perfRemote > saverRemote,
      `performance ${perfRemote} vs battery-saver ${saverRemote} concurrent requests`);
    check('battery-saver disables local generation', settings.get('cpu.maxLocalConcurrency') === 0);
    check('battery-saver compresses harder', settings.get('context.compressionMode') === 'aggressive');
    check('an unknown preset is refused', !!settings.applyPreset('turbo').error);

    settings.applyPreset('balanced');
    check('balanced returns to machine defaults', settings.sourceOf('cpu.maxRemoteConcurrency') === 'default');

    settings.set({ 'cpu.maxRemoteConcurrency': 7 });
    check('editing a knob marks the preset custom', settings.preset === 'custom');
    settings.reset();
  }

  // ── The part that matters: settings actually reach the subsystems ─────────
  console.log('');
  console.log('  Wiring — does changing a value change behaviour?');
  console.log('  ' + '─'.repeat(60));
  {
    const mac = require('../server/runtime/mac-runtime');
    await mac.sample();

    settings.set({ 'cpu.maxRemoteConcurrency': 3, 'cpu.maxBackgroundConcurrency': 1 });
    const c1 = mac.concurrency();
    check('governor honours the concurrency ceiling live',
      c1.remote === 3 && c1.background <= 1, `remote=${c1.remote} background=${c1.background}`);

    settings.set({ 'cpu.maxRemoteConcurrency': 20 });
    // Pressure only ever scales the ceiling down (to 6, or 4 when critical), and this
    // machine may be under some right now (swap left from a big build is enough), so
    // expect the raise to show through up to whatever cap the current state allows.
    const c2 = mac.concurrency();
    const degraded = c2.pressure !== 'normal' || c2.thermal !== 'nominal' || c2.load === 'saturated';
    const cap = c2.pressure === 'critical' ? 4 : degraded ? 6 : 20;
    check('raising it takes effect without a restart', c2.remote === cap && c2.remote > c1.remote,
      `remote=${c2.remote}, state ${c2.pressure}/${c2.thermal}/${c2.load}`);

    settings.set({ 'memory.execCeilingMb': 512 });
    const contain = mac.containmentFor('exec');
    const wrapped = mac.wrapCommand('interactive', 'node', ['x.js'], { contain: 'exec' });
    if (contain) {
      check('generated-code ceiling follows the setting', contain.ceilingMb === 512,
        `${contain.memoryLimitMb}MB effective, jetsam band ${contain.jetsamBand}`);
      check('the ceiling reaches the actual spawn arguments',
        wrapped.args.includes('-m') && wrapped.args[wrapped.args.indexOf('-m') + 1] === String(contain.memoryLimitMb),
        wrapped.args.slice(0, 6).join(' '));
    } else {
      // Off macOS the kernel cannot enforce a ceiling, so none may be claimed.
      check('no memory ceiling is claimed where the kernel cannot enforce one',
        !mac.containmentSupported() && !(wrapped.args || []).includes('-m'), `${process.platform}: no containment`);
    }

    settings.set({ 'cpu.backgroundQos': 'maintenance' });
    check('background QoS level is user-selectable', mac.qosFor('background') === 'maintenance',
      `taskpolicy clamp: ${mac.wrapCommand(mac.qosFor('background'), 'node', []).args.slice(0, 2).join(' ')}`);

    // Classify a synthetic machine state rather than waiting for the real one to move,
    // and use values inside the schema's range — asking for a 99% floor only proves the
    // clamp works, which is tested above.
    const synthetic = { freePercent: 35, swapUsedMb: 0, pageoutsDelta: 0, kernelPressure: 'normal' };
    settings.set({ 'thermal.freeCriticalPercent': 40 });
    const strict = mac._classify(synthetic);
    settings.set({ 'thermal.freeCriticalPercent': 10, 'thermal.freeElevatedPercent': 20 });
    const relaxed = mac._classify(synthetic);
    check('pressure thresholds are live', strict === 'critical' && relaxed === 'normal',
      `35% free reads "${strict}" at a 40% floor and "${relaxed}" at a 10% floor`);
    settings.reset();
    await mac.sample();

    const SSEWriter = require('../server/sse-writer');
    settings.set({ 'network.sseFrameMs': 77 });
    check('SSE batching window is read per stream',
      new SSEWriter({ write() {}, flush() {}, end() {}, on() {} }).frameMs === 77);

    const compressor = require('../server/context/compressor');
    settings.set({ 'context.compressionMode': 'off' });
    check('compression mode is live',
      compressor.compress([{ role: 'user', content: 'a   \n\n\n\n\nb' }]).stats.mode === 'off');

    const engine = require('../server/routing/engine');
    settings.set({ 'context.routingStrategy': 'cost' });
    check('routing strategy is live', engine.defaultStrategy === 'cost');

    const pool = require('../server/net/pool');
    settings.set({ 'network.dnsCacheTtlMs': 12345 });
    check('DNS cache lifetime is live', pool.getStats().dnsTtlMs === 12345);

    const gov = require('../server/runtime/ollama-governor');
    settings.set({ 'local.governorEnabled': false });
    check('the eviction governor can be switched off', gov.enabled === false);
    settings.set({ 'local.maxLoadedModels': 2 });
    check('max resident models reaches the recommended env',
      gov.recommendedEnv().OLLAMA_MAX_LOADED_MODELS === '2');

    settings.reset();
  }

  // ── Persistence ───────────────────────────────────────────────────────────
  {
    settings.set({ 'cpu.maxRemoteConcurrency': 5 });
    await new Promise(r => setTimeout(r, 150));
    const onDisk = JSON.parse(fs.readFileSync(require('../server/settings').FILE, 'utf8'));
    check('settings persist to disk', onDisk.values['cpu.maxRemoteConcurrency'] === 5,
      `preset "${onDisk.preset}"`);
    check('only explicit overrides are stored, not the whole schema',
      Object.keys(onDisk.values).length < 5,
      `${Object.keys(onDisk.values).length} override(s) — defaults stay machine-derived on the next boot`);

    // Writes go through a temp file + rename, so a process dying mid-save leaves either
    // the old settings or the new ones. A plain writeFile once left a truncated file here
    // and reset the config.
    const dir = require('path').dirname(require('../server/settings').FILE);
    const strays = fs.readdirSync(dir).filter(f => f.startsWith('settings.json.') && f.endsWith('.tmp'));
    check('saves are atomic and leave no temp files', strays.length === 0,
      'rename(2) over the target rather than writing it in place');
  }

  // ── UI contract ───────────────────────────────────────────────────────────
  // public/app.js renders straight from this schema rather than keeping its own copy,
  // which is the right call but means a renamed field silently breaks the panel. These
  // assert the exact shape the panel reads, and that the markup it needs exists.
  {
    settings.reset();
    const doc = settings.describe();
    const items = Object.values(doc.groups).flat();

    const required = ['key', 'label', 'type', 'value', 'source', 'live', 'help'];
    const missing = items.filter(s => required.some(f => s[f] === undefined));
    check('every setting carries the fields the panel renders', missing.length === 0,
      missing.length ? missing.map(s => s.key).join(', ') : `${items.length} settings, ${required.length} fields each`);

    const ranged = items.filter(s => s.type === 'int' || s.type === 'float');
    check('sliders have min/max/step', ranged.every(s => s.min !== undefined && s.max !== undefined && s.step !== undefined),
      `${ranged.length} ranged controls`);

    const enums = items.filter(s => s.type === 'enum');
    check('dropdowns have options', enums.every(s => Array.isArray(s.options) && s.options.length),
      `${enums.length} enum controls`);

    check('every value is representable by a control the panel can render',
      items.every(s => ['int', 'float', 'bool', 'enum'].includes(s.type)));

    // The panel maps group keys to a label and icon; an unmapped group renders untitled.
    const KNOWN_GROUPS = ['memory', 'cpu', 'thermal', 'local', 'network', 'context'];
    check('every group has UI metadata in app.js',
      Object.keys(doc.groups).every(g => KNOWN_GROUPS.includes(g)),
      Object.keys(doc.groups).join(', '));

    check('presets carry key, label and description',
      doc.presets.every(p => p.key && p.label && p.description));

    const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
    // The UI is split into modules; the settings panel lives in public/js/settings.js.
    const pub = require('path').join(__dirname, '..', 'public');
    const app = [require('path').join(pub, 'app.js'), ...fs.readdirSync(require('path').join(pub, 'js')).map((f) => require('path').join(pub, 'js', f))]
      .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const ids = ['btn-settings', 'settings-modal', 'settings-groups', 'settings-presets', 'settings-restart', 'settings-reset', 'settings-status', 'settings-machine'];
    // The button that opens the panel is drawn by Settings → Resources (settings-page.js);
    // the panel itself is static markup.
    const absent = ids.filter(id => !html.includes(`id="${id}"`) && !app.includes(`id: '${id}'`));
    check('the panel markup exists for every id app.js binds', absent.length === 0,
      absent.length ? `missing: ${absent.join(', ')}` : `${ids.length} elements`);
    check('the panel talks to the real endpoints',
      app.includes("'/api/settings'") && app.includes('/api/settings/preset') && app.includes('/api/settings/reset'));
  }

  settings.reset();
  restore();
  settings.save();
  await new Promise(r => setTimeout(r, 150));

  console.log('');
  console.log(`  ${passed}/${passed + failed} checks passed`);
  console.log('');
  return failed === 0 ? 0 : 1;
}

main().then(c => process.exit(c)).catch(e => { console.error('test crashed:', e); process.exit(1); });

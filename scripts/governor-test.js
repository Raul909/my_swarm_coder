#!/usr/bin/env node
'use strict';

// ─── Runtime governor: hysteresis and hardware ───────────────────────────────
// Feeds the governor synthetic samples (no sysctl, no real load) and checks that a
// reading wandering around a threshold no longer flips its state every few seconds,
// that getting worse still applies at once, and that the presets are worked out from
// this machine. Uses a throwaway data folder, so it never touches your settings.
// Run with `npm run governor:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.SWARM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-governor-'));
const settings = require('../server/settings');
const runtime = require('../server/runtime/mac-runtime');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const base = { swapUsedMb: 0, pageoutsDelta: 0, kernelPressure: 'normal', thermal: 'nominal', cpuSaturation: 0.2 };
let clock = 1_000_000;
function feed(free, { sat = 0.2, dt = 5000 } = {}) {
  clock += dt;
  return runtime._commit({ ...runtime.state, ...base, freePercent: free, cpuSaturation: sat, sampledAt: clock }, clock);
}
function fresh() {
  runtime.state = { ...runtime.state, pressure: 'normal', load: 'idle', sampledAt: 0 };
  runtime._pressureAt = 0; runtime._loadAt = 0;
}

console.log('\nRuntime governor tests');
console.log('─'.repeat(70));

// The Battery saver thresholds, where the flapping was seen.
settings.applyPreset('battery-saver');
check('thresholds follow the preset', runtime.FREE_ELEVATED === 30 && runtime.FREE_CRITICAL === 18 && runtime.LOAD_SATURATED === 1,
  `elevated ≤${runtime.FREE_ELEVATED}% · critical ≤${runtime.FREE_CRITICAL}% · saturated ≥${runtime.LOAD_SATURATED}`);

// ── Memory ─────────────────────────────────────────────────────────────────
{
  fresh();
  feed(45);
  const seen = [];
  for (const f of [29, 31, 30, 31, 29, 31, 30, 32, 31, 29, 31, 30]) seen.push(feed(f).pressure);
  const flips = seen.filter((p, i) => i && p !== seen[i - 1]).length;
  check('free memory wandering 29-32% around a 30% line does not flap', flips === 0 && seen.every((p) => p === 'elevated'),
    `${flips} changes in ${seen.length} samples (it was a change every 1-4 samples)`);

  check('just above the line is not "clearly better"', feed(34, { dt: 30000 }).pressure === 'elevated', '34% < 30% + 5 margin');
  const early = (() => { fresh(); feed(45); feed(25); return feed(40, { dt: 5000 }).pressure; })();
  check('a clear recovery waits for the state to have held', early === 'elevated', '5 s after going elevated');
  check('a clear recovery steps down once it has held', feed(40, { dt: 20000 }).pressure === 'normal');

  fresh(); feed(45);
  check('getting worse applies at once', feed(12).pressure === 'critical', '12% free → critical on the same sample');
  check('stepping down from critical goes through the margin too', feed(21, { dt: 30000 }).pressure === 'critical', '21% < 18% + 5');
  check('…and lands on the level the reading supports', feed(26, { dt: 30000 }).pressure === 'elevated');
}

// ── CPU ────────────────────────────────────────────────────────────────────
{
  fresh();
  feed(60, { sat: 0.3 });
  const seen = [];
  for (const sat of [1.02, 0.98, 1.05, 0.97, 1.01, 0.99, 1.03, 0.96]) seen.push(feed(60, { sat }).load);
  const flips = seen.filter((l, i) => i && l !== seen[i - 1]).length;
  check('load wandering around the saturation line does not flap', flips === 0 && seen.every((l) => l === 'saturated'),
    `${flips} changes in ${seen.length} samples (126 "CPU saturation changed" warnings were logged in one evening)`);
  check('load steps down once clearly lower and held', feed(60, { sat: 0.5, dt: 25000 }).load !== 'saturated');
}

// ── Hardware ───────────────────────────────────────────────────────────────
{
  const hw = settings.HARDWARE;
  const m = settings.describe().machine;
  check('memory and cores come from this machine', m.totalGb > 0 && m.logicalCores === (os.availableParallelism ? os.availableParallelism() : os.cpus().length),
    `${m.chip || 'unknown chip'} · ${m.totalGb} GB · ${m.logicalCores} cores`);
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    // A virtual Apple Silicon machine (GitHub's macOS runner) has no efficiency cores, so it is not hybrid.
    check('Apple Silicon reports its real performance / efficiency split', hw.hybrid === (m.efficiencyCores > 0) && m.performanceCores + m.efficiencyCores === m.logicalCores,
      `${m.performanceCores}P + ${m.efficiencyCores}E`);
  } else {
    check('no invented efficiency cores off Apple Silicon', !m.hybrid && m.efficiencyCores === 0, `${m.logicalCores} cores`);
  }
  const saver = settings.PRESETS['battery-saver'].values();
  const perf = settings.PRESETS.performance.values();
  check('Battery saver lowers and Performance raises the memory ceiling from the machine default',
    saver['memory.heapMb'] < settings.SCHEMA.find((s) => s.key === 'memory.heapMb').default
    && perf['memory.heapMb'] > settings.SCHEMA.find((s) => s.key === 'memory.heapMb').default,
    `${saver['memory.heapMb']} < default < ${perf['memory.heapMb']} MB`);
  check('Performance background workers fit the cores background work may use',
    perf['cpu.maxBackgroundConcurrency'] >= 1 && perf['cpu.maxBackgroundConcurrency'] <= settings.BACKGROUND_CORES,
    `${perf['cpu.maxBackgroundConcurrency']} of ${settings.BACKGROUND_CORES}`);
  const portable = runtime._samplePortable();
  // On a Mac os.freemem() counts only never-used pages (often under 1%), which is why the
  // Mac path reads the kernel's own figure instead; the portable path is for Windows and
  // Linux, where it is "available" memory. Here it only has to be a sane number.
  check('off the Mac, free memory is read from the OS',
    Number.isFinite(portable.freePercent) && portable.freePercent >= 0 && portable.freePercent <= 100 && portable.availableGb >= 0
      && (process.platform === 'darwin' || portable.freePercent > 0),
    `${portable.freePercent}% free (${portable.availableGb.toFixed(1)} GB)`);
}

settings.applyPreset('balanced');
console.log('─'.repeat(70));
console.log(`${passed} passed, ${failed} failed`);
fs.rmSync(process.env.SWARM_DATA_DIR, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

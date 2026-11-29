#!/usr/bin/env node
'use strict';

// ─── Apple Silicon optimization self-test ────────────────────────────────────
// Proves the runtime governor is doing something real rather than merely compiling.
// Run with `npm run mac:check`.
//
// Checks, in order:
//   1. the QoS clamps we ship are accepted by this machine's taskpolicy(8)
//   2. the background clamp measurably relocates CPU work to the efficiency cluster
//   3. the telemetry sampler returns live numbers, not its optimistic defaults
//   4. a real subprocess still runs when wrapped (the failure mode that shipped once)
//
// Exits non-zero if any check fails, so it can gate a commit.

const { execFileSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Throwaway data folder: these checks read and change settings, and must neither touch
// nor depend on the real ones (a user's Battery saver once made them fail, and a run
// once left the user's preset changed).
process.env.SWARM_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-test-'));
const runtime = require('../server/runtime/mac-runtime');
const codeExecutor = require('../server/code-executor');

const IS_DARWIN = process.platform === 'darwin';
const results = [];
const ok = (name, detail) => { results.push({ pass: true, name, detail }); console.log(`  PASS  ${name} — ${detail}`); };
const fail = (name, detail) => { results.push({ pass: false, name, detail }); console.log(`  FAIL  ${name} — ${detail}`); };

// A CPU-only loop with no allocation, so the only variable is where it is scheduled.
const BURN = "let x=0;const t=Date.now();for(let i=0;i<3e8;i++)x=(x+i*2654435761)>>>0;process.stdout.write(String(Date.now()-t));";

function timeBurn(qosLevel) {
  const { command, args } = runtime.wrapCommand(qosLevel, process.execPath, ['-e', BURN]);
  const out = execFileSync(command, args, { encoding: 'utf8', timeout: 120000 });
  return parseInt(out.trim(), 10);
}

async function main() {
  console.log('\nApple Silicon runtime self-test');
  console.log('─'.repeat(66));
  console.log(`  host      ${os.cpus()[0]?.model || 'unknown'} · ${process.arch} · ${Math.round(os.totalmem() / 1073741824)}GB`);
  console.log(`  cores     ${runtime.cores.performance}P + ${runtime.cores.efficiency}E`);
  console.log('');

  if (!IS_DARWIN) {
    console.log('  Not a Darwin host — the governor is inert here by design. Nothing to test.');
    return 0;
  }

  // 1. taskpolicy availability
  if (runtime.qosSupported()) {
    ok('taskpolicy clamps accepted', 'utility / background / maintenance all exec cleanly');
  } else {
    fail('taskpolicy clamps accepted', 'probe rejected at least one clamp; QoS wrapping is disabled');
  }

  // 2. the clamp has to actually move work off the P-cores
  if (runtime.qosSupported()) {
    const base = timeBurn('interactive');
    const bg = timeBurn('background');
    const ratio = bg / base;
    const detail = `default ${base}ms vs background ${bg}ms (${ratio.toFixed(2)}× slower)`;
    // E-cores are materially slower than P-cores; anything near 1.0 means the clamp was
    // accepted but ignored, which is the same as not having it.
    if (ratio >= 1.5) ok('background QoS reaches the efficiency cluster', detail);
    else fail('background QoS reaches the efficiency cluster', `${detail} — clamp is not taking effect`);
  }

  // 3. live telemetry
  await runtime.sample();
  const s = runtime.snapshot();
  const sampled = s.sampledAt > 0 && Number.isFinite(s.freePercent) && Number.isFinite(s.availableGb);
  if (sampled) {
    ok('memory telemetry sampled', `${s.freePercent}% free · ${s.availableGb.toFixed(1)}GB available · ${Math.round(s.swapUsedMb)}MB swap · pressure=${s.pressure} · thermal=${s.thermal}`);
  } else {
    fail('memory telemetry sampled', 'sampler returned defaults — the probes are not producing numbers');
  }

  const c = runtime.concurrency();
  ok('concurrency budget derived', `remote=${c.remote} local=${c.local} background=${c.background} (power=${c.powerSource}, load=${c.load})`);

  // 4. the governor's own footprint. Most ticks should be a single sysctl fork, with the
  //    staged probes landing periodically — so measure a whole 12-tick cycle rather than
  //    one tick, which may or may not be the one where the probes coincide.
  const CYCLE = 12;
  let forks = 0;
  for (let i = 0; i < CYCLE; i++) { await runtime.sample(); forks += runtime.snapshot().sampleForks; }
  const perTick = forks / CYCLE;
  const idleMs = runtime.currentIntervalMs();
  const perMin = (60000 / idleMs) * perTick;
  const detail = `${forks} forks / ${CYCLE} ticks = ${perTick.toFixed(2)} per tick → ~${perMin.toFixed(1)}/min at the ${idleMs}ms idle cadence`;
  if (perTick <= 2) ok('sampler stays cheap', detail);
  else fail('sampler stays cheap', `${detail} — probe staging is not kicking in`);

  // 5. the regression that shipped: a wrapped subprocess must still run
  const py = await codeExecutor.execute('python', 'print(6*7)');
  const js = await codeExecutor.execute('javascript', 'console.log(6*7)');
  if (js.ok && js.stdout.trim() === '42') ok('wrapped subprocess executes (node)', 'stdout 42');
  else fail('wrapped subprocess executes (node)', `ok=${js.ok} stderr=${(js.stderr || js.error || '').slice(0, 120)}`);
  if (py.ok && py.stdout.trim() === '42') ok('wrapped subprocess executes (python)', 'stdout 42');
  else fail('wrapped subprocess executes (python)', `ok=${py.ok} stderr=${(py.stderr || py.error || '').slice(0, 120)}`);

  // 6. containment. The point is not that the limit is configured — it is that the
  //    kernel enforces it on a process genuinely trying to exhaust memory.
  if (runtime.containmentSupported()) {
    const profile = runtime.containmentFor('exec');
    ok('kernel containment available', `${profile.memoryLimitMb}MB ceiling, jetsam band ${profile.jetsamBand}, kill on exhaustion`);

    const hog = await codeExecutor.execute('javascript',
      'const a=[];for(;;){a.push(Buffer.alloc(16*1024*1024));}');
    if (!hog.ok && /kernel memory limit/i.test(hog.error || '')) {
      ok('runaway process is killed at the ceiling', hog.error);
    } else {
      fail('runaway process is killed at the ceiling', `ok=${hog.ok} error=${(hog.error || 'none').slice(0, 120)}`);
    }
  } else {
    fail('kernel containment available', 'taskpolicy rejected -m/-P/-j on this host');
  }

  console.log('');
  const failed = results.filter(r => !r.pass);
  console.log(`  ${results.length - failed.length}/${results.length} checks passed`);
  console.log('');
  return failed.length === 0 ? 0 : 1;
}

main().then(code => process.exit(code)).catch(err => {
  console.error('self-test crashed:', err);
  process.exit(1);
});

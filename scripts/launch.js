#!/usr/bin/env node
'use strict';

// ─── Launcher ────────────────────────────────────────────────────────────────
// Sizes the Node runtime to the machine before starting the server. Heap limits can only
// be set at startup, so this computes them and execs the real process.
//
// What it sets, and why — every one of these was measured on the target machine rather
// than copied from a tuning listicle:
//
//   --max-old-space-size
//     V8 defaults to ~4.2GB of old space on a 16GB Mac. That is a quarter of the machine
//     that Node is allowed to grow into before GC gets serious about reclaiming — on a
//     box where a 7B model needs 5GB of the SAME unified pool. This is not a speed knob:
//     it makes V8 collect earlier instead of expanding into memory the model needs. The
//     app's steady-state heap is tens of MB (the packed vector index is ~9MB at the
//     6000-document cap), so the ceiling is generous even after being lowered.
//
// What it deliberately does NOT set:
//
//   UV_THREADPOOL_SIZE
//     The obvious move is to raise it from the default 4. Measured on this machine with
//     600 parallel file reads × 5 rounds: 4 threads 53ms, 6 threads 58ms, 8 threads 65ms,
//     10 threads 67ms. Reads off Apple Silicon's NVMe are not IO-bound, so extra pool
//     threads only add contention and cross-cluster scheduling. Raising it would have
//     been a pessimization.
//
//   --max-semi-space-size
//     Measured against the allocation pattern the SSE path actually produces (3M short
//     lived JSON strings): 160ms default vs 159ms at 32MB. No effect, so no flag.
//
//   QoS clamps on the server itself
//     The server streams the response you are watching. It belongs on the performance
//     cores. Only its helpers get clamped.

const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// The launcher is the only place a heap limit can be applied, because V8 fixes it at
// process start. So it reads the same settings store the UI writes to — otherwise the
// "Node heap limit" slider would save a value that never took effect, which is worse
// than not offering the setting at all.
const settings = require('../server/settings');

const BYTES_PER_GB = 1073741824;
const totalGb = os.totalmem() / BYTES_PER_GB;

const heapMb = settings.get('memory.heapMb');
const heapSource = settings.sourceOf('memory.heapMb');
const nodeFlags = [`--max-old-space-size=${heapMb}`];

// Respect anything the operator already put in NODE_OPTIONS.
const existing = process.env.NODE_OPTIONS || '';
const flags = existing.includes('--max-old-space-size') ? [] : nodeFlags;

const target = path.join(__dirname, '..', 'server.js');
const args = [...flags, target, ...process.argv.slice(2)];

if (process.env.SWARM_LAUNCH_QUIET !== '1') {
  console.log(`[launch] ${Math.round(totalGb)}GB host · preset "${settings.preset}" · node heap capped at ${heapMb}MB (${heapSource}) `
    + `· V8 default here would be ~${Math.round(totalGb * 0.26 * 1024)}MB · the rest of unified memory is left for models`);
}

const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env });

// Forward signals so Ctrl-C and `kill` reach the server rather than orphaning it.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { try { child.kill(sig); } catch (e) {} });
}
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code == null ? 0 : code);
});

#!/usr/bin/env node
'use strict';

// ─── npm run ci ──────────────────────────────────────────────────────────────
// One command, every check, in a clean temp home:
//   1 lint   2 typecheck   3 node --test (test/)   4 the existing scripts/*-test.js suites
//   5 browser smoke tests (skipped when no browser is installed)
//   6 scripts/mac-selftest.js, last, informational (timing based; its failure never fails CI)
// Every step runs with HOME, TMPDIR and SWARM_DATA_DIR in a fresh temp folder and a scrubbed
// environment (PATH, HOME, LANG, TMPDIR, SWARM_DATA_DIR, plus CI and the Playwright browser
// path when set). Nothing reads the real home folder or real keys.
// Exit code: 0 when every required step passed, 1 otherwise.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ci-'));
let stepNo = 0;

/** @returns {Record<string, string>} */
function cleanEnv() {
  const dir = path.join(tmpRoot, 'step' + (++stepNo));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  /** @type {Record<string, string>} */
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: home,
    LANG: process.env.LANG || 'en_US.UTF-8',
    TMPDIR: home,
    SWARM_DATA_DIR: path.join(dir, 'data'),
  };
  for (const name of ['CI', 'PLAYWRIGHT_BROWSERS_PATH', 'CHROMIUM_PATH']) if (process.env[name]) env[name] = process.env[name];
  return env;
}

/**
 * The `*:check` scripts that `npm run check` chains, in order, without mac:check.
 * Read from package.json so a new suite is picked up without editing this file.
 * @returns {{ name: string, args: string[] }[]}
 */
function suites() {
  const chain = String(pkg.scripts.check || '').split('&&').map((s) => s.trim());
  const out = [];
  for (const part of chain) {
    const m = /^npm run (\S+)$/.exec(part);
    if (!m || m[1] === 'mac:check') continue;
    const cmd = String(pkg.scripts[m[1]] || '');
    if (!cmd.startsWith('node ')) continue;
    out.push({ name: m[1], args: cmd.slice(5).split(/\s+/) });
  }
  return out;
}

/** @type {{ name: string, ok: boolean, required: boolean, note?: string, ms: number }[]} */
const results = [];

/**
 * @param {string} name
 * @param {string[]} nodeArgs arguments for node
 * @param {{ required?: boolean, env?: Record<string, string>, retries?: number }} [o]
 *   retries: run again when it fails (the suites contain timing benchmarks, e.g. vector:check's
 *   "packed layout is faster", that fail on a busy machine and pass alone)
 */
function run(name, nodeArgs, o = {}) {
  const required = o.required !== false;
  console.log(`\n=== ${name} ===`);
  const t0 = Date.now();
  let r = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, env: o.env || cleanEnv(), stdio: 'inherit' });
  for (let i = 0; r.status !== 0 && i < (o.retries || 0); i++) {
    console.log(`--- ${name} failed (${r.signal ? 'signal ' + r.signal : 'exit ' + r.status}); running it once more ---`);
    r = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, env: o.env || cleanEnv(), stdio: 'inherit' });
  }
  const ok = r.status === 0;
  results.push({ name, ok, required, ms: Date.now() - t0, note: ok ? undefined : (r.signal ? `signal ${r.signal}` : `exit ${r.status}`) });
  return ok;
}

run('lint', [path.join('node_modules', 'eslint', 'bin', 'eslint.js'), '.']);
run('typecheck', [path.join('node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json']);
// A glob, not the folder: `node --test test/` is read as a file name on Node 26.
// spec on screen, tap in a file so the totals (# pass, # fail, # todo) can be printed below.
const tapFile = path.join(tmpRoot, 'node-test.tap');
run('node --test', ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=tap', `--test-reporter-destination=${tapFile}`, 'test/**/*.test.js']);
if (fs.existsSync(tapFile)) {
  const totals = fs.readFileSync(tapFile, 'utf8').split('\n').filter((l) => /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(l));
  console.log('\n' + totals.join('\n'));
}
for (const s of suites()) run(s.name, s.args, { retries: 1 });

// Browser smoke tests: skip cleanly when no browser is installed.
const browserAvailable = require('./browser-available');
if (browserAvailable()) {
  const { startServer } = require('../test/helpers/server');
  (async () => {
    const srv = await startServer();
    try {
      run('ui-smoke', ['scripts/ui-smoke.js'], { env: { ...cleanEnv(), BASE: srv.base } });
    } finally { await srv.stop(); }
    run('mobile-smoke', ['scripts/mobile-smoke.js']);
    finish();
  })().catch((e) => { console.error(e); results.push({ name: 'smoke', ok: false, required: true, ms: 0, note: String(e.message) }); finish(); });
} else {
  console.log('\n=== ui-smoke, mobile-smoke ===\nSKIP: no browser installed (npx playwright install chromium)');
  results.push({ name: 'ui-smoke, mobile-smoke', ok: true, required: false, ms: 0, note: 'skipped, no browser' });
  finish();
}

function finish() {
  // Informational and last: timing based, flaky on a busy machine.
  run('mac-selftest (informational)', ['scripts/mac-selftest.js'], { required: false });
  console.log('\n=== summary ===');
  for (const r of results) {
    const mark = r.ok ? 'ok  ' : (r.required ? 'FAIL' : 'info');
    console.log(`${mark} ${r.name} (${(r.ms / 1000).toFixed(1)}s)${r.note ? ' - ' + r.note : ''}`);
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.exit(results.some((r) => r.required && !r.ok) ? 1 : 0);
}

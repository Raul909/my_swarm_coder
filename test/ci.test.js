'use strict';

// The CI wiring itself. Named after the findings it closes (C-14, C-16 of the audit); these two
// are real tests, not todo, because slice S1 fixes them.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { src } = require('./helpers/files');

test('C-14 npm run ci runs mac-selftest last and as information only, and every suite before it', () => {
  const pkg = JSON.parse(src('package.json'));
  assert.equal(pkg.scripts.ci, 'node scripts/ci.js');
  const ci = src('scripts/ci.js');
  assert.ok(ci.indexOf("run('mac-selftest (informational)'") > ci.indexOf('suites()'), 'mac-selftest runs after the suites');
  assert.match(ci, /mac-selftest[^\n]*required: false/);
  for (const name of ['lint', 'typecheck', 'test', 'routes']) assert.ok(pkg.scripts[name], `npm run ${name} exists`);
});

test('C-16 a workflow runs npm run ci on push and pull_request for ubuntu and macos, without secrets', () => {
  const wf = src('.github/workflows/ci.yml');
  assert.match(wf, /^on:\s*\n\s+push:\s*\n\s+pull_request:/m);
  assert.match(wf, /ubuntu-latest/);
  assert.match(wf, /macos-latest/);
  assert.match(wf, /run: npm ci\b/);
  assert.match(wf, /run: npm run ci\b/);
  assert.match(wf, /node-version-file: \.nvmrc/);
  assert.ok(!/secrets\./.test(wf), 'no secrets');
});

test('C-14 the browser smoke tests skip cleanly when no browser is installed', () => {
  for (const f of ['scripts/ui-smoke.js', 'scripts/mobile-smoke.js']) {
    assert.match(src(f), /browser-available/, f);
  }
});

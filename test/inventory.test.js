'use strict';

// Every confirmed bug id of PLAN.md section 2 has exactly one named test (todo until fixed).
// Split ids carry the suffixes the DONE WHEN lines of the slices use.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { walk } = require('./helpers/files');

const EXPECTED = [
  'V-01', 'V-02', 'V-03', 'V-04', 'V-05', 'V-06', 'V-07', 'V-08',
  'V-09-projects', 'V-09-sessions', 'V-09-custom', 'V-09-vector', 'V-09-memory',
  'V-10', 'V-11', 'V-12', 'V-13', 'V-14', 'V-15', 'V-16', 'V-17', 'V-18', 'V-19',
  'V-20-execute', 'V-20-custom', 'V-21', 'V-22', 'V-23', 'V-24', 'V-25', 'V-26',
  'V-27-account', 'V-27-registry', 'V-28', 'V-29', 'V-30', 'V-31', 'V-32', 'V-33',
  'V-35', 'V-36', 'V-37-cli', 'V-37-aider', 'V-38', 'V-39', 'V-40', 'V-42', 'V-43', 'V-47',
  'C-01', 'C-02', 'C-03', 'C-04', 'C-05', 'C-06', 'C-07', 'C-08', 'C-09', 'C-10',
  'C-11', 'C-12', 'C-13', 'C-15', 'C-17', 'C-18',
];

test('inventory: one bug() or fixed() test per confirmed bug id, 59 or more', () => {
  /** @type {Map<string, number>} */
  const found = new Map();
  for (const file of walk(__dirname).filter((f) => f.endsWith('.test.js') && !f.endsWith('inventory.test.js'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^(?:bug|fixed)\('([VC]-\d\d(?:-[a-z]+)?)'/gm)) found.set(m[1], (found.get(m[1]) || 0) + 1);
  }
  const missing = EXPECTED.filter((id) => !found.has(id));
  const extra = [...found.keys()].filter((id) => !EXPECTED.includes(id));
  const twice = [...found.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  assert.deepEqual({ missing, extra, twice }, { missing: [], extra: [], twice: [] });
  assert.ok(EXPECTED.length >= 59, 'expected list has ' + EXPECTED.length);
});

test('inventory: every test folder belongs to one slice', () => {
  const dirs = fs.readdirSync(__dirname, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(dirs, ['agents', 'auth', 'deps', 'desktop', 'docs', 'extensions', 'helpers', 'routing', 'server-core', 'state', 'ui', 'unit']);
  assert.ok(fs.existsSync(path.join(__dirname, 'server-core', 'server-core.test.js')));
});

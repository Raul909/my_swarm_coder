'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { makeSandbox } = require('../helpers/server');
const { modeOf } = require('../helpers/files');
const { readJson, writeJsonAtomic, isCorrupt, acknowledgeCorrupt } = require('../../server/utils/atomic-json');

test('atomic-json: writes, reads back, leaves no temp file', () => {
  const box = makeSandbox();
  try {
    const f = path.join(box.root, 'sub', 'a.json');
    writeJsonAtomic(f, { a: 1 });
    assert.deepEqual(readJson(f, null), { a: 1 });
    assert.deepEqual(fs.readdirSync(path.dirname(f)), ['a.json']);
    writeJsonAtomic(f, { a: 2 });
    assert.deepEqual(readJson(f, null), { a: 2 });
  } finally { box.cleanup(); }
});

test('atomic-json: a missing file gives the fallback', () => {
  const box = makeSandbox();
  try {
    assert.deepEqual(readJson(path.join(box.root, 'none.json'), []), []);
  } finally { box.cleanup(); }
});

test('atomic-json: the file mode is 600 by default, also when the file already existed with another mode', () => {
  const box = makeSandbox();
  try {
    const f = path.join(box.root, 'k.json');
    fs.writeFileSync(f, '{}', { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    writeJsonAtomic(f, { k: 1 });
    assert.equal(modeOf(f), '600');
  } finally { box.cleanup(); }
});

test('atomic-json: a corrupt file keeps a .bad copy and is not overwritten', () => {
  const box = makeSandbox();
  try {
    const f = path.join(box.root, 'c.json');
    fs.writeFileSync(f, '{not json');
    assert.deepEqual(readJson(f, { empty: true }), { empty: true });
    assert.ok(isCorrupt(f));
    assert.equal(fs.readFileSync(f + '.bad', 'utf8'), '{not json');
    assert.throws(() => writeJsonAtomic(f, { new: 1 }), /** @param {any} e */ (e) => e.code === 'EJSON_CORRUPT');
    assert.equal(fs.readFileSync(f, 'utf8'), '{not json', 'the corrupt original must stay');
    acknowledgeCorrupt(f);
    writeJsonAtomic(f, { new: 1 });
    assert.deepEqual(readJson(f, null), { new: 1 });
    assert.equal(fs.readFileSync(f + '.bad', 'utf8'), '{not json', 'the .bad copy must stay');
  } finally { box.cleanup(); }
});

test('atomic-json: a second corrupt read keeps both .bad copies', () => {
  const box = makeSandbox();
  try {
    const f = path.join(box.root, 'd.json');
    fs.writeFileSync(f, '{one');
    readJson(f, null);
    fs.writeFileSync(f, '{two');
    readJson(f, null);
    const bad = fs.readdirSync(box.root).filter((n) => n.startsWith('d.json.bad'));
    assert.equal(bad.length, 2, bad.join(','));
  } finally { box.cleanup(); }
});

test('atomic-json: reading the same corrupt file again and again keeps one .bad copy', async () => {
  const box = makeSandbox();
  try {
    const f = path.join(box.root, 'r.json');
    fs.writeFileSync(f, '{still broken');
    for (let i = 0; i < 5; i++) {
      readJson(f, null);
      await new Promise((r) => setTimeout(r, 3));   // a new millisecond each time, as between requests
    }
    const bad = fs.readdirSync(box.root).filter((n) => n.startsWith('r.json.bad'));
    assert.deepEqual(bad, ['r.json.bad']);
    assert.ok(isCorrupt(f));
  } finally { box.cleanup(); }
});

test('atomic-json: a failed write leaves the old file and no temp file', () => {
  const box = makeSandbox();
  try {
    const dir = path.join(box.root, 'e');
    const f = path.join(dir, 'e.json');
    writeJsonAtomic(f, { ok: 1 });
    const circular = {}; circular.self = circular;
    assert.throws(() => writeJsonAtomic(f, circular));
    assert.deepEqual(readJson(f, null), { ok: 1 });
    assert.deepEqual(fs.readdirSync(dir), ['e.json']);
  } finally { box.cleanup(); }
});

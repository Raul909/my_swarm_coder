'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { makeSandbox } = require('../helpers/server');
const { isSafeId, assertSafeId, isInside, assertInside, resolveInside, isInsideReal } = require('../../server/utils/safe-id');

test('safe-id: accepts lowercase letters, digits and dashes up to 64 characters', () => {
  for (const ok of ['a', 'abc-123', 'f12605d2-c7a6-47ae-a94a-802cd40c6056', 'a'.repeat(64)]) assert.ok(isSafeId(ok), ok);
});

test('safe-id: refuses traversal, separators, case, empty, long and non-strings', () => {
  for (const bad of ['', '..', '.', '../x', 'a/b', 'a\\b', '..%2fx', 'A', 'a b', 'a.json', 'a'.repeat(65), '%2e%2e', 'a\0b']) assert.ok(!isSafeId(bad), JSON.stringify(bad));
  for (const bad of [undefined, null, 1, {}, ['a']]) assert.ok(!isSafeId(bad));
});

test('safe-id: assertSafeId throws a 400 with code BAD_ID', () => {
  assert.equal(assertSafeId('ok-1'), 'ok-1');
  assert.throws(() => assertSafeId('..', 'project id'), /** @param {any} e */ (e) => e.status === 400 && e.code === 'BAD_ID' && /project id/.test(e.message));
});

test('safe-id: isInside and assertInside', () => {
  assert.ok(isInside('/a/b', '/a/b'));
  assert.ok(isInside('/a/b', '/a/b/c/d'));
  assert.ok(!isInside('/a/b', '/a/b-evil'), 'a sibling that shares the name prefix');
  assert.ok(!isInside('/a/b', '/a/b/../c'));
  assert.ok(!isInside('/a/b', '/a'));
  assert.equal(assertInside('/a/b', '/a/b/c'), '/a/b/c');
  assert.throws(() => assertInside('/a/b', '/etc/passwd'), /** @param {any} e */ (e) => e.status === 403 && e.code === 'OUTSIDE_ROOT');
});

test('safe-id: resolveInside joins and checks', () => {
  assert.equal(resolveInside('/a/b', 'c', 'd.json'), path.join('/a/b', 'c', 'd.json'));
  assert.throws(() => resolveInside('/a/b', '..', 'x'));
});

test('safe-id: isInsideReal follows symlinks and handles files that do not exist yet', () => {
  const box = makeSandbox();
  try {
    const root = path.join(box.root, 'root');
    const outside = path.join(box.root, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, 'link'));
    fs.writeFileSync(path.join(root, 'real.txt'), 'x');
    assert.ok(isInsideReal(root, path.join(root, 'real.txt')));
    assert.ok(isInsideReal(root, path.join(root, 'new', 'file.txt')), 'a path that does not exist yet');
    assert.ok(!isInsideReal(root, path.join(root, 'link', 'secret.txt')), 'through a link that leaves the root');
    assert.ok(!isInsideReal(root, path.join(root, 'link', 'not', 'there.txt')));
    assert.ok(!isInsideReal(root, path.join(root, '..', 'outside')));
    fs.symlinkSync(path.join(outside, 'new.txt'), path.join(root, 'dangling'));
    assert.ok(!isInsideReal(root, path.join(root, 'dangling')), 'a dangling link whose target is outside the root');
  } finally { box.cleanup(); }
});

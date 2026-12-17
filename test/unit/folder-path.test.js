'use strict';

// Every way people write a folder path, on both systems (server/utils/folder-path.js).

const assert = require('node:assert/strict');
const { test } = require('node:test');
// Computed path on purpose: tsc follows literal require() calls into server/**, which is not typed yet.
/** @param {string} p @returns {any} */
const load = (p) => require(require('node:path').join(__dirname, '..', '..', p));
const { folderCandidates } = load('server/utils/folder-path');

const mac = (/** @type {unknown} */ raw) => folderCandidates(raw, { platform: 'darwin', home: '/Users/sam' });
const win = (/** @type {unknown} */ raw) => folderCandidates(raw, { platform: 'win32', home: 'C:\\Users\\sam' });

test('macOS: plain, quoted, home, trailing slash, file address and terminal-escaped paths', () => {
  assert.deepEqual(mac('/Users/sam/My App'), ['/Users/sam/My App']);
  assert.deepEqual(mac('  "/Users/sam/My App"  '), ['/Users/sam/My App']);
  assert.deepEqual(mac("'/Users/sam/My App/'"), ['/Users/sam/My App']);
  assert.deepEqual(mac('~'), ['/Users/sam']);
  assert.deepEqual(mac('~/code'), ['/Users/sam/code']);
  assert.deepEqual(mac('file:///Users/sam/My%20App'), ['/Users/sam/My App']);
  // The literal spelling comes first, so a folder that really has a backslash still opens.
  assert.deepEqual(mac('/Users/sam/My\\ App\\ \\(v2\\)'), ['/Users/sam/My\\ App\\ \\(v2\\)', '/Users/sam/My App (v2)']);
});

test('Windows: drive, home, quoted "Copy as path", either slash, network share and file address', () => {
  assert.deepEqual(win('"C:\\Users\\sam\\My App"'), ['C:\\Users\\sam\\My App']);
  assert.deepEqual(win('C:/Users/sam/My App/'), ['C:\\Users\\sam\\My App']);
  assert.deepEqual(win('~\\code'), ['C:\\Users\\sam\\code']);
  assert.deepEqual(win('~/code'), ['C:\\Users\\sam\\code']);
  assert.deepEqual(win('D:'), ['D:\\'], '"D:" means the top of the drive, not its current folder');
  assert.deepEqual(win('\\\\nas\\share\\app'), ['\\\\nas\\share\\app']);
  assert.deepEqual(win('file:///C:/Users/sam/My%20App'), ['C:\\Users\\sam\\My App']);
});

test('a path that is not a full path is refused, not opened inside Swarm', () => {
  for (const raw of ['code/my-app', './x', '..', '', '   ', '""', undefined, null, 5]) {
    assert.throws(() => mac(raw), { code: 'BAD_PATH', status: 400 }, String(raw));
    assert.throws(() => win(raw), { code: 'BAD_PATH', status: 400 }, String(raw));
  }
  assert.throws(() => win('code\\my-app'), { code: 'BAD_PATH' });
});

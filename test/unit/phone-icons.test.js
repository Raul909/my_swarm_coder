'use strict';

// The phone's page (public/mobile/) runs the same modules as the computer's page, and each page
// brings its own set of icons. An icon that a module draws and a page does not have is an empty box.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const read = (/** @type {string} */ file) => fs.readFileSync(path.join(PUBLIC, file), 'utf8');

/** @param {string} html @returns {Map<string, string>} name → its drawing */
const icons = (html) => new Map([...html.matchAll(/<symbol id="i-([\w-]+)"(.*?)<\/symbol>/gs)].map((m) => [m[1], m[2].replace(/\s+/g, ' ')]));

/** The modules a script loads, itself included. @param {string} file @returns {string[]} */
function modules(file, seen = new Set()) {
  if (seen.has(file)) return [];
  seen.add(file);
  for (const m of read(file).matchAll(/from '(\.[^']+)'/g)) modules(path.posix.join(path.posix.dirname(file), m[1]), seen);
  return [...seen];
}

test('the phone\'s page has every icon that its scripts draw, the same as on the computer', () => {
  const computer = icons(read('index.html'));
  const phone = icons(read('mobile/index.html'));
  assert.ok(computer.size > 40 && phone.size > 20, 'no icons were found: has the markup changed?');
  for (const [name, drawing] of phone) assert.equal(drawing, computer.get(name), `${name} is drawn differently on the phone`);

  const files = modules('mobile/mobile.js');
  assert.ok(files.includes('js/turns.js') && files.includes('js/run.js'), files.join(', '));
  // Any word of the scripts that is the name of an icon counts as one that may be drawn.
  const words = new Set(files.flatMap((f) => [...read(f).matchAll(/'([\w-]+)'/g)].map((m) => m[1])));
  assert.deepEqual([...words].filter((w) => computer.has(w) && !phone.has(w)), [], 'add these to public/mobile/index.html');
});

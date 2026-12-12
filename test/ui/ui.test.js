'use strict';

// Slice S8: web UI data loss. One test per confirmed bug id (todo until fixed).
// The real reproductions need a browser (Playwright). Until one is installed they stay pending.

const assert = require('node:assert/strict');
const { bug, pending } = require('../helpers/bug');
const { src } = require('../helpers/files');

bug('V-04', 'a broken swarm_dispatched value in localStorage does not kill the phone page', () => {
  assert.ok(!/=\s*JSON\.parse\(localStorage\.getItem\('swarm_dispatched'\)/.test(src('public/mobile/mobile.js')), 'swarm_dispatched is parsed without a guard');
});
bug('V-15', 'saving a file that changed on disk answers 409 and offers a reload', () => {
  pending('open a file, change it on disk, save; expect 409 (needs S2 baseMtime) (public/js/workspace.js:382)');
});
bug('V-16', 'text typed during a save is not marked saved', () => {
  pending('browser: type during the PUT, expect the buffer to stay dirty (workspace.js:382-383)');
});
bug('V-17', 'Stop after switching project stops the running turn', () => {
  pending('browser: start a turn, switch project, press Stop (agents.js:228,487,512,567)');
});
bug('V-18', 'closing a terminal with a running process asks first', () => {
  pending('browser: run sleep, click x, expect a confirm (terminal.js:133,176)');
});
bug('V-42', 'a failed PATCH of model and permission stops the turn from starting', () => {
  pending('browser: make PATCH fail, expect no turn (agents.js:476-486)');
});
bug('V-43', 'a remote image in a model reply is not loaded', () => {
  pending('browser: render markdown with an https image, expect no request (ui.js:93)');
});
bug('V-47', 'the running session id is kept apart from the current one', () => {
  pending('see V-17 (agents.js:228,487,512,567)');
});
bug('C-12', 'switching project while busy is blocked or aborts the turn', () => {
  pending('browser: switch project during a turn (workspace.js:29-43)');
});

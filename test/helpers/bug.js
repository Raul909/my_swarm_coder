'use strict';

// ─── One named test per confirmed bug ────────────────────────────────────────
// bug('V-05', 'a project id of ".." is refused', async () => { ... }) registers a test whose
// name starts with the id from doctrine/swarm-coder-2026-12-13/PLAN.md section 2, so
//   node --test --test-name-pattern='V-05' test/
// finds it. The test is marked `todo`: it states the FIXED behaviour, fails today, and the
// failure does not fail the run. The slice that fixes the bug deletes the `todo` option
// (change `bug(` to `fixed(`) and must make the test pass.
//
// Keep ids out of every other test name, or a slice's name pattern will pick it up.

const assert = require('node:assert/strict');
const { test } = require('node:test');

/**
 * Known bug, not fixed yet: reported as `todo`.
 * @param {string} id like 'V-05' or 'V-09-projects'
 * @param {string} title what must be true once fixed
 * @param {() => Promise<void> | void} fn
 */
function bug(id, title, fn) {
  test(`${id} ${title}`, { todo: `slice ${sliceOf(id)}` }, fn);
}

/**
 * Bug that is fixed: a normal test. Slices switch their tests from bug() to fixed().
 * @param {string} id
 * @param {string} title
 * @param {() => Promise<void> | void} fn
 */
function fixed(id, title, fn) {
  test(`${id} ${title}`, fn);
}

/** @param {string} id */
function sliceOf(id) {
  const base = id.replace(/-[a-z]+$/, '');
  /** @type {Record<string, string>} */
  const map = {
    'V-01': 'S2', 'V-05': 'S2', 'V-06': 'S2', 'V-07': 'S2', 'V-08': 'S2', 'V-33': 'S2', 'V-35': 'S2', 'C-18': 'S2',
    'V-02': 'S3', 'V-21': 'S3', 'V-24': 'S3', 'V-25': 'S3', 'V-32': 'S3', 'V-36': 'S3',
    'V-22': 'S4', 'V-23': 'S4', 'V-30': 'S4', 'V-11': 'S4', 'V-12': 'S4', 'V-13': 'S4', 'V-14': 'S4', 'C-13': 'S4',
    'V-03': 'S5', 'V-38': 'S5', 'V-31': 'S5',
    'C-01': 'S7', 'C-02': 'S7', 'C-03': 'S7', 'C-04': 'S7', 'C-05': 'S7', 'C-06': 'S7', 'C-07': 'S7', 'C-08': 'S7', 'C-09': 'S7', 'C-11': 'S7', 'C-15': 'S7',
    'V-04': 'S8', 'V-15': 'S8', 'V-16': 'S8', 'V-17': 'S8', 'V-18': 'S8', 'V-42': 'S8', 'V-43': 'S8', 'V-47': 'S8', 'C-12': 'S8',
    'V-28': 'S9',
    'V-39': 'S11', 'C-17': 'S11',
    'V-10': 'S6', 'V-26': 'S6', 'V-29': 'S6', 'V-19': 'S6', 'C-10': 'S6',
    'V-40': 'S10',
  };
  if (id.startsWith('V-09')) return { 'V-09-projects': 'S2', 'V-09-sessions': 'S4', 'V-09-custom': 'S5', 'V-09-vector': 'S7', 'V-09-memory': 'S6' }[id] || '?';
  if (id.startsWith('V-20')) return id.endsWith('execute') ? 'S2' : 'S5';
  if (id.startsWith('V-27')) return id.endsWith('account') ? 'S3' : 'S7';
  if (id.startsWith('V-37')) return id.endsWith('cli') ? 'S4' : 'S5';
  return map[base] || '?';
}

/**
 * For a bug that has no executable reproduction yet: fails with the reason. Use inside bug().
 * The owning slice replaces the call with a real assertion before it switches to fixed().
 * @param {string} what how the bug would be reproduced
 * @returns {never}
 */
function pending(what) {
  throw new assert.AssertionError({ message: `no reproduction written yet: ${what}` });
}

module.exports = { bug, fixed, pending };

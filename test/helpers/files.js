'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REPO } = require('./server');

/** Source text of a repo file, for the few bugs that can only be shown by reading code. @param {string} rel */
function src(rel) { return fs.readFileSync(path.join(REPO, rel), 'utf8'); }

/** Mode bits of a file as an octal string like '600'. @param {string} file */
function modeOf(file) { return (fs.statSync(file).mode & 0o777).toString(8); }

/** Every file below dir. @param {string} dir @returns {string[]} */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { src, modeOf, walk, sleep };

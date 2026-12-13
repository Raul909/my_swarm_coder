'use strict';

// Slice S9: dependencies.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixed } = require('../helpers/bug');

// `npm audit` needs the registry, so the run itself checks the lockfile offline: no production
// package may sit in a critical or high advisory range that `npm audit --omit=dev` reported on
// 2026-12-13. A new advisory published later is caught by the audit, not by this test.
/** @type {Record<string, string | null>} name -> first fixed version (null: must be absent) */
const FIRST_FIXED = {
  'proxy-addr': '2.0.8',          // critical GHSA-jqcg-44mw-7w3h
  'body-parser': '1.20.9',
  'dompurify': '3.5.0',
  'ws': '8.23.0',
  'sharp': '0.35.5',
  'protobufjs': '7.6.1',
  'onnxruntime-web': '1.17.0',
  '@xenova/transformers': null,   // unmaintained, no fixed release; replaced by @huggingface/transformers
  'onnx-proto': null,
};

/** @param {string} v */
const core = (v) => v.split('-')[0].split('.').map(Number);
/** @param {string} a @param {string} b */
const atLeast = (a, b) => {
  const x = core(a), y = core(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
};

fixed('V-28', 'npm audit reports no critical or high advisory in production dependencies', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package-lock.json'), 'utf8'));
  /** @type {string[]} */
  const bad = [];
  for (const [where, meta] of Object.entries(lock.packages || {})) {
    if (!where || meta.dev) continue;
    const name = where.slice(where.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (!(name in FIRST_FIXED)) continue;
    const floor = FIRST_FIXED[name];
    if (floor === null || !atLeast(meta.version, floor)) bad.push(`${where}@${meta.version}`);
  }
  assert.deepEqual(bad, []);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies['@huggingface/transformers'], 'the embedder library is a production dependency');
});

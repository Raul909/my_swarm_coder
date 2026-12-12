'use strict';

// Slice S10: desktop, phone, release.

const assert = require('node:assert/strict');
const { bug } = require('../helpers/bug');
const { src } = require('../helpers/files');

bug('V-40', 'the macOS build is signed with a Developer ID and notarised, not ad hoc', () => {
  assert.ok(!/"--sign",\s*"-"/.test(src('desktop/packaging/build.py')), 'build.py signs ad hoc (-s -)');
});

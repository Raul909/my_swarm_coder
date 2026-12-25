'use strict';

// Slice S11: docs and repo hygiene.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bug, fixed } = require('../helpers/bug');
const { REPO } = require('../helpers/server');
const { src } = require('../helpers/files');

bug('V-39', 'swarm-orchestrator.sh does not source a key file or print key prefixes', () => {
  assert.ok(!/^\s*(source|\.)\s+/m.test(src('swarm-orchestrator.sh')), 'the script sources a file');
});
fixed('C-17', 'a LICENSE file exists and package.json names the license', () => {
  assert.ok(fs.existsSync(path.join(REPO, 'LICENSE')), 'no LICENSE file');
  assert.ok(JSON.parse(src('package.json')).license, 'package.json has no license field');
});

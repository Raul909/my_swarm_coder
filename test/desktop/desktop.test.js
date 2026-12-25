'use strict';

// Slice S10: desktop, phone, release.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { bug } = require('../helpers/bug');
const { src } = require('../helpers/files');

bug('V-40', 'the macOS build is signed with a Developer ID and notarised, not ad hoc', () => {
  assert.ok(!/"--sign",\s*"-"/.test(src('desktop/packaging/build.py')), 'build.py signs ad hoc (-s -)');
});

test('the desktop app keeps its port when phone access goes on and off, and a paired phone keeps its own', (t) => {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) { t.skip('no Python here'); return; }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-port-'));
  try {
    const r = spawnSync(python, ['-c', `
import json, socket
from swarm_desktop import server as s
first = s.pick_port(False)
print(json.dumps([first == p for p in (s.pick_port(True), s.pick_port(True), s.pick_port(False))]))

# From 1.4: the window and the phones each had a port.
phone = s.free_port()
s.store_set("phonePort", phone)
print(json.dumps([s.pick_port(False) == first, s.pick_port(True) == phone, s.pick_port(False) == phone]))

# Another program has the port.
with socket.socket() as other:
    other.bind(("0.0.0.0", phone))
    other.listen()
    print(json.dumps([s.pick_port(True) != phone]))
`], { cwd: path.join(__dirname, '..', '..', 'desktop'), env: { ...process.env, SWARM_DATA_DIR: data, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l)), [[true, true, true], [true, true, true], [true]], r.stdout);
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

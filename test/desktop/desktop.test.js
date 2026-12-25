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

/**
 * What a script prints, a line of JSON each. It has the desktop app's modules and an empty data folder. Skips without Python.
 * @param {import('node:test').TestContext} t
 * @param {string} script
 */
function inPython(t, script) {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) { t.skip('no Python here'); return null; }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-desktop-'));
  try {
    const r = spawnSync(python, ['-c', script], { cwd: path.join(__dirname, '..', '..', 'desktop'), env: { ...process.env, SWARM_DATA_DIR: data, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
}

test('the desktop app keeps its port when phone access goes on and off, and a paired phone keeps its own', (t) => {
  const said = inPython(t, `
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
`);
  if (said) assert.deepEqual(said, [[true, true, true], [true, true, true], [true]]);
});

test('Settings → Phone has every address of this computer, and does not wait for a network that does not know its name', (t) => {
  const said = inPython(t, `
import json, socket, sys, time, types
sys.modules["segno"] = types.ModuleType("segno")   # draws the QR code, which this does not look at
from swarm_desktop import phone
phone.qr_svg = lambda text: ""
server = types.SimpleNamespace(lan=True, external=False, port=51234)

socket.getaddrinfo = lambda *a: [(2, 1, 6, "", ("192.168.77.7", 0))]
print(json.dumps("http://192.168.77.7:51234/mobile/" in phone.status(server)["addresses"]))

def nobody_knows(*a):
    time.sleep(8)
    raise socket.gaierror(8, "not known")
socket.getaddrinfo = nobody_knows
start = time.monotonic()
phone.status(server)
print(json.dumps(time.monotonic() - start < 4))
`);
  if (said) assert.deepEqual(said, [true, true]);
});

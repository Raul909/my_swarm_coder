'use strict';

// Settings → Phone says whether a phone got through to this computer (server/auth/guard.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-guard-'));
process.env.SWARM_DATA_DIR = data;   // the guard writes its launch secret there
after(() => fs.rmSync(data, { recursive: true, force: true }));

/** Load a server module at runtime, so the type check stays on the tests. @param {string} p @returns {any} */
const load = (p) => require(path.join(__dirname, '..', '..', p));
const guard = load('server/auth/guard');

/** A request as the server sees it. @param {string} remoteAddress */
const ask = (remoteAddress) => guard.middleware({ method: 'GET', url: '/api/ping', path: '/api/ping', headers: { host: 'localhost' }, socket: { remoteAddress } }, {}, () => {});

test('only a request from another device counts as a phone that got through', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) ask(a);
  // The desktop app asks the server at this computer's own network address, to find a firewall.
  for (const i of Object.values(os.networkInterfaces()).flat()) if (i) { ask(i.address); ask(`::ffff:${i.address}`); }
  assert.equal(guard.otherDeviceAt(), 0);

  ask('::ffff:192.0.2.7');
  assert.ok(Date.now() - guard.otherDeviceAt() < 5000);
});

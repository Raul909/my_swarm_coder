'use strict';

// The harness itself: it must boot server.js safely and stop it cleanly.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { startServer, scrubbedEnv, withServer } = require('./helpers/server');

test('harness: scrubbedEnv keeps only PATH, HOME, LANG, TMPDIR, SWARM_DATA_DIR and what the test names', () => {
  process.env.SWARM_TEST_LEAK = 'secret-value';
  try {
    const env = scrubbedEnv({ home: '/h', dataDir: '/d', extra: { PORT: '1' } });
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'PATH', 'PORT', 'SWARM_DATA_DIR', 'TMPDIR']);
    assert.equal(env.HOME, '/h');
    assert.equal(env.SWARM_DATA_DIR, '/d');
  } finally { delete process.env.SWARM_TEST_LEAK; }
});

test('harness: boots server.js on 127.0.0.1 with a temp home and data dir, then stops it and removes them', async () => {
  const srv = await startServer();
  const { root, dataDir, home } = srv;
  try {
    assert.ok(root.startsWith(fs.realpathSync(require('node:os').tmpdir())), 'sandbox is under the temp dir');
    assert.ok(!dataDir.startsWith(path.resolve(__dirname, '..')), 'data dir is not inside the checkout');
    const ping = await srv.request('GET', '/api/ping');
    assert.equal(ping.status, 200);
    assert.equal(ping.json.ok, true);
    assert.ok(fs.existsSync(path.join(dataDir, '.swarm')), 'state was written under the temp data dir');
    assert.notEqual(home, process.env.HOME);
  } finally { await srv.stop(); }
  assert.ok(!srv.alive());
  assert.ok(!fs.existsSync(root), 'the temp folder is removed');
});

test('harness: a start uses a free port every time', async () => {
  const ports = await Promise.all([withServer(async (a) => a.port), withServer(async (b) => b.port)]);
  assert.ok(ports.every((p) => p > 1024 && p !== 3000));
});

test('harness: the server does not see variables of the test process', async () => {
  process.env.SWARM_TEST_LEAK = 'secret-value';
  try {
    await withServer(async (srv) => {
      const r = await srv.request('GET', '/api/auth/status');
      assert.equal(r.status, 200);
      assert.ok(!srv.output().includes('secret-value'));
      assert.equal(r.json.hasUsers, false, 'a fresh data dir starts without accounts');
    });
  } finally { delete process.env.SWARM_TEST_LEAK; }
});

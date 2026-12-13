'use strict';

// Slice S3: sign-in and local trust. One test per confirmed bug id (todo until fixed).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');
const { bug, fixed, pending } = require('../helpers/bug');
const { withServer } = require('../helpers/server');
const { src, modeOf, walk, sleep } = require('../helpers/files');

const PASSWORD = 'correct horse battery staple';

/**
 * Register on loopback; returns the session token.
 * @param {import('../helpers/server').Server} srv
 * @param {string} username
 * @returns {Promise<string>}
 */
async function register(srv, username) {
  const r = await srv.request('POST', '/api/auth/register', { body: { username, password: PASSWORD } });
  assert.equal(r.status, 200, r.text);
  return r.json.token;
}

fixed('V-02', 'a broken cookie on a WebSocket handshake does not crash the server', () => withServer(async (srv) => {
  const id = 'a'.repeat(36);
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/terminal/${id}`, { headers: { Cookie: 'swarm_sid=%E0' } });
    const done = () => { try { ws.terminate(); } catch { /* closed */ } resolve(undefined); };
    ws.on('error', done); ws.on('close', done); ws.on('unexpected-response', done);
    setTimeout(done, 3000);
  });
  await sleep(300);
  assert.ok(srv.alive(), 'the server process died');
  const r = await srv.request('GET', '/api/ping');
  assert.equal(r.status, 200);
}));

bug('V-21', 'a request without a session cannot open a terminal, even from loopback', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/terminals', { body: {} });
  assert.equal(r.status, 401, 'status ' + r.status);
}));

bug('V-24', 'the session cookie carries Secure when the connection is TLS', () => {
  assert.match(src('server/auth/guard.js'), /Secure/, 'cookieFor never adds Secure');
});

bug('V-25', 'repeated failed logins are rate limited before the password hash is computed', () => withServer(async (srv) => {
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const r = await srv.request('POST', '/api/auth/login', { body: { username: 'nobody' + i, password: 'x'.repeat(12) } });
    seen.push(r.status);
  }
  assert.ok(seen.includes(429), 'no 429 in ' + seen.join(','));
}));

bug('V-27-account', 'account files stay mode 600 after they are rewritten', () => withServer(async (srv) => {
  await register(srv, 'alice');
  const files = walk(path.join(srv.dataDir, '.swarm', 'accounts'));
  assert.ok(files.length > 0, 'no account files written');
  for (const f of files) fs.chmodSync(f, 0o644);
  const r = await srv.request('POST', '/api/auth/login', { body: { username: 'alice', password: PASSWORD } });
  assert.equal(r.status, 200, r.text);
  for (const f of walk(path.join(srv.dataDir, '.swarm', 'accounts'))) assert.equal(modeOf(f), '600', f);
}));

bug('V-32', 'changing a password is throttled like signing in', () => withServer(async (srv) => {
  const token = await register(srv, 'bob');
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const r = await srv.request('POST', '/api/auth/password', {
      headers: { Cookie: 'swarm_sid=' + encodeURIComponent(token) },
      body: { oldPassword: 'wrong-' + i, currentPassword: 'wrong-' + i, newPassword: 'another long passphrase 1' },
    });
    seen.push(r.status);
  }
  assert.ok(seen.includes(429), 'no 429 in ' + seen.join(','));
}));

bug('V-36', 'two parallel registers of one name: exactly one succeeds', () => withServer(async (srv) => {
  const body = { username: 'carol', password: PASSWORD };
  const [a, b] = await Promise.all([
    srv.request('POST', '/api/auth/register', { body }),
    srv.request('POST', '/api/auth/register', { body }),
  ]);
  assert.equal([a.status, b.status].filter((s) => s === 200).length, 1, `statuses ${a.status},${b.status}`);
}));

// Placeholder reference so the unused helper import stays meaningful for later slices.
void pending;

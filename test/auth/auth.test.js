'use strict';

// Slice S3: sign-in and local trust. One test per confirmed bug id; all are fixed, so all must pass.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');
const { test } = require('node:test');
const { fixed } = require('../helpers/bug');
const { withServer } = require('../helpers/server');
const { modeOf, walk, sleep } = require('../helpers/files');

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

// Strict mode as the desktop app starts it (desktop/swarm_desktop/server.py): the launch
// line is silenced, so the secret must not appear anywhere in the server output.
const STRICT = { env: { SWARM_REQUIRE_LOCAL_AUTH: '1', SWARM_LAUNCH_QUIET: '1' } };

fixed('V-21', 'a request without a session cannot open a terminal, even from loopback', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/terminals', { body: {} });
  assert.equal(r.status, 401, 'status ' + r.status);
  const k = await srv.request('GET', '/api/keys');
  assert.equal(k.status, 401, 'keys status ' + k.status);
  const reg = await srv.request('POST', '/api/auth/register', { body: { username: 'mallory', password: PASSWORD } });
  assert.equal(reg.status, 401, 'a cookie-less local program must not be able to create an account: ' + reg.status);
}, STRICT));

test('strict mode: the launch link is swapped once for a cookie and a clean URL', () => withServer(async (srv) => {
  const file = path.join(srv.dataDir, '.swarm', 'launch-secret');
  assert.equal(modeOf(file), '600');
  const secret = fs.readFileSync(file, 'utf8');
  assert.ok(secret.length >= 32);

  const wrong = await srv.raw('GET', '/?launch=not-the-secret');
  assert.equal(wrong.status, 200, 'a wrong secret must not redirect or set a cookie');
  assert.equal(wrong.headers.get('set-cookie'), null);

  const ok = await srv.raw('GET', '/?launch=' + encodeURIComponent(secret) + '&x=1');
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('location'), '/?x=1');
  const cookie = String(ok.headers.get('set-cookie')).split(';')[0];
  assert.match(cookie, /^swarm_local=[0-9a-f]{64}$/);
  assert.ok(!ok.text.includes(secret) && !String(ok.headers.get('location')).includes(secret));

  const without = await srv.request('GET', '/api/keys');
  assert.equal(without.status, 401);
  const withCookie = await srv.request('GET', '/api/keys', { headers: { Cookie: cookie } });
  assert.equal(withCookie.status, 200, withCookie.text);
  const forged = await srv.request('GET', '/api/keys', { headers: { Cookie: 'swarm_local=' + 'a'.repeat(64) } });
  assert.equal(forged.status, 401);
  assert.ok(!srv.output().includes(secret), 'the secret must not be logged');
}, STRICT));

test('strict mode: a terminal WebSocket needs the local cookie too', () => withServer(async (srv) => {
  const secret = fs.readFileSync(path.join(srv.dataDir, '.swarm', 'launch-secret'), 'utf8');
  const ok = await srv.raw('GET', '/?launch=' + encodeURIComponent(secret));
  const cookie = String(ok.headers.get('set-cookie')).split(';')[0];
  const id = 'b'.repeat(36);
  /** @param {Record<string, string>} headers @returns {Promise<string>} */
  const handshake = (headers) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/terminal/${id}`, { headers });
    ws.on('unexpected-response', (_req, res) => { resolve('http ' + res.statusCode); ws.terminate(); });
    ws.on('open', () => { resolve('open'); ws.terminate(); });
    ws.on('error', () => resolve('error'));
    setTimeout(() => { resolve('timeout'); ws.terminate(); }, 3000);
  });
  assert.equal(await handshake({}), 'http 401');
  assert.notEqual(await handshake({ Cookie: cookie }), 'http 401');
}, STRICT));

test('default mode: a plain local request still works until strict becomes the default', () => withServer(async (srv) => {
  const r = await srv.request('GET', '/api/keys');
  assert.equal(r.status, 200, r.text);
}));

fixed('V-24', 'the session cookie carries Secure when the connection is TLS', () => withServer(async (srv) => {
  // The server itself speaks plain HTTP; TLS is what a proxy on this machine reports with X-Forwarded-Proto.
  const tls = await srv.request('POST', '/api/auth/register', { body: { username: 'dora', password: PASSWORD }, headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(tls.status, 200, tls.text);
  assert.match(String(tls.headers.get('set-cookie')), /; Secure/);
  const plain = await srv.request('POST', '/api/auth/login', { body: { username: 'dora', password: PASSWORD } });
  assert.equal(plain.status, 200, plain.text);
  assert.doesNotMatch(String(plain.headers.get('set-cookie')), /Secure/, 'plain http must not get a cookie the browser would drop');
}));

fixed('V-25', 'repeated failed logins are rate limited before the password hash is computed', () => withServer(async (srv) => {
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const r = await srv.request('POST', '/api/auth/login', { body: { username: 'nobody' + i, password: 'x'.repeat(12) } });
    seen.push(r.status);
  }
  assert.ok(seen.includes(429), 'no 429 in ' + seen.join(','));
}));

fixed('V-27-account', 'account files stay mode 600 after they are rewritten', () => withServer(async (srv) => {
  await register(srv, 'alice');
  const files = walk(path.join(srv.dataDir, '.swarm', 'accounts'));
  assert.ok(files.length > 0, 'no account files written');
  for (const f of files) fs.chmodSync(f, 0o644);
  const r = await srv.request('POST', '/api/auth/login', { body: { username: 'alice', password: PASSWORD } });
  assert.equal(r.status, 200, r.text);
  for (const f of walk(path.join(srv.dataDir, '.swarm', 'accounts'))) assert.equal(modeOf(f), '600', f);
}));

fixed('V-32', 'changing a password is throttled like signing in', () => withServer(async (srv) => {
  const token = await register(srv, 'bob');
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const r = await srv.request('POST', '/api/auth/password', {
      headers: { Cookie: 'swarm_sid=' + encodeURIComponent(token) },
      body: { current: 'wrong-' + i, next: 'another long passphrase 1' },   // the field names routes/account.js and public/js/auth.js use
    });
    seen.push(r.status);
  }
  assert.ok(seen.includes(429), 'no 429 in ' + seen.join(','));
}));

fixed('V-36', 'two parallel registers of one name: exactly one succeeds', () => withServer(async (srv) => {
  const body = { username: 'carol', password: PASSWORD };
  const [a, b] = await Promise.all([
    srv.request('POST', '/api/auth/register', { body }),
    srv.request('POST', '/api/auth/register', { body }),
  ]);
  assert.equal([a.status, b.status].filter((s) => s === 200).length, 1, `statuses ${a.status},${b.status}`);
}));

test('the failed-login table stays bounded and forgets old entries', () => {
  const os = require('node:os');
  // Computed path on purpose: a literal require would make tsc follow it into server/**.
  const { Accounts } = require(path.join(__dirname, '..', '..', 'server', 'auth', 'accounts'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-acc-'));
  try {
    const acc = new Accounts({ dir });
    for (let i = 0; i < 6000; i++) acc._fail(`1.2.3.4|name${i}`);
    assert.ok(acc._failures.size <= 5000, 'size ' + acc._failures.size);
    for (const f of acc._failures.values()) f.at -= 16 * 60000;   // everything is now older than the window
    acc._fail('fresh');
    assert.equal(acc._failures.size, 1, 'expired entries should have been dropped');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

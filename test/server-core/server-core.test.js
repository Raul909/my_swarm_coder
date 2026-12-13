'use strict';

// Slice S2: crashes and deletes. One test per confirmed bug id (PLAN.md section 2).
// Each test states the FIXED behaviour of one confirmed bug (slice S2 fixed them all).
// Every server runs in a temp HOME and temp data dir (test/helpers/server.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixed } = require('../helpers/bug');
const { REPO, withServer } = require('../helpers/server');
const { src } = require('../helpers/files');

/**
 * Make a project folder with one file and register it.
 * @param {import('../helpers/server').Server} srv
 * @param {string} [content]
 */
async function makeProject(srv, content = 'hello') {
  const folder = path.join(srv.root, 'proj');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'a.txt'), content);
  const r = await srv.request('POST', '/api/projects', { body: { folderPath: folder } });
  assert.equal(r.status, 200, r.text);
  return { id: r.json.project.id, folder };
}

fixed('V-01', 'POST /api/execute with a non-string code answers 4xx and the server keeps running', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/execute', { body: { code: 1 } }).catch(() => null);
  assert.ok(r && r.status >= 400 && r.status < 500, 'expected a 4xx answer, got ' + (r ? r.status : 'a dropped connection'));
  assert.ok(srv.alive(), 'the server process died');
}));

fixed('V-05', 'DELETE /api/projects/%2e%2e is refused and nothing is deleted', () => withServer(async (srv) => {
  const sentinel = path.join(srv.dataDir, '.swarm', 'sentinel.txt');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'keep');
  const r = await srv.raw('DELETE', '/api/projects/%2e%2e');
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  assert.ok(fs.existsSync(sentinel), 'the state folder was deleted through a ".." project id');
}));

fixed('V-06', 'DELETE a chat with a ../ id is refused and the outside file stays', () => withServer(async (srv) => {
  const { id } = await makeProject(srv);
  const victim = path.join(srv.dataDir, '.swarm', 'victim2.json');
  fs.writeFileSync(victim, '{}');
  const r = await srv.raw('DELETE', `/api/projects/${id}/chats/..%2f..%2f..%2fvictim2`);
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  assert.ok(fs.existsSync(victim), 'a file outside the chats folder was deleted');
}));

fixed('V-07', 'DELETE /api/session/..%2fvictim is refused and the outside file stays', () => withServer(async (srv) => {
  const victim = path.join(srv.dataDir, '.swarm', 'victim.json');
  fs.mkdirSync(path.dirname(victim), { recursive: true });
  fs.writeFileSync(victim, '{}');
  const r = await srv.raw('DELETE', '/api/session/..%2fvictim');
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  assert.ok(fs.existsSync(victim), 'a file outside the sessions folder was deleted');
}));

fixed('V-08', 'PUT file without a string content is a 400 and the file keeps its text', () => withServer(async (srv) => {
  const { id, folder } = await makeProject(srv);
  const file = path.join(folder, 'a.txt');
  const missing = await srv.request('PUT', `/api/projects/${id}/file`, { body: { path: 'a.txt' } });
  assert.equal(missing.status, 400, 'no content: status ' + missing.status);
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello', 'no content emptied the file');
  const wrongType = await srv.request('PUT', `/api/projects/${id}/file`, { body: { path: 'a.txt', content: 123 } });
  assert.equal(wrongType.status, 400, 'content 123: status ' + wrongType.status);
}));

fixed('V-09-projects', 'a corrupt projects.json is kept as .bad and not overwritten by the next save', () => withServer(async (srv) => {
  const dir = path.join(srv.dataDir, '.swarm', 'projects');
  await makeProject(srv); // a save happens here
  assert.ok(fs.existsSync(path.join(dir, 'projects.json.bad')), 'no .bad copy of the corrupt index');
}, {
  seed: ({ dataDir }) => {
    const dir = path.join(dataDir, '.swarm', 'projects');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects.json'), '{not json');
  },
}));

fixed('V-20-execute', 'POST /api/execute: a remote caller without a session is refused (same gate as terminals)', () => {
  // Loaded by a computed path, so the typecheck does not pull the server file in.
  /** @type {any} */
  const { terminalGate } = require(path.join(REPO, 'server/utils/http'));
  /** @param {any} req */
  const run = (req) => {
    let status = 0;
    let passed = false;
    const res = { status(/** @type {number} */ s) { status = s; return this; }, json() { return this; } };
    terminalGate(req, res, () => { passed = true; });
    return { status, passed };
  };
  const remote = run({ loopback: false, session: null });
  assert.ok(!remote.passed && remote.status >= 400, 'a remote caller without a session got through');
  const remoteSignedIn = run({ loopback: false, session: { userId: 'u1' } });
  assert.ok(!remoteSignedIn.passed, 'a remote session got through without SWARM_REMOTE_TERMINAL=1');
});

test('POST /api/execute: loopback without a session runs code; another origin is blocked', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/execute', { body: { language: 'node', code: 'console.log(6 * 7)' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.success, true, r.text);
  assert.match(r.text, /42/);
  const foreign = await srv.request('POST', '/api/execute', { body: { language: 'node', code: '1' }, headers: { Origin: 'http://evil.example' } });
  assert.equal(foreign.status, 403, 'a page on another origin reached /api/execute: ' + foreign.status);
}));

test('POST /api/execute: strict mode refuses a loopback caller without a cookie', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/execute', { body: { language: 'node', code: '1' } });
  assert.equal(r.status, 401, 'status ' + r.status);
}, { env: { SWARM_REQUIRE_LOCAL_AUTH: '1', SWARM_LAUNCH_QUIET: '1' } }));

fixed('V-33', 'a link inside a project that points outside it cannot be read', () => withServer(async (srv) => {
  const { id, folder } = await makeProject(srv);
  const outside = path.join(srv.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
  fs.symlinkSync(outside, path.join(folder, 'link'));
  const r = await srv.request('GET', `/api/projects/${id}/file?path=link/secret.txt`);
  assert.equal(r.status, 403, 'status ' + r.status);
  assert.ok(!r.text.includes('top secret'), 'the file outside the project was returned');
}));

fixed('V-35', 'a malformed JSON body gets a JSON error with no stack trace', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/projects', { rawBody: '{bad' });
  assert.equal(r.status, 400);
  assert.match(r.headers.get('content-type') || '', /application\/json/);
  assert.ok(!/<html|\n\s+at /i.test(r.text), 'the answer contains HTML or a stack trace');
}));

fixed('C-18', 'settings.js does not add a SIGINT listener of its own', () => {
  assert.ok(!/process\.on\(sig|'SIGINT'/.test(src('server/settings.js')), 'server/settings.js still listens for SIGINT');
});

// ─── Server half of the editor's save-conflict check, and settings range errors ───────────

test('file: GET returns mtime, PUT with the same baseMtime saves, an old baseMtime answers 409', () => withServer(async (srv) => {
  const { id, folder } = await makeProject(srv);
  const url = `/api/projects/${id}/file`;
  const got = await srv.request('GET', `${url}?path=a.txt`);
  assert.equal(got.status, 200, got.text);
  assert.equal(typeof got.json.mtime, 'number');
  const ok = await srv.request('PUT', url, { body: { path: 'a.txt', content: 'one', baseMtime: got.json.mtime } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(typeof ok.json.mtime, 'number');
  assert.equal(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'one');
  // Someone else changes the file; the editor still holds the old mtime.
  const later = new Date(Date.now() + 5000);
  fs.writeFileSync(path.join(folder, 'a.txt'), 'theirs');
  fs.utimesSync(path.join(folder, 'a.txt'), later, later);
  const conflict = await srv.request('PUT', url, { body: { path: 'a.txt', content: 'mine', baseMtime: ok.json.mtime } });
  assert.equal(conflict.status, 409, conflict.text);
  assert.equal(conflict.json.code, 'CONFLICT');
  assert.equal(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8'), 'theirs', 'a conflicting save overwrote the file');
  // Without baseMtime the save goes through (older clients).
  const forced = await srv.request('PUT', url, { body: { path: 'a.txt', content: 'mine' } });
  assert.equal(forced.status, 200, forced.text);
}));

test('settings: an out-of-range value, a non-object body and a wrong type answer 400 with a reason', () => withServer(async (srv) => {
  const spec = (await srv.request('GET', '/api/settings')).json;
  const field = Object.values(spec.groups).flat().find((f) => f.type === 'int' && f.max !== undefined);
  assert.ok(field, 'no int setting with a max found');
  const high = await srv.request('PUT', '/api/settings', { body: { [field.key]: field.max + 1000 } });
  assert.equal(high.status, 400, high.text);
  assert.match(JSON.stringify(high.json.rejected), new RegExp(field.key));
  const arr = await srv.request('PUT', '/api/settings', { body: [] });
  assert.equal(arr.status, 400, arr.text);
  const inRange = await srv.request('PUT', '/api/settings', { body: { [field.key]: field.max } });
  assert.equal(inRange.status, 200, inRange.text);
}));

test('routes: wrong body types answer 4xx JSON, never a 500 or a dead server', () => withServer(async (srv) => {
  const { id } = await makeProject(srv);
  /** @type {Array<[string, string, { body?: unknown }]>} */
  const cases = [
    ['POST', '/api/projects', { body: { folderPath: 5 } }],
    ['POST', '/api/projects', { body: [] }],
    ['POST', `/api/projects/${id}/chats`, { body: { title: 5 } }],
    ['PATCH', `/api/projects/${id}/file`, { body: { path: 'a.txt', newPath: 5 } }],
    ['POST', `/api/projects/${id}/file`, { body: { path: 'b.txt', content: 5 } }],
    ['GET', `/api/projects/${id}/file?path=a.txt&path=b.txt`, {}],
    ['POST', '/api/ollama/evict', { body: { model: 5 } }],
    ['DELETE', '/api/session/..%2fx', {}],
  ];
  for (const [method, url, o] of cases) {
    const r = await srv.raw(method, url, o);
    assert.ok(r.status >= 400 && r.status < 500, `${method} ${url}: status ${r.status} ${r.text}`);
    assert.ok(!/\n\s+at /.test(r.text), `${method} ${url}: stack in answer`);
  }
  assert.ok(srv.alive());
}));

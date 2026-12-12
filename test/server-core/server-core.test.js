'use strict';

// Slice S2: crashes and deletes. One test per confirmed bug id (PLAN.md section 2).
// Each test is marked todo until its slice fixes the bug; it states the FIXED behaviour.
// Every server runs in a temp HOME and temp data dir (test/helpers/server.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bug } = require('../helpers/bug');
const { withServer } = require('../helpers/server');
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

bug('V-01', 'POST /api/execute with a non-string code answers 4xx and the server keeps running', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/execute', { body: { code: 1 } }).catch(() => null);
  assert.ok(r && r.status >= 400 && r.status < 500, 'expected a 4xx answer, got ' + (r ? r.status : 'a dropped connection'));
  assert.ok(srv.alive(), 'the server process died');
}));

bug('V-05', 'DELETE /api/projects/%2e%2e is refused and nothing is deleted', () => withServer(async (srv) => {
  const sentinel = path.join(srv.dataDir, '.swarm', 'sentinel.txt');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'keep');
  const r = await srv.raw('DELETE', '/api/projects/%2e%2e');
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  assert.ok(fs.existsSync(sentinel), 'the state folder was deleted through a ".." project id');
}));

bug('V-06', 'DELETE a chat with a ../ id is refused and the outside file stays', () => withServer(async (srv) => {
  const { id } = await makeProject(srv);
  const victim = path.join(srv.dataDir, '.swarm', 'victim2.json');
  fs.writeFileSync(victim, '{}');
  const r = await srv.raw('DELETE', `/api/projects/${id}/chats/..%2f..%2f..%2fvictim2`);
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  assert.ok(fs.existsSync(victim), 'a file outside the chats folder was deleted');
}));

bug('V-07', 'DELETE /api/session/..%2fvictim is refused and the outside file stays', () => withServer(async (srv) => {
  const victim = path.join(srv.dataDir, '.swarm', 'victim.json');
  fs.mkdirSync(path.dirname(victim), { recursive: true });
  fs.writeFileSync(victim, '{}');
  const r = await srv.raw('DELETE', '/api/session/..%2fvictim');
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  assert.ok(fs.existsSync(victim), 'a file outside the sessions folder was deleted');
}));

bug('V-08', 'PUT file without a string content is a 400 and the file keeps its text', () => withServer(async (srv) => {
  const { id, folder } = await makeProject(srv);
  const file = path.join(folder, 'a.txt');
  const missing = await srv.request('PUT', `/api/projects/${id}/file`, { body: { path: 'a.txt' } });
  assert.equal(missing.status, 400, 'no content: status ' + missing.status);
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello', 'no content emptied the file');
  const wrongType = await srv.request('PUT', `/api/projects/${id}/file`, { body: { path: 'a.txt', content: 123 } });
  assert.equal(wrongType.status, 400, 'content 123: status ' + wrongType.status);
}));

bug('V-09-projects', 'a corrupt projects.json is kept as .bad and not overwritten by the next save', () => withServer(async (srv) => {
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

bug('V-20-execute', 'POST /api/execute without a session is refused (same gate as terminals)', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/execute', { body: { language: 'node', code: '1+1' } });
  assert.ok(r.status === 401 || r.status === 403, 'status ' + r.status);
}));

bug('V-33', 'a link inside a project that points outside it cannot be read', () => withServer(async (srv) => {
  const { id, folder } = await makeProject(srv);
  const outside = path.join(srv.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
  fs.symlinkSync(outside, path.join(folder, 'link'));
  const r = await srv.request('GET', `/api/projects/${id}/file?path=link/secret.txt`);
  assert.equal(r.status, 403, 'status ' + r.status);
  assert.ok(!r.text.includes('top secret'), 'the file outside the project was returned');
}));

bug('V-35', 'a malformed JSON body gets a JSON error with no stack trace', () => withServer(async (srv) => {
  const r = await srv.request('POST', '/api/projects', { rawBody: '{bad' });
  assert.equal(r.status, 400);
  assert.match(r.headers.get('content-type') || '', /application\/json/);
  assert.ok(!/<html|\n\s+at /i.test(r.text), 'the answer contains HTML or a stack trace');
}));

bug('C-18', 'settings.js does not add a SIGINT listener of its own', () => {
  assert.ok(!/process\.on\(sig|'SIGINT'/.test(src('server/settings.js')), 'server/settings.js still listens for SIGINT');
});

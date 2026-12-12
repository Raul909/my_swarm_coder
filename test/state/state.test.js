'use strict';

// Slice S6: shutdown, ownership, headers, state lock. One test per confirmed bug id (todo until fixed).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bug, pending } = require('../helpers/bug');
const { withServer } = require('../helpers/server');

bug('V-10', 'SIGTERM flushes projects, sessions and vectors before exit', () => withServer(async (srv) => {
  const folder = path.join(srv.root, 'p');
  fs.mkdirSync(folder);
  const r = await srv.request('POST', '/api/projects', { body: { folderPath: folder } });
  assert.equal(r.status, 200, r.text);
  srv.child.kill('SIGTERM');
  await new Promise((resolve) => srv.child.once('exit', resolve));
  const index = JSON.parse(fs.readFileSync(path.join(srv.dataDir, '.swarm', 'projects', 'projects.json'), 'utf8'));
  assert.ok(Array.isArray(index) && index.length === 1, 'projects index lost the project');
  assert.match(srv.output(), /flushed/i, 'the shutdown log does not say the state was flushed');
}));

bug('V-26', 'user B cannot list the projects or sessions of user A', () => {
  pending('register two users, create a project as A, list as B, expect none (server.js:271-294,786)');
});
bug('V-29', 'pages carry a Content-Security-Policy, nosniff and frame-ancestors', () => withServer(async (srv) => {
  const r = await srv.request('GET', '/');
  assert.ok(r.headers.get('content-security-policy'), 'no Content-Security-Policy header');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
}));
bug('C-10', 'the reply-cache key does not change after every reply', () => {
  pending('send two identical chat requests to a fake provider, expect a cache hit (server.js:447-550)');
});
bug('V-19', 'two servers on one data dir are refused or serialised', () => {
  pending('start two servers on one SWARM_DATA_DIR, expect the second to refuse (check first, doctrine PLAN.md section 2)');
});
bug('V-09-memory', 'a corrupt memory.json is kept as .bad and not overwritten', () => withServer(async (srv) => {
  const file = path.join(srv.dataDir, '.swarm', 'memory.json');
  fs.writeFileSync(file, '{not json');
  srv.child.kill('SIGTERM');
  await new Promise((resolve) => srv.child.once('exit', resolve));
  assert.ok(fs.existsSync(file + '.bad'), 'no .bad copy of memory.json');
}));

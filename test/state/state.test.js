'use strict';

// Slice S6: shutdown, ownership, headers, state lock. One test per confirmed bug id.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { fixed } = require('../helpers/bug');
const { withServer, startServer } = require('../helpers/server');

const PASSWORD = 'correct horse battery staple';

/** Wait for a server process to end. @param {import('node:child_process').ChildProcess} child */
const exited = (child) => new Promise((resolve) => { if (child.exitCode !== null || child.signalCode) resolve(undefined); else child.once('exit', resolve); });

/** Register an account on loopback; returns the Authorization header. @param {import('../helpers/server').Server} srv @param {string} username */
async function signUp(srv, username) {
  const r = await srv.request('POST', '/api/auth/register', { body: { username, password: PASSWORD } });
  assert.equal(r.status, 200, r.text);
  return { Authorization: `Bearer ${r.json.token}` };
}

fixed('V-10', 'SIGTERM flushes projects, sessions and vectors before exit', () => withServer(async (srv) => {
  const folder = path.join(srv.root, 'p');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'a.js'), 'const a = 1;\n');
  const r = await srv.request('POST', '/api/projects', { body: { folderPath: folder } });
  assert.equal(r.status, 200, r.text);
  // A session that has just received a message: its file is written in the background.
  const s = await srv.request('POST', '/api/session', { body: {} });
  assert.equal(s.status, 200, s.text);
  const sid = s.json.session.id;
  srv.child.kill('SIGTERM');
  await exited(srv.child);
  const index = JSON.parse(fs.readFileSync(path.join(srv.dataDir, '.swarm', 'projects', 'projects.json'), 'utf8'));
  assert.ok(Array.isArray(index) && index.length === 1, 'projects index lost the project');
  const session = JSON.parse(fs.readFileSync(path.join(srv.dataDir, '.swarm', 'sessions', `${sid}.json`), 'utf8'));
  assert.equal(session.id, sid);
  assert.match(srv.output(), /flushed/i, 'the shutdown log does not say the state was flushed');
}));

test('V-10 a kill -9 right after writes leaves only whole JSON files', () => withServer(async (srv) => {
  const made = [];
  for (let i = 0; i < 5; i++) {
    // One folder each: the same folder twice is the same project.
    const folder = path.join(srv.root, `p${i}`);
    fs.mkdirSync(folder);
    for (let j = 0; j < 5; j++) fs.writeFileSync(path.join(folder, `f${j}.js`), `const v${j} = ${j};\n`.repeat(200));
    const r = await srv.request('POST', '/api/projects', { body: { folderPath: folder } });
    assert.equal(r.status, 200, r.text);
    made.push(r.json.project.id);
    await srv.request('POST', '/api/session', { body: {} });
  }
  // Kill with no chance to flush, while the indexing and session writes are still going.
  srv.child.kill('SIGKILL');
  await exited(srv.child);
  /** @param {string} dir @returns {string[]} */
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = walk(path.join(srv.dataDir, '.swarm')).filter((/** @type {string} */ f) => f.endsWith('.json'));
  assert.ok(files.length > 0, 'no state files were written');
  for (const f of files) assert.doesNotThrow(() => JSON.parse(fs.readFileSync(f, 'utf8')), `half-written file: ${f}`);
  const index = JSON.parse(fs.readFileSync(path.join(srv.dataDir, '.swarm', 'projects', 'projects.json'), 'utf8'));
  assert.equal(index.length, made.length, 'a project that was answered 200 is missing from the index');
}));

fixed('V-26', 'user B cannot list the projects or sessions of user A', () => withServer(async (srv) => {
  const folder = path.join(srv.root, 'p');
  fs.mkdirSync(folder);
  const a = await signUp(srv, 'alice');
  const b = await signUp(srv, 'bob');

  const made = await srv.request('POST', '/api/projects', { headers: a, body: { folderPath: folder } });
  assert.equal(made.status, 200, made.text);
  const pid = made.json.project.id;
  const sess = await srv.request('POST', '/api/session', { headers: a, body: {} });
  const sid = sess.json.session.id;

  const aList = await srv.request('GET', '/api/projects', { headers: a });
  assert.equal(aList.json.projects.length, 1, 'the owner must see their own project');
  const bList = await srv.request('GET', '/api/projects', { headers: b });
  assert.equal(bList.json.projects.length, 0, 'user B listed the project of user A');
  assert.equal((await srv.request('GET', `/api/projects/${pid}`, { headers: b })).status, 404);
  assert.equal((await srv.request('GET', `/api/projects/${pid}/chats`, { headers: b })).status, 404);
  assert.equal((await srv.request('GET', `/api/projects/${pid}/tree`, { headers: b })).status, 404);
  assert.equal((await srv.request('DELETE', `/api/projects/${pid}`, { headers: b })).status, 404);

  assert.equal((await srv.request('GET', `/api/session/${sid}`, { headers: a })).status, 200);
  assert.equal((await srv.request('GET', `/api/session/${sid}`, { headers: b })).status, 404, 'user B read the session of user A');
  assert.equal((await srv.request('DELETE', `/api/session/${sid}`, { headers: b })).status, 404);
  assert.equal((await srv.request('GET', `/api/session/${sid}`, { headers: a })).status, 200, 'user B deleted the session of user A');

  // The memory of A (tasks, plans) is not in what B sees.
  const mem = await srv.request('GET', '/api/memory', { headers: b });
  assert.deepEqual(mem.json.memory.taskHistory, []);
}));

test('V-26 a record with no owner stays visible when nobody is signed in, and is hidden from a non-admin account', () => withServer(async (srv) => {
  const folder = path.join(srv.root, 'p');
  fs.mkdirSync(folder);
  // Single-user use: no account, so the project has no owner and the local user sees it.
  const made = await srv.request('POST', '/api/projects', { body: { folderPath: folder } });
  assert.equal(made.status, 200, made.text);
  assert.equal((await srv.request('GET', '/api/projects')).json.projects.length, 1);
  // The first account is the admin and keeps seeing it; the second one does not.
  const admin = await signUp(srv, 'first');
  const other = await signUp(srv, 'second');
  assert.equal((await srv.request('GET', '/api/projects', { headers: admin })).json.projects.length, 1, 'the admin lost the unowned project');
  assert.equal((await srv.request('GET', '/api/projects', { headers: other })).json.projects.length, 0, 'a non-admin account saw an unowned project');
  assert.equal((await srv.request('GET', '/api/projects')).json.projects.length, 1, 'the local user lost the unowned project');
}));

test('V-26 a dispatched task is listed and shown to the account that sent it only', () => withServer(async (srv) => {
  const a = await signUp(srv, 'alice');
  const b = await signUp(srv, 'bob');
  const sent = await srv.request('POST', '/api/dispatch', { headers: b, body: { message: 'the question of bob' } });
  const { id } = sent.json.task;
  const mine = await srv.request('GET', '/api/dispatch/history', { headers: b });
  assert.deepEqual(mine.json.tasks.map((/** @type {{ prompt: string }} */ t) => t.prompt), ['the question of bob']);
  assert.equal((await srv.request('GET', `/api/dispatch/${id}`, { headers: b })).status, 200);

  assert.deepEqual((await srv.request('GET', '/api/dispatch/history', { headers: a })).json.tasks, [], 'another account sees the question');
  assert.equal((await srv.request('GET', `/api/dispatch/${id}`, { headers: a })).status, 404);
  assert.deepEqual((await srv.request('GET', '/api/dispatch/history')).json.tasks, [], 'someone who is not signed in sees the question');
}));

test('V-26 the agent, skills, terminal and Claude Code routes refuse a project or session of another account', () => withServer(async (srv) => {
  const folder = path.join(srv.root, 'p');
  fs.mkdirSync(folder);
  const a = await signUp(srv, 'alice');
  const b = await signUp(srv, 'bob');
  const pid = (await srv.request('POST', '/api/projects', { headers: a, body: { folderPath: folder } })).json.project.id;
  const agentSess = await srv.request('POST', '/api/agents/sessions', { headers: a, body: { projectId: pid, agent: 'opencode' } });
  assert.equal(agentSess.status, 200, agentSess.text);
  const claudeSess = await srv.request('POST', '/api/claude/sessions', { headers: a, body: { projectId: pid } });
  assert.equal(claudeSess.status, 200, claudeSess.text);

  // The owner is served.
  assert.equal((await srv.request('GET', `/api/skills?projectId=${pid}`, { headers: a })).status, 200);
  assert.equal((await srv.request('GET', `/api/claude/history?projectId=${pid}`, { headers: a })).status, 200);
  // Another account gets "not found" on every route that takes the project id or the session id.
  const asB = [
    ['GET', `/api/skills?projectId=${pid}`, undefined],
    ['POST', '/api/agents/sessions', { projectId: pid, agent: 'opencode' }],
    ['POST', `/api/agents/sessions/${agentSess.json.session.id}/stop`, {}],
    ['POST', '/api/terminals', { projectId: pid }],
    ['GET', `/api/claude/history?projectId=${pid}`, undefined],
    ['POST', '/api/claude/sessions', { projectId: pid }],
    ['POST', `/api/claude/sessions/${claudeSess.json.session.id}/stop`, {}],
  ];
  for (const [method, url, body] of asB) {
    const r = await srv.request(/** @type {string} */ (method), /** @type {string} */ (url), { headers: b, ...(body ? { body } : {}) });
    assert.equal(r.status, 404, `${method} ${url} as another account answered ${r.status}: ${r.text}`);
  }
}));

fixed('V-29', 'pages carry a Content-Security-Policy, nosniff and frame-ancestors', () => withServer(async (srv) => {
  for (const url of ['/', '/api/ping', '/mobile/']) {
    const r = await srv.request('GET', url);
    const csp = r.headers.get('content-security-policy');
    assert.ok(csp, `no Content-Security-Policy header on ${url}`);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/, 'scripts must come from this origin only');
    assert.doesNotMatch(csp, /unsafe-eval/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }
  // The page itself must not need inline script: the policy would stop it.
  const page = (await srv.request('GET', '/')).text;
  assert.doesNotMatch(page, /<script(?![^>]*\bsrc=)[^>]*>/i, 'index.html has an inline script block');
}));

// The policy allows no remote stylesheet, font or script, so a page that links one loses it
// (the phone page lost its icons and its send button this way).
test('pages and their styles link no remote stylesheet, font or script', () => withServer(async (srv) => {
  for (const url of ['/', '/mobile/']) {
    const page = (await srv.request('GET', url)).text;
    const remote = page.match(/<(?:link|script)\b[^>]*\b(?:href|src)\s*=\s*["']?(?:https?:)?\/\/[^"'\s>]+/gi);
    assert.equal(remote, null, `${url} links a remote resource: ${remote}`);
  }
  const css = (await srv.request('GET', '/mobile/mobile.css')).text;
  assert.doesNotMatch(css, /@import|url\(\s*["']?(?:https?:)?\/\//i, 'mobile.css loads a remote resource');
  // The phone page's service worker caches its shell; one remote entry fails the whole install.
  const sw = (await srv.request('GET', '/mobile/sw.js')).text;
  assert.doesNotMatch(sw, /['"](?:https?:)?\/\//i, 'sw.js caches a remote resource');
}));

// A fake provider answers; after the first reply the memory holds a recent task, and the repeat of
// the same request must still be answered from the cache.
fixed('C-10', 'the reply-cache key does not change after every reply', async () => {
  let calls = 0;
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' there' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const port = /** @type {import('node:net').AddressInfo} */ (fake.address()).port;
    await withServer(async (srv) => {
      const ask = (/** @type {string} */ message) => srv.request('POST', '/api/chat/stream', { body: { message, mode: 'plan', model: 'auto' } });   // plan mode: no code search, which would wait for the embedding model
      const first = await ask('say hello');
      assert.match(first.text, /"done"/, first.text);
      const other = await ask('a different question');
      assert.match(other.text, /"done"/, other.text);
      const before = calls;
      const again = await ask('say hello');
      assert.match(again.text, /"cached":true/, 'the repeat was not answered from the cache');
      assert.equal(calls, before, 'the provider was called again for an identical request');
    }, {
      env: { FAKE_PORT: String(port), NODE_OPTIONS: `--require=${path.join(__dirname, 'preload-fake.js')}`, SEMANTIC_CACHE: '0' },
    });
  } finally {
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(() => resolve(undefined)));
  }
});

fixed('V-19', 'two servers on one data dir are refused or serialised', () => withServer(async (first) => {
  // Reproduction: a second server on the same SWARM_DATA_DIR. Without a lock both start, and
  // each writes its own copy of the project index, so the later write erases the earlier one.
  await assert.rejects(
    () => startServer({ env: { SWARM_DATA_DIR: first.dataDir }, timeoutMs: 15000 }),
    /already using/,
    'the second server started on the same data folder',
  );
  assert.ok(first.alive(), 'the first server must keep running');
  assert.equal((await first.request('GET', '/api/ping')).status, 200);
  const lock = JSON.parse(fs.readFileSync(path.join(first.dataDir, '.swarm', 'server.lock'), 'utf8'));
  assert.equal(typeof lock.pid, 'number');
  assert.ok(lock.startedAt);
}));

test('V-19 a lock left by a process that is gone is taken over, and is removed on a clean stop', async () => {
  const dir = { dataDir: '' };
  await withServer(async (srv) => {
    const lockFile = path.join(srv.dataDir, '.swarm', 'server.lock');
    srv.child.kill('SIGKILL');            // no chance to remove the lock
    await exited(srv.child);
    assert.ok(fs.existsSync(lockFile), 'the lock should be left behind by a killed server');
    dir.dataDir = srv.dataDir;
    const again = await startServer({ env: { SWARM_DATA_DIR: srv.dataDir } });
    try {
      assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, again.child.pid, 'the stale lock was not taken over');
      again.child.kill('SIGTERM');
      await exited(again.child);
      assert.ok(!fs.existsSync(lockFile), 'a clean stop must remove the lock');
    } finally { await again.stop(); }
  });
});

fixed('V-09-memory', 'a corrupt memory.json is kept as .bad and not overwritten', () => withServer(async (srv) => {
  const file = path.join(srv.dataDir, '.swarm', 'memory.json');
  fs.writeFileSync(file, '{not json');
  srv.child.kill('SIGTERM');
  await exited(srv.child);
  assert.ok(fs.existsSync(file + '.bad'), 'no .bad copy of memory.json');
  assert.equal(fs.readFileSync(file + '.bad', 'utf8'), '{not json', 'the .bad copy is not the damaged file');
}));

test('V-09-memory a memory.json that is corrupt at start is kept and never replaced by the defaults', async () => {
  const seed = (/** @type {{ dataDir: string }} */ { dataDir }) => {
    fs.mkdirSync(path.join(dataDir, '.swarm'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.swarm', 'memory.json'), '{"learnedRules": ["keep me"');
  };
  await withServer(async (srv) => {
    const file = path.join(srv.dataDir, '.swarm', 'memory.json');
    srv.child.kill('SIGTERM');
    await exited(srv.child);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"learnedRules": ["keep me"', 'the damaged file was overwritten');
    assert.ok(fs.existsSync(file + '.bad'));
  }, { seed });
});

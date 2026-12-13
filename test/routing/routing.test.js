'use strict';

// Slice S7: routing and providers. One test per confirmed bug id (todo until fixed).
// These tests use a fake local provider (a node:http server), never a real key.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// State goes to a throwaway folder, never the checkout or the real home folder.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 's7-routing-'));
process.env.SWARM_DATA_DIR = DATA;

const assert = require('node:assert/strict');
const { bug, fixed } = require('../helpers/bug');
const { startFake, register, ok, fail, frame, content, reasoning, DONE, after } = require('./fake-provider');

const registry = require('../../server/providers/provider-registry');
const endpoints = require('../../server/providers/endpoints');
const breaker = require('../../server/routing/circuit-breaker');
const lockout = require('../../server/routing/model-lockout');
const engine = require('../../server/routing/engine');
const router = require('../../server/provider-router');
const { streamChat } = require('../../server/llm/stream');
const gateway = require('../../server/llm/gateway');
const { callLLM } = require('../../server/moa/llm-call');

// Bugs whose fix has landed run as normal tests; the rest stay todo until their turn.
const DONE_IDS = new Set(["C-01", "C-03", "C-04", "C-02", "C-06", "C-07", "C-08", "C-05", "C-15", "C-11", "V-09-vector", "V-09-vector-atomic", "V-27-registry"]);
const t = (id, title, fn) => (DONE_IDS.has(id) ? fixed : bug)(id, title, fn);

const MESSAGES = [{ role: 'user', content: 'hello' }];
const KEY = 'test-key-1';

/** Fresh state around one test: a fake provider per handler, registered with one key each. */
async function withFakes(handlers, fn) {
  const names = Object.keys(handlers);
  const servers = {};
  const undo = [];
  for (const name of names) {
    servers[name] = await startFake(handlers[name]);
    undo.push(register(name, servers[name].port));
    registry.accounts[name] = [];
    registry.addKey(name, KEY, { persist: false });
  }
  breaker.reset(); lockout.reset(); engine.reset();
  const realSelect = router.selectProvider;
  // Route to the fakes in order, skipping the ones failover already excluded.
  router.selectProvider = (mode, msg, model, opts = {}) => {
    const name = names.find((n) => !(opts.exclude || []).includes(n));
    return name ? { providerName: name, keyObj: registry.nextKey(name), model: 'm1', task: { label: 'test' }, decision: null } : null;
  };
  try {
    await fn(servers);
  } finally {
    router.selectProvider = realSelect;
    for (const name of names) { await servers[name].close(); delete registry.accounts[name]; }
    undo.forEach((u) => u());
    breaker.reset(); lockout.reset(); engine.reset();
  }
}

t('C-01', 'a provider that drops the socket mid-stream ends the call with an error', async () => {
  await withFakes({
    fake: (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(content('hel')); setTimeout(() => res.socket.destroy(), 30); },
  }, async () => {
    const outcome = await Promise.race([
      callLLM({ provider: 'fake', model: 'm1', messages: MESSAGES, onChunk() {}, timeoutMs: 1500, retries: 0 })
        .then(() => 'resolved', (e) => `rejected: ${e.message}`),
      after(6000, 'hung'),
    ]);
    assert.match(outcome, /^rejected/, `callLLM must end with an error, got: ${outcome}`);
  });
});

t('C-02', 'ten 400 answers do not mark a key dead', () => {
  const undo = register('fake', 1);
  registry.accounts.fake = [];
  const { account } = registry.addKey('fake', KEY, { persist: false });
  for (let i = 0; i < 10; i++) registry.report('fake', account.id, false, 400);
  for (let i = 0; i < 10; i++) registry.report('fake', account.id, false, 404);
  for (let i = 0; i < 10; i++) registry.report('fake', account.id, false, 410);
  const usable = registry.usableCount('fake');
  delete registry.accounts.fake; undo();
  assert.equal(usable, 1, 'a key that only saw model or request errors is still usable');
});

t('C-03', 'a stream cut before [DONE] or finish_reason fails over instead of returning a full answer', async () => {
  const cut = (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(content('hel')); };
  const cutEarly = (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(frame({ choices: [{ delta: { role: 'assistant' } }] })); };
  await withFakes({ fakeA: cut, fakeB: (req, res) => ok(res) }, async () => {
    await assert.rejects(
      streamChat({ provider: 'fakeA', account: registry.nextKey('fakeA'), model: 'm1', messages: MESSAGES, ttftBudgetMs: 3000 }),
      (e) => e.statusCode === 502 && /before \[DONE\]|incomplete/i.test(e.message),
    );
    // Text already went to the client, so the gateway cannot restart: it hands back what
    // arrived, flagged partial, and never as a complete answer.
    const res = await gateway.complete({ messages: MESSAGES, message: 'hello' });
    assert.equal(res.partial, true);
  });
  await withFakes({ fakeA: cutEarly, fakeB: (req, res) => ok(res) }, async () => {
    const res = await gateway.complete({ messages: MESSAGES, message: 'hello' });
    assert.equal(res.text, 'ok text');
    assert.equal(res.provider, 'fakeB');
    assert.equal(res.failovers, 1);
  });
  // A clean end by finish_reason alone, or by [DONE] alone, still counts as complete.
  const finishOnly = (req, res) => { res.writeHead(200); res.end(content('all', 'stop')); };
  const doneOnly = (req, res) => { res.writeHead(200); res.write(content('all')); res.end(DONE); };
  await withFakes({ f1: finishOnly, f2: doneOnly }, async () => {
    for (const p of ['f1', 'f2']) {
      const r = await streamChat({ provider: p, account: registry.nextKey(p), model: 'm1', messages: MESSAGES, ttftBudgetMs: 3000 });
      assert.equal(r.text, 'all');
    }
  });
});

t('C-04', 'reasoning-only output does not count as streamed content', async () => {
  const thinkThenDie = (req, res) => { res.writeHead(200); res.write(reasoning('thinking')); setTimeout(() => res.socket.destroy(), 30); };
  await withFakes({ fakeA: thinkThenDie, fakeB: (req, res) => ok(res) }, async () => {
    const res = await gateway.complete({ messages: MESSAGES, message: 'hello' });
    assert.equal(res.partial, undefined, 'must not hand back an empty partial answer');
    assert.equal(res.text, 'ok text');
    assert.equal(res.provider, 'fakeB');
  });
});

t('C-05', 'the circuit breaker is consulted before an attempt', async () => {
  await withFakes({ fakeA: (req, res) => ok(res), fakeB: (req, res) => ok(res) }, async () => {
    router.selectProvider = Object.getPrototypeOf(router).selectProvider.bind(router);
    const control = router.routeByModel('fakeA::m1', { label: 'test' }, {});
    assert.equal(control && control.providerName, 'fakeA', 'control: a closed breaker routes to the fake provider');
    breaker.reset();
    // Trip the breaker, let the recovery delay pass, and take the single half-open trial slot.
    for (let i = 0; i < 4; i++) breaker.recordFailure('fakeA', 500);
    breaker._circuit('fakeA').retryAt = Date.now() - 1;
    assert.equal(breaker.canAttempt('fakeA'), true, 'first caller gets the trial');
    const route = router.routeByModel('fakeA::m1', { label: 'test' }, {});
    assert.equal(route, null, 'a second request must not be routed to a half-open provider whose trial is in flight');
    const auto = router.selectProvider('simple', 'hello', 'auto', {});
    assert.ok(!auto || auto.providerName !== 'fakeA', 'automatic routing must keep away from it too');
  });
});

t('C-06', 'tokens are not spent before the per-key refusal', () => {
  const limiter = new (require('../../server/rate-limiter').constructor)();
  limiter.perKeyTokens.set('groq:test-key-1', { tokens: 0, lastRefill: Date.now() });
  const before = { global: limiter.buckets.global.tokens, groq: limiter.buckets.groq.tokens };
  for (let i = 0; i < 5; i++) assert.equal(limiter.canProceed('groq', 'test-key-1'), false);
  assert.equal(limiter.buckets.global.tokens, before.global, 'global bucket untouched by refusals');
  assert.equal(limiter.buckets.groq.tokens, before.groq, 'provider bucket untouched by refusals');
  assert.equal((limiter.dailyUsage.groq || { count: 0 }).count, 0, 'a refusal is not a request against the daily cap');
});

t('C-07', 'a 401 is not retried and a 429 cooldown is not cleared seconds later', async () => {
  // A 401 on a one-key provider: one request, not one per model and attempt.
  const f401 = await startFake((req, res) => fail(res, 401));
  const undo = register('fake', f401.port);
  registry.accounts.fake = [];
  registry.addKey('fake', KEY, { persist: false });
  try {
    await assert.rejects(callLLM({ provider: 'fake', model: 'm1', fallbackModels: ['m2'], messages: MESSAGES, timeoutMs: 2000, retries: 2 }));
    assert.equal(f401.requests.length, 1, `a 401 must not be retried (saw ${f401.requests.length} requests)`);
  } finally { await f401.close(); undo(); }

  // A 429 cooldown survives "every key is cooling": the key is not handed out seconds later.
  registry.accounts.rl = [];
  const { account } = registry.addKey('groq', KEY, { persist: false });
  registry.accounts.groq = [account];
  registry.report('groq', account.id, false, 429);
  const early = registry.nextKey('groq');
  const left = account.cooldownUntil - Date.now();
  delete registry.accounts.groq; delete registry.accounts.rl;
  assert.equal(early, null, 'a key rate-limited seconds ago is not released');
  assert.ok(left > 60000, `cooldown is kept (left ${left} ms)`);
});

t('C-08', 'a 408 consumes a per-model budget and does not lock the whole provider', () => {
  breaker.reset(); lockout.reset();
  const undo = register('fake', 1);
  registry.accounts.fake = [];
  const { account } = registry.addKey('fake', KEY, { persist: false });
  for (let i = 0; i < 6; i++) {
    engine.recordResult('fake', 'm1', { ok: false, statusCode: 408, scope: 'provider', error: 'no first token' });
    registry.report('fake', account.id, false, 408);
  }
  const state = { breaker: breaker.state('fake'), m1: lockout.isLocked('fake', 'm1'), m2: lockout.isLocked('fake', 'm2'), usable: registry.usableCount('fake') };
  delete registry.accounts.fake; undo();
  breaker.reset(); lockout.reset();
  assert.equal(state.breaker, 'closed', 'timeouts on one model do not open the provider circuit');
  assert.equal(state.m2, false, 'other models stay allowed');
  assert.equal(state.usable, 1, 'the key is not cooled for a model timeout');
  assert.equal(state.m1, true, 'the slow model itself runs out of budget');
});

t('C-09', 'there is one LLM transport, not two', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../server/moa/llm-call.js'), 'utf8');
  assert.doesNotMatch(src, /require\(['"]https?['"]\)/, 'moa/llm-call.js must not open its own HTTP connections');
  assert.match(src, /llm\/gateway|llm\/stream/, 'moa/llm-call.js must go through the shared transport');
});

t('C-11', 'the mock embedder returns no vector hits', async () => {
  const embedder = require('../../server/vector/embedder');
  const VectorStore = require('../../server/vector/store');
  const saved = { mode: embedder.mode, ready: embedder._ready };
  embedder.mode = 'mock'; embedder._ready = true;
  try {
    const store = new VectorStore(path.join(DATA, 'mock-vectors.json'), { dim: embedder.dim });
    await store.add('the quick brown fox', { n: 1 }, { save: false });
    await store.add('jumps over the lazy dog', { n: 2 }, { save: false });
    const hits = await store.search('something unrelated', 5);
    assert.deepEqual(hits, [], 'noise from hash embeddings is not a search result');
  } finally { embedder.mode = saved.mode; embedder._ready = saved.ready; }
});

t('C-15', 'a fake OpenRouter key is not reported healthy', async () => {
  const keyHealth = require('../../server/providers/key-health');
  // Like OpenRouter: the model listing is public, only the key endpoint checks the key.
  const fake = await startFake((req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
    if (req.url === '/v1/key') { fail(res, req.headers.authorization === 'Bearer test-good-key' ? 200 : 401); return; }
    fail(res, 404);
  });
  const undo = register('fakeor', fake.port, { keyPath: '/v1/key' });
  registry.accounts.fakeor = [];
  const { account: bad } = registry.addKey('fakeor', 'test-bad-key-1', { persist: false });
  try {
    const r = await keyHealth.probe('fakeor', bad);
    assert.equal(r.ok, false, 'a key the provider rejects is not ok');
    assert.equal(r.code, 401);
    const rows = await keyHealth.checkAll(undefined);
    const row = rows.find((x) => x.provider === 'fakeor');
    assert.equal(row.status, 'error');
    assert.match(row.message, /rejected|invalid/i);
    // Providers that were not probed say why, instead of silently reading "healthy".
    const skipped = keyHealth.skippedProviders(undefined);
    assert.ok(skipped.length > 0);
    for (const x of skipped) assert.ok(x.reason && x.reason.length > 3, `${x.provider} says why it was skipped`);
    assert.ok(skipped.some((x) => x.provider === 'groq' && /no key/.test(x.reason)));
    assert.ok(!skipped.some((x) => x.provider === 'fakeor'), 'a provider with a key is probed, not skipped');
  } finally { await fake.close(); delete registry.accounts.fakeor; undo(); }
  // A provider with no key-checking endpoint is "unchecked", not "healthy".
  const undo2 = register('fakeblind', 1, { modelsPath: undefined, keyPath: undefined });
  registry.accounts.fakeblind = [];
  registry.addKey('fakeblind', KEY, { persist: false });
  try {
    const rows = await keyHealth.checkAll(undefined);
    assert.equal(rows.find((x) => x.provider === 'fakeblind').status, 'unchecked');
  } finally { delete registry.accounts.fakeblind; undo2(); }
});

t('V-09-vector', 'a corrupt vector store file is kept as .bad and not overwritten', async () => {
  const embedder = require('../../server/vector/embedder');
  const VectorStore = require('../../server/vector/store');
  const saved = { mode: embedder.mode, ready: embedder._ready };
  embedder.mode = 'mock'; embedder._ready = true;
  const file = path.join(DATA, 'vectors.json');
  fs.writeFileSync(file, '{bad');
  try {
    const store = new VectorStore(file, { dim: embedder.dim });
    await store.add('a document', {}, { save: true });
    await after(200, null);
    assert.ok(fs.existsSync(`${file}.bad`), 'a .bad copy is kept');
    assert.equal(fs.readFileSync(file, 'utf8'), '{bad', 'the damaged file is not overwritten');
  } finally { embedder.mode = saved.mode; embedder._ready = saved.ready; }
});

t('V-09-vector-atomic', 'a healthy vector store is written through a temp file and rename', async () => {
  const embedder = require('../../server/vector/embedder');
  const VectorStore = require('../../server/vector/store');
  const saved = { mode: embedder.mode, ready: embedder._ready };
  embedder.mode = 'mock'; embedder._ready = true;
  const file = path.join(DATA, 'good-vectors.json');
  try {
    const store = new VectorStore(file, { dim: embedder.dim });
    await store.add('one', {}, { save: true });
    await after(200, null);
    JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(fs.readdirSync(DATA).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { embedder.mode = saved.mode; embedder._ready = saved.ready; }
});

t('V-27-registry', 'machine key files stay mode 600 after they are rewritten', () => {
  const file = path.join(DATA, '.env');
  fs.rmSync(file, { force: true });
  registry.accounts.groq = [];
  assert.ok(registry.addKey('groq', 'test-key-aaaa-1', {}).account);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'created as 600');
  fs.chmodSync(file, 0o644);
  assert.ok(registry.addKey('groq', 'test-key-bbbb-2', {}).account);
  const mode = fs.statSync(file).mode & 0o777;
  delete registry.accounts.groq;
  assert.equal(mode, 0o600, 'rewritten file is back to 600');
});

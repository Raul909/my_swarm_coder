// @ts-nocheck
// (untyped fake-server callbacks; the server modules this file loads are not typed yet)
'use strict';

// When nobody can answer, the message says why: no internet, a rate limit, or a refused key.
// Only a fake local provider is used, never a real key.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-unavailable-'));
process.env.SWARM_DATA_DIR = DATA;
process.env.HOME = DATA;   // no Claude Code login, key file or Ollama of the person running this
process.env.USERPROFILE = DATA;

const load = (p) => require(require('node:path').join(__dirname, '..', '..', p));
const assert = require('node:assert/strict');
const { test, beforeEach, afterEach, after } = require('node:test');
const { startFake, register, fail } = require('./fake-provider');

const registry = load('server/providers/provider-registry');
const breaker = load('server/routing/circuit-breaker');
const lockout = load('server/routing/model-lockout');
const engine = load('server/routing/engine');
const router = load('server/provider-router');
const gateway = load('server/llm/gateway');
const { callLLM } = load('server/moa/llm-call');
const { isOffline } = load('server/providers/availability');

const messages = [{ role: 'user', content: 'hello' }];
const ask = () => gateway.complete({ message: 'hello', messages });
const realSelect = router.selectProvider;
let undo = () => {};

/** One provider named `fake`, with one key. */
function use(port, extra) {
  undo = register('fake', port, extra);
  registry.accounts.fake = [];
  return registry.addKey('fake', 'test-key-1', { persist: false }).account;
}

beforeEach(() => {
  for (const p of Object.keys(registry.accounts)) registry.accounts[p] = [];
  breaker.reset(); lockout.reset(); engine.reset();
  router.selectProvider = (mode, msg, model, opts = {}) => {
    const keyObj = (opts.exclude || []).includes('fake') ? null : registry.nextKey('fake');
    return keyObj ? { providerName: 'fake', keyObj, model: 'm1', task: { label: 'test' }, decision: null } : null;
  };
});
afterEach(() => { router.selectProvider = realSelect; undo(); delete registry.accounts.fake; breaker.reset(); lockout.reset(); engine.reset(); });
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('no internet: chat and multi-agent say so, and neither the key nor the provider is blamed', async () => {
  const account = use(443, { local: false, host: 'no-such-host.invalid' });
  for (let i = 0; i < 6; i++) await assert.rejects(ask(), { code: 'OFFLINE', message: /No internet connection/ });
  await assert.rejects(callLLM({ provider: 'fake', model: 'm1', messages, timeoutMs: 4000, retries: 2 }), { code: 'OFFLINE' });
  assert.ok(registry.nextKey('fake'), 'the key can be used as soon as the connection is back');
  assert.equal(account.errors || 0, 0);
  assert.equal(breaker.state('fake'), 'closed');
});

test('a rate limit says how long to wait, a refused key says to test it', async () => {
  let status = 429;
  const fake = await startFake((req, res) => fail(res, status));
  try {
    use(fake.port, { local: false });
    await assert.rejects(ask(), { code: 'COOLING', message: /Try again in \d+ (seconds|minutes)/ });
    undo();
    breaker.reset(); lockout.reset(); engine.reset();
    status = 401;
    use(fake.port, { local: false });
    await assert.rejects(ask(), { code: 'KEYS_STOPPED', message: /Test it under Settings/ });
  } finally { await fake.close(); }
});

test('no key at all asks for one', async () => {
  await assert.rejects(ask(), { code: 'NO_PROVIDER' });
  await assert.rejects(callLLM({ messages }), { code: 'NO_PROVIDER' });
});

test('a trial request the user stops does not keep the provider closed', () => {
  const now = Date.now;
  try {
    for (let i = 0; i < 20; i++) breaker.recordFailure('fake', 503, 0);
    assert.equal(breaker.canAttempt('fake'), false, 'closed after repeated failures');
    Date.now = () => now() + 60 * 60 * 1000;
    assert.equal(breaker.canAttempt('fake'), true, 'one trial later');
    breaker.release('fake');
    assert.equal(breaker.canAttempt('fake'), true, 'and another one when that trial had no result');
  } finally { Date.now = now; }
});

test('a busy local server is not "no internet"', () => {
  assert.equal(isOffline({ code: 'ECONNREFUSED' }), false);
  assert.equal(isOffline({ code: 'ECONNRESET' }), false);
  assert.equal(isOffline({ code: 'ENOTFOUND' }), true);
});

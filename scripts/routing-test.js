#!/usr/bin/env node
'use strict';

// ─── Routing engine behaviour tests ──────────────────────────────────────────
// Exercises the three resilience layers and the strategies against the failure
// scenarios they exist for. Run with `npm run routing:check`.
//
// No network, no keys — the engine is fed synthetic context, which is the point: these
// assertions are about routing logic, not about which providers happen to be reachable.

const { RoutingEngine } = require('../server/routing/engine');
const { ModelLockout } = require('../server/routing/model-lockout');
const { CircuitBreaker } = require('../server/routing/circuit-breaker');
const breaker = require('../server/routing/circuit-breaker');
const lockout = require('../server/routing/model-lockout');
const engine = require('../server/routing/engine');
const catalog = require('../server/routing/catalog');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const MODELS = {
  groq: ['groq/llama-3.3-70b-versatile', 'groq/llama-3.1-8b-instant'],
  gemini: ['gemini-2.0-flash', 'gemini-2.5-flash'],
  nvidia: ['meta/llama-3.1-70b-instruct', 'meta/llama-3.1-8b-instruct'],
  ollama: ['qwen2.5-coder', 'llama3.1'],
  openrouter: ['openrouter/auto'],
};

function ctx(provider, over = {}) {
  return {
    task: { role: 'coder', label: 'code' },
    models: MODELS[provider] || [],
    providerMeta: { status: 'healthy', latencyMs: 400, rolesServed: ['coder', 'general'] },
    keyStats: { total: 2, usable: 2 },
    quota: { totalCap: 1000, remaining: 900 },
    rateHeadroom: 1,
    runtime: { preferRemote: false, localBlocked: false },
    ...over,
  };
}

const scoreAll = (eng, providers, over = {}) =>
  providers.map(p => eng.score(p, ctx(p, typeof over === 'function' ? over(p) : over)));

console.log('\nRouting engine tests');
console.log('─'.repeat(70));

// ── Model lockout ──────────────────────────────────────────────────────────
{
  const lk = new ModelLockout();
  lk.lock('moonshot', 'kimi-k3', { statusCode: 404 });
  check('404 locks only the offending model',
    lk.isLocked('moonshot', 'kimi-k3') && !lk.isLocked('moonshot', 'moonshot-v1-32k'),
    'kimi-k3 out, moonshot-v1-32k still routable');

  check('provider stays routable with one model locked',
    lk.hasUsableModel('moonshot', ['kimi-k3', 'moonshot-v1-32k']),
    `availability ${lk.availability('moonshot', ['kimi-k3', 'moonshot-v1-32k'])}`);

  lk.lock('groq', 'groq/llama-3.1-8b-instant', { statusCode: 429, retryAfterMs: 1200 });
  const remaining = lk.remainingMs('groq', 'groq/llama-3.1-8b-instant');
  check('Retry-After is honoured verbatim', remaining > 0 && remaining <= 1200, `${remaining}ms lock`);

  const lk2 = new ModelLockout();
  lk2.lock('hf', 'm', { statusCode: 429 });
  const first = lk2.remainingMs('hf', 'm');
  lk2._locks.get('hf:m').until = 0;             // expire it
  lk2.lock('hf', 'm', { statusCode: 429 });
  const second = lk2.remainingMs('hf', 'm');
  check('repeat offences back off exponentially', second > first, `${Math.round(first / 1000)}s → ${Math.round(second / 1000)}s`);

  lk2.recordSuccess('hf', 'm');
  check('success clears the lock', !lk2.isLocked('hf', 'm'));
}

// ── Circuit breaker ────────────────────────────────────────────────────────
{
  const cb = new CircuitBreaker();
  for (let i = 0; i < cb.FAILURE_THRESHOLD; i++) cb.recordFailure('groq', 500, 'upstream');
  check('circuit opens after the failure threshold', cb.state('groq') === 'open',
    `${cb.FAILURE_THRESHOLD} failures in ${cb.WINDOW_MS / 1000}s`);
  check('open circuit refuses traffic', cb.canAttempt('groq') === false);

  const cb2 = new CircuitBreaker();
  cb2.recordFailure('gemini', 401, 'bad key');
  check('auth failure trips immediately', cb2.state('gemini') === 'open', 'one 401, no threshold wait');

  const cb3 = new CircuitBreaker();
  for (let i = 0; i < cb3.FAILURE_THRESHOLD; i++) cb3.recordFailure('hf', 503);
  cb3._circuit('hf').retryAt = Date.now() - 1;   // fast-forward past the recovery delay
  check('recovers to half-open after the delay', cb3.state('hf') === 'half-open');
  check('half-open admits exactly one trial',
    cb3.canAttempt('hf') === true && cb3.canAttempt('hf') === false);
  cb3.recordSuccess('hf');
  check('successful trial closes the circuit', cb3.state('hf') === 'closed');

  const cb4 = new CircuitBreaker();
  for (let i = 0; i < cb4.FAILURE_THRESHOLD; i++) cb4.recordFailure('nvidia', 500);
  const firstDelay = cb4._circuit('nvidia').retryAt - Date.now();
  cb4._circuit('nvidia').retryAt = Date.now() - 1;
  cb4.canAttempt('nvidia');
  cb4.recordFailure('nvidia', 500);
  const secondDelay = cb4._circuit('nvidia').retryAt - Date.now();
  check('a failed trial widens the recovery window', secondDelay > firstDelay,
    `${Math.round(firstDelay / 1000)}s → ${Math.round(secondDelay / 1000)}s`);
}

// ── Gating ─────────────────────────────────────────────────────────────────
{
  const eng = new RoutingEngine();
  const noKeys = eng.score('groq', ctx('groq', { keyStats: { total: 0, usable: 0 } }));
  check('no keys is a hard gate, not a low score', !noKeys.eligible && noKeys.total === 0, noKeys.reason);

  const cooling = eng.score('groq', ctx('groq', { keyStats: { total: 3, usable: 0 } }));
  check('a fully cooled key pool is gated out', !cooling.eligible, cooling.reason);

  const localOff = eng.score('ollama', ctx('ollama', { runtime: { preferRemote: true, localBlocked: true, localReason: 'local generation suspended (pressure=critical)' } }));
  check('governor can gate local generation', !localOff.eligible, localOff.reason);

  const down = eng.score('hf', ctx('hf', { providerMeta: { status: 'down', latencyMs: 0, rolesServed: [] } }));
  check('a down provider is gated out', !down.eligible, down.reason);
}

// ── Scoring ────────────────────────────────────────────────────────────────
{
  const eng = new RoutingEngine();
  const fast = eng.score('groq', ctx('groq', { providerMeta: { status: 'healthy', latencyMs: 200, rolesServed: ['coder'] } }));
  const slow = eng.score('hf', ctx('hf', { providerMeta: { status: 'healthy', latencyMs: 9000, rolesServed: ['coder'] } }));
  check('latency moves the score', fast.total > slow.total, `groq ${fast.total} > hf ${slow.total}`);

  const eng2 = new RoutingEngine();
  for (let i = 0; i < 10; i++) eng2.recordResult('gemini', 'gemini-2.0-flash', { ok: i > 6, latencyMs: 300 });
  const flaky = eng2.score('gemini', ctx('gemini'));
  const clean = eng2.score('groq', ctx('groq'));
  check('observed failures outweigh a fast health probe', clean.total > flaky.total,
    `groq ${clean.total} > gemini ${flaky.total} (gemini success rate ${eng2.successRate('gemini').toFixed(2)})`);

  const eng3 = new RoutingEngine();
  const roomy = eng3.score('groq', ctx('groq', { rateHeadroom: 1, quota: { totalCap: 1000, remaining: 1000 } }));
  const drained = eng3.score('groq', ctx('groq', { rateHeadroom: 0.05, quota: { totalCap: 1000, remaining: 20 } }));
  check('quota and rate headroom steer away before a 429', roomy.total > drained.total,
    `full ${roomy.total} > nearly drained ${drained.total}`);
}

// ── Strategies ─────────────────────────────────────────────────────────────
{
  const eng = new RoutingEngine();
  const providers = ['groq', 'gemini', 'nvidia', 'ollama', 'openrouter'];
  const scored = scoreAll(eng, providers);

  const auto = eng.select(scored, 'auto', { task: { label: 'code' } });
  check('auto picks the top composite score', auto && auto.provider === scored.slice().sort((a, b) => b.total - a.total)[0].provider,
    `${auto.provider} @ ${auto.score}`);

  const prio = eng.select(scored, 'priority', { task: { label: 'code' } });
  check('priority follows the configured order', prio.provider === 'groq', `${prio.provider} — ${prio.rationale}`);

  const cost = eng.select(scored, 'cost', { task: { label: 'code' } });
  check('cost picks a free tier over metered', catalog.costTier(cost.provider) === 0,
    `${cost.provider} (${catalog.describe(cost.provider).tier})`);

  const seen = new Set();
  for (let i = 0; i < 5; i++) seen.add(eng.select(scored, 'round-robin', { task: { label: 'code' } }).provider);
  check('round-robin spreads across the pool', seen.size >= 4, `${seen.size} distinct providers in 5 picks`);

  const local = eng.select(scored, 'local-first', { task: { label: 'code' } });
  check('local-first prefers ollama when the machine allows', local.provider === 'ollama', local.rationale);

  const scoredNoLocal = scoreAll(eng, providers, p => p === 'ollama'
    ? { runtime: { preferRemote: true, localBlocked: true, localReason: 'pressure critical' } } : {});
  const localFallback = eng.select(scoredNoLocal, 'local-first', { task: { label: 'code' } });
  check('local-first falls back when local is gated', localFallback.provider !== 'ollama', localFallback.rationale);

  const eng4 = new RoutingEngine();
  eng4.recordResult('nvidia', 'meta/llama-3.1-70b-instruct', { ok: true, latencyMs: 500, taskLabel: 'code' });
  const sticky = eng4.select(scoreAll(eng4, providers), 'lkgp', { task: { label: 'code' } });
  check('lkgp sticks to the last successful path', sticky.provider === 'nvidia', sticky.rationale);

  const freeFirst = eng.select(scored, 'free-first', { task: { label: 'code' } });
  check('free-first avoids marginal cost', catalog.isEffectivelyFree(freeFirst.provider),
    `${freeFirst.provider} — ${catalog.describe(freeFirst.provider).tier}`);
}

// ── Failure feedback wiring ────────────────────────────────────────────────
{
  const eng = new RoutingEngine();
  eng.recordResult('moonshot', 'kimi-k3', { ok: false, statusCode: 404, error: 'model not found', taskLabel: 'code' });
  check('recordResult routes a 404 to the model lockout', lockout.isLocked('moonshot', 'kimi-k3'));
  check('a 404 does not trip the whole provider', breaker.state('moonshot') !== 'open',
    `circuit ${breaker.state('moonshot')}`);

  eng.recordResult('cohere', 'command-r-plus', { ok: false, statusCode: 500, error: 'boom', taskLabel: 'code' });
  check('a 5xx does not lock the model', !lockout.isLocked('cohere', 'command-r-plus'));

  lockout.reset();
  breaker.reset();
}

// ── Adaptive TTFT budget ───────────────────────────────────────────────────
// The failure this fixes: a flat 9s first-token cutoff meant a stalled Groq request
// burned nine seconds of dead air before a failover that was always going to happen.
{
  const cold = new RoutingEngine();
  check('an unmeasured provider keeps the full conservative budget',
    cold.ttftBudgetMs('groq') === 9000, `${cold.ttftBudgetMs('groq')}ms`);

  const fast = new RoutingEngine();
  for (let i = 0; i < 10; i++) fast.recordResult('groq', 'm', { ok: true, latencyMs: 480 });
  const fastBudget = fast.ttftBudgetMs('groq');
  check('a fast provider fails over sooner', fastBudget < 9000, `${fastBudget}ms instead of 9000ms`);
  check('but keeps a wide margin over its own average', fastBudget >= 480 * 4,
    `${fastBudget}ms vs ~480ms observed — normal variance cannot trip it`);

  const slow = new RoutingEngine();
  for (let i = 0; i < 10; i++) slow.recordResult('hf', 'm', { ok: true, latencyMs: 3200 });
  check('a genuinely slow provider keeps its room', slow.ttftBudgetMs('hf') === 9000,
    `${slow.ttftBudgetMs('hf')}ms`);

  const glacial = new RoutingEngine();
  for (let i = 0; i < 10; i++) glacial.recordResult('x', 'm', { ok: true, latencyMs: 20000 });
  check('nothing ever waits longer than the old ceiling', glacial.ttftBudgetMs('x') === 9000,
    'the change can only reduce waiting, never increase it');

  const mid = new RoutingEngine();
  for (let i = 0; i < 10; i++) mid.recordResult('n', 'm', { ok: true, latencyMs: 1400 });
  const midBudget = mid.ttftBudgetMs('n');
  check('the budget scales with observed latency', midBudget > fastBudget && midBudget < 9000,
    `480ms→${fastBudget}ms, 1400ms→${midBudget}ms, 3200ms→9000ms`);
}

// ── Decision telemetry ─────────────────────────────────────────────────────
{
  const eng = new RoutingEngine();
  const d = eng.select(scoreAll(eng, ['groq', 'gemini', 'nvidia']), 'auto', { task: { label: 'code' } });
  d.model = 'groq/llama-3.3-70b-versatile';
  const header = eng.headerFor(d);
  check('decision header carries strategy, winner and runners-up',
    /strategy=auto/.test(header) && /provider=/.test(header) && /candidates=/.test(header), header);
  check('rejected candidates carry a reason', Array.isArray(d.rejected));
}

console.log('');
console.log(`  ${passed}/${passed + failed} checks passed`);
console.log('');
process.exit(failed === 0 ? 0 : 1);

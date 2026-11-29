#!/usr/bin/env node
'use strict';

// ─── Multi-agent orchestrator tests ──────────────────────────────────────────
// The scheduling and failure handling of the pipeline, with every agent, the planner,
// the critic, the aggregator and the knowledge base replaced by stubs. No network, no
// keys, no model downloads. Run with `npm run moa:check`.

// Throwaway data folder: these checks read and change settings, and must neither touch
// nor depend on the real ones (a user's Battery saver once made them fail, and a run
// once left the user's preset changed).
process.env.SWARM_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-test-'));
const knowledge = require('../server/moa/knowledge-retrieval');
const planner = require('../server/moa/planner-agent');
const critic = require('../server/moa/critic-agent');
const aggregator = require('../server/moa/aggregator-agent');
const coding = require('../server/moa/coding-agent');
const research = require('../server/moa/research-agent');
const math = require('../server/moa/math-agent');
const orchestrator = require('../server/moa/orchestrator');
const { isFailure, sanitizeTasks } = orchestrator;

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Stubs ──────────────────────────────────────────────────────────────────
knowledge.init = async () => {};
knowledge.seedDefault = async () => {};
knowledge.search = async () => [];
knowledge.addDocument = async () => {};
critic.review = async () => [];
aggregator.aggregate = async (outputs) => outputs.map((o) => o.result).join('\n---\n');

let behaviour = {};       // task id → async (task, context, signal) => string
const seen = {};          // task id → context it received
const timeline = [];      // [id, 'start'|'end', t]
function stubAgent(agent) {
  agent.execute = async (task, query, context, onEvent, signal) => {
    seen[task.id] = context;
    timeline.push([task.id, 'start', Date.now()]);
    try {
      return await (behaviour[task.id] || (async () => `ok ${task.id}`))(task, context, signal);
    } finally {
      timeline.push([task.id, 'end', Date.now()]);
    }
  };
}
[coding, research, math].forEach(stubAgent);

const sched = (tasks, extra = {}) => orchestrator._schedule(sanitizeTasks(tasks), {
  query: 'q', emit: () => {}, effModelPref: {}, signal: new AbortController().signal,
  baseContext: 'BASE', isStopped: () => false, ...extra,
});
const reset = () => { behaviour = {}; for (const k of Object.keys(seen)) delete seen[k]; timeline.length = 0; };

async function main() {
  console.log('\nMulti-agent orchestrator tests');
  console.log('─'.repeat(70));

  // ── Failure detection ────────────────────────────────────────────────────
  check('an agent\'s own failure message is a failure', isFailure('Coding failed for task "x": HTTP 500'));
  check('an answer that mentions failures is not', !isFailure('Ran the suite. Tests failed: 2, fixed both below.'));
  check('empty output is a failure', isFailure(''));

  // ── Plan sanitising ──────────────────────────────────────────────────────
  {
    const t = sanitizeTasks([{ id: 'a', agent: 'coding', description: 'x' }, { id: 'a', agent: 'wizard', description: 'y' }, null, { id: 'c' }]);
    check('junk tasks are dropped, ids made unique, unknown agents become research',
      t.length === 2 && t[0].id !== t[1].id && t[1].agent === 'research', JSON.stringify(t.map((x) => [x.id, x.agent])));
  }

  // ── Dependencies carry outputs ───────────────────────────────────────────
  {
    reset();
    behaviour.a = async () => 'SCHEMA: users(id, email)';
    const out = await sched([
      { id: 'a', agent: 'coding', description: 'design schema' },
      { id: 'b', agent: 'coding', description: 'write queries', dependencies: ['a'] },
    ]);
    check('a dependent task sees its dependency\'s output', /SCHEMA: users/.test(seen.b || ''), 'coding → coding, not only research');
    check('a dependent starts only after its dependency ends',
      timeline.findIndex((e) => e[0] === 'b' && e[1] === 'start') > timeline.findIndex((e) => e[0] === 'a' && e[1] === 'end'));
    check('outputs come back in plan order', out.map((o) => o.taskId).join() === 'a,b');
  }

  // ── One failure does not sink the run ────────────────────────────────────
  {
    reset();
    behaviour.a = async () => { throw new Error('HTTP 503'); };
    behaviour.c = async () => 'Coding failed for task "c": all providers down';
    const out = await sched([
      { id: 'a', agent: 'coding', description: 'x' },
      { id: 'b', agent: 'research', description: 'y' },
      { id: 'c', agent: 'coding', description: 'z' },
    ]);
    const by = Object.fromEntries(out.map((o) => [o.taskId, o]));
    check('a thrown error is contained to its task', by.a && !by.a.ok && /503/.test(by.a.error) && by.b.ok);
    check('a returned failure message is recorded as a failure', by.c && !by.c.ok);
  }

  // ── Independent tasks overlap ────────────────────────────────────────────
  {
    reset();
    for (const id of ['p', 'q', 'r']) behaviour[id] = async () => { await sleep(120); return id; };
    const t0 = Date.now();
    await sched([
      { id: 'p', agent: 'research', description: '1' },
      { id: 'q', agent: 'research', description: '2' },
      { id: 'r', agent: 'research', description: '3' },
    ]);
    const ms = Date.now() - t0;
    const budget = require('../server/runtime/mac-runtime').concurrency().remote;
    check('independent tasks run in parallel within the budget', budget <= 1 || ms < 300, `${ms}ms for 3 × 120ms tasks (budget ${budget})`);
  }

  // ── Cycles do not deadlock ───────────────────────────────────────────────
  {
    reset();
    const out = await Promise.race([
      sched([
        { id: 'x', agent: 'coding', description: '1', dependencies: ['y'] },
        { id: 'y', agent: 'coding', description: '2', dependencies: ['x'] },
        { id: 'z', agent: 'coding', description: '3', dependencies: ['missing'] },
      ]),
      sleep(2000).then(() => null),
    ]);
    check('a dependency cycle and a missing dependency still finish', out && out.length === 3 && out.every((o) => o.ok));
  }

  // ── Stopping ─────────────────────────────────────────────────────────────
  {
    reset();
    let stop = false;
    behaviour.s1 = async () => { stop = true; return 'first'; };
    const out = await sched([
      { id: 's1', agent: 'coding', description: '1' },
      { id: 's2', agent: 'coding', description: '2', dependencies: ['s1'] },
    ], { isStopped: () => stop });
    const s2 = out.find((o) => o.taskId === 's2');
    check('after a stop, waiting tasks are not started', s2 && !s2.ok && /not started/.test(s2.error) && !seen.s2);
  }

  // ── Whole runs ───────────────────────────────────────────────────────────
  {
    reset();
    planner.plan = async () => ({ tasks: [
      { id: 't1', agent: 'coding', description: 'a' },
      { id: 't2', agent: 'research', description: 'b' },
    ], thinking: '' });
    behaviour.t1 = async () => { throw new Error('boom'); };
    behaviour.t2 = async () => { throw new Error('bang'); };
    const res = await orchestrator.execute('q', [], () => {}, {}, {});
    check('when every agent fails, the answer says so instead of aggregating errors',
      /Every agent in this run failed/.test(res.finalResult) && /boom/.test(res.finalResult), res.finalResult.split('\n')[0]);

    reset();
    behaviour.t1 = async () => 'part one';
    behaviour.t2 = async () => { throw new Error('bang'); };
    const partial = await orchestrator.execute('q', [], () => {}, {}, {});
    check('a partly failed run keeps the good output and notes the failure',
      /part one/.test(partial.finalResult) && /1 of 2 sub-tasks failed/.test(partial.finalResult));

    reset();
    planner.plan = async () => { throw new Error('planner down'); };
    const fb = await orchestrator.execute('q', [], () => {}, {}, {});
    check('a failed planner falls back to a single task', fb.taskCount === 1 && /ok task-1/.test(fb.finalResult));

    reset();
    planner.plan = async () => ({ tasks: [{ id: 'long', agent: 'coding', description: 'a' }], thinking: '' });
    behaviour.long = (task, ctx, signal) => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve('too late'), 5000);
      signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('Aborted')); }, { once: true });
    });
    const ac = new AbortController();
    const t0 = Date.now();
    const run = orchestrator.execute('q', [], () => {}, {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const cancelled = await run;
    const ms = Date.now() - t0;
    const rec = orchestrator.activePipelines.get(cancelled.pipelineId);
    check('a client abort stops the run quickly', ms < 1500 && rec && rec.status === 'cancelled', `${ms}ms, status ${rec && rec.status}`);
  }

  // ── Bounded history ──────────────────────────────────────────────────────
  {
    for (let i = 0; i < 80; i++) orchestrator._setStatus(`p${i}`, { status: 'done' });
    check('the pipeline record stays bounded', orchestrator.activePipelines.size <= 50, `${orchestrator.activePipelines.size} records`);
  }

  console.log('─'.repeat(70));
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

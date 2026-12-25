#!/usr/bin/env node
'use strict';

// ─── Multi-agent orchestrator tests ──────────────────────────────────────────
// The scheduling and failure handling of the pipeline, with every agent, the planner,
// the critic, the aggregator and the knowledge base replaced by stubs. No network, no
// keys, no model downloads. Run with `npm run moa:check`.

const knowledge = require('../server/moa/knowledge-retrieval');
const planner = require('../server/moa/planner-agent');
const critic = require('../server/moa/critic-agent');
const aggregator = require('../server/moa/aggregator-agent');
const coding = require('../server/moa/coding-agent');
const research = require('../server/moa/research-agent');
const math = require('../server/moa/math-agent');
const writing = require('../server/moa/writing-agent');
const orchestrator = require('../server/moa/orchestrator');
const { sanitizeTasks } = orchestrator;

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Stubs ──────────────────────────────────────────────────────────────────
knowledge.init = async () => {};
knowledge.search = async () => [];
knowledge.addDocument = async () => {};
critic.review = async () => [];
aggregator.aggregate = async (outputs) => outputs.map((o) => o.result).join('\n---\n');

let behaviour = {};       // task id → async (task, context, signal, onEvent) => text, or the whole { text, … }
const seen = {};          // task id → context it received last
const timeline = [];      // [id, 'start'|'end', t]
function stubAgent(agent) {
  agent.execute = async (task, query, context, onEvent, signal) => {
    seen[task.id] = context;
    timeline.push([task.id, 'start', Date.now()]);
    try {
      const out = await (behaviour[task.id] || (async () => `ok ${task.id}`))(task, context, signal, onEvent);
      return typeof out === 'string' ? { text: out, provider: 'stub', model: `${task.agent}-model`, truncated: false } : out;
    } finally {
      timeline.push([task.id, 'end', Date.now()]);
    }
  };
}
[coding, research, math, writing].forEach(stubAgent);

const sched = (tasks, extra = {}) => orchestrator._schedule(sanitizeTasks(tasks), {
  query: 'q', emit: () => {}, effModelPref: {}, signal: new AbortController().signal,
  shared: { history: [], retrieved: 'BASE' }, isStopped: () => false, ...extra,
});
const reset = () => { behaviour = {}; for (const k of Object.keys(seen)) delete seen[k]; timeline.length = 0; };

async function main() {
  console.log('\nMulti-agent orchestrator tests');
  console.log('─'.repeat(70));

  // ── Plan sanitising ──────────────────────────────────────────────────────
  {
    const t = sanitizeTasks([{ id: 'a', agent: 'coding', description: 'x' }, { id: 'a', agent: 'wizard', description: 'Write a function that sorts a list' },
      { id: 'b', agent: 'constructor', description: 'Write a letter to the landlord' }, null, { id: 'c' }]);
    check('junk tasks are dropped, ids made unique, an unknown agent is replaced by one that suits the task',
      t.length === 3 && new Set(t.map((x) => x.id)).size === 3 && t[1].agent === 'coding' && t[2].agent === 'writing', JSON.stringify(t.map((x) => [x.id, x.agent])));
  }

  // ── Dependencies carry outputs ───────────────────────────────────────────
  {
    reset();
    const long = `SCHEMA: users(id, email)\n${'x'.repeat(9000)}\nEND OF SCHEMA`;
    behaviour.a = async () => long;
    const out = await sched([
      { id: 'a', agent: 'coding', description: 'design schema' },
      { id: 'b', agent: 'coding', description: 'write queries', dependencies: ['a'] },
    ]);
    const up = (seen.b || {}).upstream || [];
    check('a dependent task gets its dependency\'s whole output', up.length === 1 && up[0].result === long && up[0].description === 'design schema', 'coding → coding, not only research');
    check('every task gets what the run shares', seen.a.retrieved === 'BASE' && seen.b.retrieved === 'BASE' && !seen.a.upstream.length);
    check('a dependent starts only after its dependency ends',
      timeline.findIndex((e) => e[0] === 'b' && e[1] === 'start') > timeline.findIndex((e) => e[0] === 'a' && e[1] === 'end'));
    check('outputs come back in plan order', out.map((o) => o.taskId).join() === 'a,b');
  }

  // ── One failure does not sink the run ────────────────────────────────────
  {
    reset();
    behaviour.a = async () => { throw new Error('HTTP 503'); };
    behaviour.c = async () => '  \n';
    behaviour.b = async () => 'Ran the suite. Tests failed: 2, fixed both below.';
    const events = [];
    const out = await sched([
      { id: 'a', agent: 'coding', description: 'x' },
      { id: 'b', agent: 'research', description: 'y' },
      { id: 'c', agent: 'coding', description: 'z' },
      { id: 'd', agent: 'coding', description: 'build on x', dependencies: ['a'] },
    ], { emit: (e) => events.push(e) });
    const by = Object.fromEntries(out.map((o) => [o.taskId, o]));
    check('a thrown error is contained to its task', by.a && !by.a.ok && /503/.test(by.a.error) && by.b.ok);
    check('empty output is a failure', by.c && !by.c.ok);
    check('an answer that mentions failures is not one', by.b.ok);
    check('a task that builds on a failed one still runs, and is told', by.d.ok && /failed/.test(seen.d.upstream[0].result), seen.d.upstream[0].result);
    check('every task reports how it ended', ['a', 'c'].every((id) => events.some((e) => e.type === 'agent_failed' && e.taskId === id && e.error))
      && ['b', 'd'].every((id) => events.some((e) => e.type === 'agent_done' && e.taskId === id && e.ms >= 0 && e.model)));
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
    check('a partly failed run keeps the good output and says what is missing, and why',
      /part one/.test(partial.finalResult) && /1 of 2 sub-tasks failed.*b \(bang\)/.test(partial.finalResult), partial.finalResult.split('\n').pop());
    check('the record of a run says what became of each task', partial.run.tasks.map((t) => `${t.id} ${t.status}`).join() === 't1 done,t2 failed'
      && partial.run.tasks[0].model === 'coding-model' && /bang/.test(partial.run.tasks[1].error) && partial.run.ms >= 0);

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

  // ── One task: its agent writes the answer ────────────────────────────────
  {
    reset();
    planner.plan = async () => ({ tasks: [{ id: 'one', agent: 'writing', description: 'a' }], thinking: '' });
    behaviour.one = async (task, ctx, signal, onEvent) => {
      onEvent({ type: 'agent_chunk', taskId: 'one', content: 'half an ans' });
      onEvent({ type: 'agent_restart', taskId: 'one' });
      onEvent({ type: 'agent_chunk', taskId: 'one', content: 'the answer' });
      return 'the answer';
    };
    let shown = '', reviewed = false;
    critic.review = async () => { reviewed = true; return []; };
    const res = await orchestrator.execute('q', [], (e) => {
      if (e.type === 'aggregator_chunk') shown += e.content;
      if (e.type === 'aggregator_restart') shown = '';
    }, {}, {});
    check('a single task streams as the answer, once, and a retry starts it again', shown === 'the answer' && res.finalResult === 'the answer' && !reviewed, JSON.stringify(shown));
    check('its text is not kept twice', res.run.tasks[0].output === undefined);

    behaviour.one = async () => ({ text: 'cut in the mid', provider: 'stub', model: 'm', truncated: true });
    const cut = await orchestrator.execute('q', [], () => {}, {}, {});
    check('an answer that hit the length limit says so', /length limit/.test(cut.finalResult));
  }

  // ── Review and revision ──────────────────────────────────────────────────
  {
    planner.plan = async () => ({ tasks: [{ id: 'good', agent: 'coding', description: 'a' }, { id: 'bad', agent: 'coding', description: 'b' }], thinking: '' });
    const reject = (issue) => async (outputs) => outputs.map((o) => ({
      taskId: o.taskId, agent: o.agent, result: o.result,
      review: o.taskId === 'bad' ? { verdict: 'rejected', summary: 'wrong', issues: [issue] } : { verdict: 'approved', summary: 'fine' },
    }));
    let reviewsAtTheEnd = [], outputsAtTheEnd = [];
    aggregator.aggregate = async (outputs, reviews) => { outputsAtTheEnd = outputs.map((o) => o.result); reviewsAtTheEnd = reviews.map((r) => r.review.verdict); return outputsAtTheEnd.join('\n---\n'); };

    reset();
    critic.review = reject('off by one');
    behaviour.bad = async (task, ctx) => (ctx.revise ? `fixed after: ${ctx.revise.issues}` : 'broken');
    const res = await orchestrator.execute('q', [], () => {}, {}, {});
    check('rejected work goes back to its author with what was wrong', seen.bad.revise && seen.bad.revise.previous === 'broken' && /off by one/.test(seen.bad.revise.issues) && !seen.good.revise);
    check('the answer is written from the corrected version, not told it is broken', /fixed after/.test(outputsAtTheEnd[1]) && reviewsAtTheEnd.join() === 'approved,revised', reviewsAtTheEnd.join());
    check('the record shows the correction', res.run.tasks[1].revised === true && res.run.tasks[1].verdict === 'revised');

    reset();
    behaviour.bad = async (task, ctx) => { if (ctx.revise) throw new Error('no quota left'); return 'broken'; };
    const kept = await orchestrator.execute('q', [], () => {}, {}, {});
    check('when the correction fails the original stands, still marked', outputsAtTheEnd[1] === 'broken' && reviewsAtTheEnd[1] === 'rejected' && kept.failedTasks === 0);

    critic.review = async () => [];
    aggregator.aggregate = async (outputs) => outputs.map((o) => o.result).join('\n---\n');
  }

  // ── A plan that runs wild ────────────────────────────────────────────────
  {
    reset();
    planner.plan = async () => ({ tasks: Array.from({ length: 11 }, (_, i) => ({ id: `n${i}`, agent: 'coding', description: `step ${i}` })), thinking: '' });
    const res = await orchestrator.execute('q', [], () => {}, {}, {});
    check('at most 8 steps run, and the answer names the ones left out', res.taskCount === 8 && !seen.n8 && /11 steps.*step 8; step 9; step 10/.test(res.finalResult), res.finalResult.split('\n').pop());
  }

  // ── The search model is still being downloaded ───────────────────────────
  {
    reset();
    planner.plan = async () => ({ tasks: [{ id: 'one', agent: 'writing', description: 'a' }], thinking: '' });
    knowledge.init = () => new Promise(() => {});
    const t0 = Date.now();
    const res = await orchestrator.execute('q', [], () => {}, {}, {});
    knowledge.init = async () => {};
    check('a run does not wait for the search model', /ok one/.test(res.finalResult) && Date.now() - t0 < 4500, `${Date.now() - t0}ms`);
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

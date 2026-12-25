const planner = require('./planner-agent');
const research = require('./research-agent');
const coding = require('./coding-agent');
const math = require('./math-agent');
const writing = require('./writing-agent');
const critic = require('./critic-agent');
const aggregator = require('./aggregator-agent');
const knowledge = require('./knowledge-retrieval');
const moeRouter = require('./moe-router');
const projectManager = require('../projects');
const logger = require('../logger');
const macRuntime = require('../runtime/mac-runtime');
const { fit } = require('./prompt');

const PIPELINE_TIMEOUT = parseInt(process.env.MOA_PIPELINE_TIMEOUT, 10) || 180000;
const MAX_PIPELINE_RECORDS = 50;
const MAX_TASKS = 8;                // a planner that runs wild must not start dozens of agents
const KEPT_OUTPUT = 12000;          // how much of one agent's output the record of a run keeps
const RETRIEVAL_WAIT_MS = 3000;     // the search model may still be downloading; the run does not wait for it
// How similar a piece of project code must be to the request. Measured with the embedding
// model: questions about the code score 0.54 to 0.76, unrelated ones 0.36 to 0.47.
const CODE_RELEVANT = 0.5;

const AGENTS = { research, coding, math, writing };

class MoAOrchestrator {
  constructor() {
    this.activePipelines = new Map();
  }

  _setStatus(id, state) {
    this.activePipelines.set(id, state);
    // Keep a bounded history: this map used to grow by one entry per run, forever.
    if (this.activePipelines.size > MAX_PIPELINE_RECORDS) {
      for (const [key, s] of this.activePipelines) {
        if (this.activePipelines.size <= MAX_PIPELINE_RECORDS) break;
        if (s.status !== 'running') this.activePipelines.delete(key);
      }
    }
  }

  /**
   * Run the multi-agent pipeline.
   *   options.signal  aborts the run (the client went away): in-flight calls are cancelled
   *                   and the pipeline unwinds to whatever it has.
   *   options.skills  instructions the person turned on for this conversation, as text.
   *
   * Resolves with the answer (`finalResult`) and `run`: the plan and what became of each task,
   * for showing the run again later.
   */
  async execute(query, history = [], onEvent, modelPref, options = {}) {
    const { projectId = null, memoryContext = '', skills = '', speed = 'quality', signal: outerSignal = null } = options || {};
    const emit = (e) => { if (onEvent) { try { onEvent(e); } catch (err) { /* a broken listener must not break the run */ } } };
    const fast = speed === 'fast';
    // Carry the speed flag on modelPref so every agent's selectExpert routes accordingly,
    // even though agents receive modelPref (not options). The same goes for the models that are
    // in use in this run, and for what the run has used so far.
    const tally = { calls: 0, promptTokens: 0, completionTokens: 0, exact: true };
    const effModelPref = { ...(modelPref && typeof modelPref === 'object' ? modelPref : {}), speed, avoid: new Set(), tally };
    const pipelineId = `pipeline_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const startTime = Date.now();
    this._setStatus(pipelineId, { status: 'running', startTime });

    // Cooperative cancellation: on the time budget or a client disconnect, abort in-flight
    // LLM calls so the pipeline unwinds fast to a best-effort answer instead of hanging.
    const controller = new AbortController();
    const signal = controller.signal;
    let timedOut = false;
    let cancelled = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      logger.warn('Pipeline timed out — aborting in-flight agents', { pipelineId });
      emit({ type: 'pipeline_error', error: 'Pipeline exceeded time budget', partial: true });
      controller.abort();
    }, PIPELINE_TIMEOUT);

    const onOuterAbort = () => {
      cancelled = true;
      logger.info('Pipeline cancelled by the client', { pipelineId });
      controller.abort();
    };
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }

    let finalStatus = 'failed';
    try {
      const out = await this._run({
        query, history, emit, effModelPref, fast, projectId, memoryContext, skills, signal, pipelineId,
        isStopped: () => timedOut || cancelled, wasTimedOut: () => timedOut,
      });
      out.run.ms = Date.now() - startTime;
      out.run.stopped = cancelled || undefined;
      finalStatus = cancelled ? 'cancelled' : timedOut ? 'timeout' : 'done';
      this._setStatus(pipelineId, {
        status: finalStatus, startTime, endTime: Date.now(), duration: Date.now() - startTime, tasks: out.taskCount,
      });
      return { pipelineId, usage: tally, ...out };
    } finally {
      clearTimeout(timeout);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
      if (finalStatus === 'failed') {
        this._setStatus(pipelineId, { status: 'failed', startTime, endTime: Date.now(), duration: Date.now() - startTime });
      }
    }
  }

  async _run({ query, history, emit, effModelPref, fast, projectId, memoryContext, skills, signal, pipelineId, isStopped, wasTimedOut }) {
    emit({ type: 'pipeline_start', pipelineId, query });

    // ── Planner ∥ Knowledge Retrieval (run concurrently to cut latency) ────────
    // The RAG search keys off the raw query (not the plan), so it can run in parallel
    // with planning.
    emit({ type: 'knowledge_start' });

    const retrieveContext = async () => {
      const code = projectId ? projectManager.searchProject(projectId, query, 6) : [];
      const notes = knowledge.init().then(() => knowledge.search(query, 4, { projectId }));
      const [codeHits, noteHits] = await Promise.all([
        Promise.resolve(code).catch((e) => { logger.warn('Project retrieval failed', { error: e.message }); return []; }),
        notes.catch((e) => { logger.warn('KB retrieval failed', { error: e.message }); return []; }),
      ]);
      return [
        ...codeHits.filter((h) => h.score >= CODE_RELEVANT).map((h) => ({ scope: 'code', label: h.metadata?.file || 'code', text: h.text, score: h.score })),
        ...noteHits.map((h) => ({ scope: 'kb', label: h.metadata?.category || h.metadata?.source || 'kb', text: h.text, score: h.score })),
      ];
    };
    let waited;
    const [planResult, retrievedSources] = await Promise.all([
      planner.plan(query, history, emit, signal, effModelPref, memoryContext).then((plan) => ({ plan }), (error) => ({ error })),
      Promise.race([
        retrieveContext().catch(() => []),
        new Promise((resolve) => { waited = setTimeout(() => resolve([]), RETRIEVAL_WAIT_MS); }),
      ]).finally(() => clearTimeout(waited)),
    ]);
    let { plan } = planResult;
    if (!plan) logger.error('Planner failed', { error: planResult.error?.message });

    const planned = sanitizeTasks(plan && plan.tasks);
    const tasks = planned.slice(0, MAX_TASKS);
    if (!tasks.length) {
      plan = planner.singleTask(query, plan ? 'The planner returned no tasks, so one agent took the whole request.' : 'The planner failed, so one agent took the whole request.');
      tasks.push(...sanitizeTasks(plan.tasks));
    }
    plan = { ...plan, tasks };
    emit({ type: 'plan_ready', tasks, thinking: plan.thinking });

    const retrieved = retrievedSources.map((s, i) => `(${i + 1}) [${s.scope}:${s.label}]\n${String(s.text).slice(0, 800)}`).join('\n\n');
    const sources = retrievedSources.map((s) => ({ scope: s.scope, label: s.label, score: s.score }));
    emit({ type: 'knowledge_done', count: sources.length, sources });

    // What every agent of this run is given.
    const shared = { history, memory: memoryContext, skills, retrieved, projectId };

    // ── Run the tasks ─────────────────────────────────────────────────────────
    // With a single task its agent writes the answer itself, so it goes out as it is written.
    const solo = tasks.length === 1;
    const agentOutputs = await this._schedule(tasks, {
      query, effModelPref, signal, shared, isStopped,
      emit: solo ? (e) => {
        emit(e);
        if (e.type === 'agent_chunk') emit({ type: 'aggregator_chunk', content: e.content, promoted: true });
        else if (e.type === 'agent_restart') emit({ type: 'aggregator_restart' });
      } : emit,
    });

    const succeeded = agentOutputs.filter((o) => o.ok);
    const report = (reviews, text) => ({
      thinking: plan.thinking || '', sources,
      tasks: agentOutputs.map((o) => {
        const { review } = reviews.find((r) => r.taskId === o.taskId) || {};
        return {
          id: o.taskId, agent: o.agent, description: o.description, dependencies: (tasks.find((t) => t.id === o.taskId) || {}).dependencies || [],
          status: o.ok ? 'done' : isStopped() ? 'stopped' : 'failed', error: o.ok ? undefined : o.error,
          provider: o.provider, model: o.model, ms: o.ms, truncated: o.truncated || undefined, revised: o.revised || undefined,
          verdict: review ? review.verdict : undefined, summary: review ? review.summary : undefined, issues: review ? review.issues : undefined,
          // Not twice: a single agent's output is the answer itself.
          output: o.ok && !text.startsWith(o.result) ? fit(o.result, KEPT_OUTPUT) : undefined,
        };
      }),
    });

    // Nothing worked: say so plainly instead of "aggregating" a pile of error messages.
    if (!succeeded.length) {
      // One cause for all of them (no internet, no key) is said once.
      const causes = [...new Set(agentOutputs.map((o) => String(o.error || '')))];
      const reasons = causes.length === 1 && causes[0] ? causes[0].slice(0, 400) : agentOutputs.map((o) => `- ${o.agent} (${o.taskId}): ${String(o.error || 'no output').slice(0, 200)}`).join('\n');
      const finalResult = isStopped()
        ? 'The run stopped before any agent finished.'
        : `Every agent in this run failed, so there is no answer to show.\n\n${reasons}`;
      emit({ type: 'pipeline_error', error: 'All agents failed', partial: true });
      emit({ type: 'pipeline_done', pipelineId, taskCount: tasks.length });
      return { plan, agentOutputs, reviews: [], finalResult, taskCount: tasks.length, failedTasks: agentOutputs.length, run: report([], '') };
    }

    // Kept for later runs in the same project. The answer does not wait for it.
    knowledge.addDocument(
      succeeded.map((o) => `[${o.agent}] ${o.result.substring(0, 500)}`).join('\n'),
      { source: 'agent_outputs', pipelineId }, { projectId },
    ).catch(() => {});

    // A single successful specialist task is the answer: its output already streamed
    // live and is promoted verbatim below, so the critic round-trip buys nothing.
    const skipCritic = isStopped() || solo || fast;
    let reviews = [];
    if (!skipCritic) {
      try {
        reviews = await critic.review(succeeded, query, tasks, emit, signal, effModelPref, history);
      } catch (e) {
        logger.warn('Critic failed — continuing without review', { error: e.message });
      }
    }

    // ── Rejected work goes back to its author, once ──────────────────────────
    const rejected = isStopped() ? [] : reviews.filter((r) => r.review?.verdict === 'rejected');
    if (rejected.length) {
      emit({ type: 'pipeline_revision', message: `Correcting ${rejected.length} part${rejected.length === 1 ? '' : 's'} the review rejected` });
      await Promise.all(rejected.map(async (r) => {
        const task = tasks.find((t) => t.id === r.taskId);
        const o = agentOutputs.find((x) => x.taskId === r.taskId);
        if (!task || !o) return;
        try {
          const issues = [r.review.summary, ...(r.review.issues || [])].filter(Boolean).map((x) => `- ${x}`).join('\n');
          const out = await AGENTS[task.agent].execute(task, query, { ...shared, upstream: this._upstream(task, agentOutputs), revise: { previous: o.result, issues } }, emit, signal, effModelPref);
          if (!out || !String(out.text || '').trim()) throw new Error('The agent returned nothing.');
          Object.assign(o, { result: out.text, provider: out.provider, model: out.model, truncated: out.truncated, revised: true });
          r.review = { ...r.review, verdict: 'revised' };
          emit({ type: 'agent_done', taskId: o.taskId, agent: o.agent, provider: o.provider, model: o.model, ms: o.ms, truncated: o.truncated, revised: true });
        } catch (e) {
          // The original output stands; a failed revision must not lose it.
          logger.warn('Revision failed', { taskId: r.taskId, error: e.message });
          emit({ type: 'agent_done', taskId: o.taskId, agent: o.agent, provider: o.provider, model: o.model, ms: o.ms, truncated: o.truncated, result: o.result });
        }
      }));
    }

    // For a single successful task the aggregator is pure overhead (and can lossily
    // rewrite code) — promote the agent output directly.
    let finalResult;
    if (succeeded.length === 1) {
      finalResult = succeeded[0].result;
      if (!solo) emit({ type: 'aggregator_chunk', content: finalResult, promoted: true });
      emit({ type: 'aggregator_done', promoted: true });
    } else {
      finalResult = await aggregator.aggregate(succeeded, reviews, query, plan, emit, signal, effModelPref, shared);
    }

    // ── What the person should know about this answer ────────────────────────
    const notes = [];
    const failed = agentOutputs.filter((o) => !o.ok);
    if (failed.length) notes.push(`${failed.length} of ${agentOutputs.length} sub-tasks ${isStopped() ? 'did not finish' : 'failed'}, so the answer is missing: ${failed.map((o) => `${o.description} (${String(o.error).slice(0, 160)})`).join('; ')}.`);
    if (planned.length > MAX_TASKS) notes.push(`The plan had ${planned.length} steps. These were left out: ${planned.slice(MAX_TASKS).map((t) => t.description).join('; ')}.`);
    for (const o of succeeded.filter((x) => x.truncated)) notes.push(`"${o.description}" stopped at the model's length limit and may be incomplete. Ask to continue it.`);
    if (notes.length) {
      const text = `\n\n${notes.map((n) => `> ${n}`).join('\n>\n')}`;
      finalResult += text;
      emit({ type: 'aggregator_chunk', content: text, promoted: true });
    }
    if (wasTimedOut()) emit({ type: 'pipeline_partial', message: 'Returned a best-effort partial result (time budget reached).' });
    emit({ type: 'pipeline_done', pipelineId, taskCount: tasks.length });

    return { plan, agentOutputs, reviews, finalResult, taskCount: tasks.length, failedTasks: failed.length, run: report(reviews, finalResult) };
  }

  /** The results a task builds on: those it depends on, and research, which helps every task. */
  _upstream(task, outputs) {
    const deps = (task.dependencies || []).filter((d) => d !== task.id);
    const done = outputs.filter((o) => o.taskId !== task.id);
    const results = done.filter((o) => deps.includes(o.taskId));
    const research = done.filter((o) => o.ok && o.agent === 'research' && !deps.includes(o.taskId)).slice(0, 2);
    return [...results, ...research].map((o) => ({
      taskId: o.taskId, agent: o.agent, description: o.description,
      result: o.ok ? o.result : 'This task failed, so there is no result. Do your task as well as you can without it.',
    }));
  }

  /**
   * Run tasks as a dependency graph with a bounded worker pool. A task starts as soon as
   * every task it depends on has finished (successfully or not), rather than waiting for
   * a whole batch; at most `budget` run at once, re-read from the Mac runtime governor on
   * every start so a machine under pressure throttles mid-run. Each dependent receives
   * the outputs of the tasks it depends on, in full. A dependency cycle is broken by starting the
   * highest-priority waiting task, so the run cannot deadlock.
   */
  async _schedule(tasks, { query, emit, effModelPref, signal, shared, isStopped }) {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const outputs = new Map();      // id → { taskId, agent, description, result, ok, error, provider, model, ms, truncated }
    const running = new Map();      // id → promise
    const waiting = [...tasks].sort((a, b) => (a.priority || 99) - (b.priority || 99));

    const depsOf = (t) => (t.dependencies || []).filter(d => byId.has(d) && d !== t.id);
    const ready = (t) => depsOf(t).every(d => outputs.has(d));

    const runOne = async (t) => {
      const rec = { taskId: t.id, agent: t.agent, description: t.description };
      const started = Date.now();
      try {
        const out = await AGENTS[t.agent].execute(t, query, { ...shared, upstream: this._upstream(t, [...outputs.values()]) }, emit, signal, effModelPref);
        if (!out || !String(out.text || '').trim()) throw new Error('The agent returned nothing.');
        Object.assign(rec, { ok: true, result: out.text, provider: out.provider, model: out.model, truncated: !!out.truncated, ms: Date.now() - started });
        emit({ type: 'agent_done', taskId: t.id, agent: t.agent, provider: rec.provider, model: rec.model, ms: rec.ms, truncated: rec.truncated });
      } catch (err) {
        Object.assign(rec, { ok: false, result: '', error: isStopped() ? 'stopped before it finished' : err.message, ms: Date.now() - started });
        if (!isStopped()) {
          logger.warn('Agent task failed', { taskId: t.id, agent: t.agent, error: err.message });
          moeRouter.recordFailure(t.agent);
        }
        emit({ type: 'agent_failed', taskId: t.id, agent: t.agent, error: rec.error, stopped: isStopped() });
      }
      outputs.set(t.id, rec);
    };

    while (waiting.length || running.size) {
      if (isStopped()) {
        // Record what never ran, so the caller can say so.
        for (const t of waiting.splice(0)) {
          outputs.set(t.id, { taskId: t.id, agent: t.agent, description: t.description, result: '', ok: false, error: 'not started: run stopped' });
          emit({ type: 'agent_failed', taskId: t.id, agent: t.agent, error: 'not started: run stopped', stopped: true });
        }
        if (running.size) await Promise.allSettled([...running.values()]);
        break;
      }

      const budget = Math.max(1, macRuntime.concurrency().remote || 1);
      let started = false;
      while (running.size < budget && waiting.length) {
        let idx = waiting.findIndex(ready);
        // Nothing is ready and nothing is running: a dependency cycle (or a dependency
        // the planner never defined). Break it with the first waiting task.
        if (idx < 0 && !running.size) idx = 0;
        if (idx < 0) break;
        const [t] = waiting.splice(idx, 1);
        const p = runOne(t).finally(() => running.delete(t.id));
        running.set(t.id, p);
        started = true;
      }
      if (running.size) await Promise.race(running.values());
      else if (!started && !waiting.length) break;
    }

    // Keep the plan's order in the output, not completion order.
    return tasks.map(t => outputs.get(t.id)).filter(Boolean);
  }

  getStats() {
    return {
      activePipelines: [...this.activePipelines.values()].filter(s => s.status === 'running').length,
      pipelines: Array.from(this.activePipelines.entries()).map(([id, state]) => ({
        id, status: state.status, startTime: state.startTime, tasks: state.tasks, duration: state.duration,
      })),
      moeStats: moeRouter.getStats(),
    };
  }
}

/** Keep only well-formed tasks with unique ids; the planner is an LLM and can emit junk. */
function sanitizeTasks(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object' || !t.description) continue;
    let id = String(t.id || `task-${out.length + 1}`);
    while (seen.has(id)) id = `${id}-b`;
    seen.add(id);
    out.push({
      ...t,
      id,
      agent: Object.hasOwn(AGENTS, t.agent) ? t.agent : planner.agentFor(t.description),   // it may name one that does not exist
      dependencies: Array.isArray(t.dependencies) ? t.dependencies.map(String) : [],
    });
  }
  return out;
}

module.exports = new MoAOrchestrator();
module.exports.MoAOrchestrator = MoAOrchestrator;
module.exports.sanitizeTasks = sanitizeTasks;

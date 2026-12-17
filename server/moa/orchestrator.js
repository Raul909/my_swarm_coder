const planner = require('./planner-agent');
const research = require('./research-agent');
const coding = require('./coding-agent');
const math = require('./math-agent');
const critic = require('./critic-agent');
const aggregator = require('./aggregator-agent');
const knowledge = require('./knowledge-retrieval');
const moeRouter = require('./moe-router');
const projectManager = require('../projects');
const logger = require('../logger');
const macRuntime = require('../runtime/mac-runtime');

const PIPELINE_TIMEOUT = parseInt(process.env.MOA_PIPELINE_TIMEOUT, 10) || 180000;
const MAX_PIPELINE_RECORDS = 50;
const UPSTREAM_CHARS = 3000;   // how much of each dependency's output a dependent task sees

// What an agent returns when it gave up. Agents catch their own errors and hand back a
// message in one of these exact shapes, so the check is anchored to the start of the
// text: an answer that merely mentions "Tests failed: 2" is not a failure.
const AGENT_FAILED = /^(Coding failed for task "|Math\/Reasoning failed for task "|Research for ".*" failed: )/s;
const isFailure = (text) => !text || AGENT_FAILED.test(String(text));

const AGENTS = { research, coding, math };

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
   */
  async execute(query, history = [], onEvent, modelPref, options = {}) {
    const { projectId = null, memoryContext = '', speed = 'quality', signal: outerSignal = null } = options || {};
    const emit = (e) => { if (onEvent) { try { onEvent(e); } catch (err) { /* a broken listener must not break the run */ } } };
    const fast = speed === 'fast';
    // Carry the speed flag on modelPref so every agent's selectExpert routes accordingly,
    // even though agents receive modelPref (not options).
    const effModelPref = (modelPref && typeof modelPref === 'object') ? { ...modelPref, speed } : { speed };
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
        query, history, emit, effModelPref, fast, projectId, memoryContext, signal, pipelineId,
        isStopped: () => timedOut || cancelled, wasTimedOut: () => timedOut,
      });
      finalStatus = cancelled ? 'cancelled' : timedOut ? 'timeout' : 'done';
      this._setStatus(pipelineId, {
        status: finalStatus, startTime, endTime: Date.now(), duration: Date.now() - startTime, tasks: out.taskCount,
      });
      return { pipelineId, ...out };
    } finally {
      clearTimeout(timeout);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
      if (finalStatus === 'failed') {
        this._setStatus(pipelineId, { status: 'failed', startTime, endTime: Date.now(), duration: Date.now() - startTime });
      }
    }
  }

  async _run({ query, history, emit, effModelPref, fast, projectId, memoryContext, signal, pipelineId, isStopped, wasTimedOut }) {
    emit({ type: 'pipeline_start', pipelineId, query });

    try {
      await knowledge.init();
      await knowledge.seedDefault();
    } catch (e) {
      logger.warn('Knowledge init failed', { error: e.message });
    }

    // ── Planner ∥ Knowledge Retrieval (run concurrently to cut latency) ────────
    // The RAG search keys off the raw query (not the plan), so it can run in parallel
    // with planning.
    emit({ type: 'knowledge_start' });

    const retrieveContext = async () => {
      const sources = [];
      try {
        const kbHits = await knowledge.search(query, 4);
        for (const h of kbHits) {
          // Skip prior raw-query rows — they'd just echo the question back.
          if (h.metadata?.source === 'query') continue;
          sources.push({ scope: 'kb', label: h.metadata?.category || h.metadata?.source || 'kb', text: h.text, score: h.score });
        }
      } catch (e) { logger.warn('KB retrieval failed', { error: e.message }); }
      if (projectId) {
        try {
          const projHits = await projectManager.searchProject(projectId, query, 6);
          for (const h of projHits) {
            sources.push({ scope: 'code', label: h.metadata?.file || 'code', text: h.text, score: h.score });
          }
        } catch (e) { logger.warn('Project retrieval failed', { error: e.message }); }
      }
      return sources;
    };

    const fallbackPlan = (why) => ({
      tasks: [{ id: 'task-1', agent: 'coding', description: `Handle: ${query.substring(0, 200)}`, dependencies: [], priority: 1 }],
      original_query: query,
      thinking: `Fallback: single task (${why})`,
    });

    const [planResult, sourcesResult] = await Promise.allSettled([
      planner.plan(query, history, emit, signal, effModelPref, memoryContext),
      retrieveContext(),
    ]);
    let plan = planResult.status === 'fulfilled' ? planResult.value : null;
    if (!plan) logger.error('Planner failed', { error: planResult.reason?.message });
    const retrievedSources = sourcesResult.status === 'fulfilled' ? sourcesResult.value : [];

    const tasks = sanitizeTasks(plan && plan.tasks);
    if (!plan || !tasks.length) {
      plan = fallbackPlan(plan ? 'planner returned no tasks' : 'planner failed');
      tasks.push(...plan.tasks);
    }

    // Add the query to the KB *after* retrieval so it never self-matches this run.
    knowledge.addDocument(query, {
      source: 'query', pipelineId, plan: (plan.thinking || '').substring(0, 500),
    }).catch(() => {});

    let retrievedContext = '';
    if (retrievedSources.length) {
      retrievedContext = '[RETRIEVED CONTEXT — indexed codebase & knowledge base (RAG)]\n' +
        retrievedSources.map((s, i) => `(${i + 1}) [${s.scope}:${s.label}]\n${String(s.text).slice(0, 800)}`).join('\n\n');
    }
    emit({
      type: 'knowledge_done',
      count: retrievedSources.length,
      sources: retrievedSources.map(s => ({ scope: s.scope, label: s.label, score: s.score })),
    });

    const baseContext = [
      retrievedContext,
      memoryContext ? `[MEMORY & CONVENTIONS]\n${memoryContext}` : '',
    ].filter(Boolean).join('\n\n');

    // ── Run the tasks ─────────────────────────────────────────────────────────
    const agentOutputs = await this._schedule(tasks, {
      query, emit, effModelPref, signal, baseContext, isStopped,
    });

    try {
      await knowledge.addDocument(
        agentOutputs.filter(o => o.ok).map(o => `[${o.agent}] ${(o.result || '').substring(0, 500)}`).join('\n'),
        { source: 'agent_outputs', pipelineId }
      );
    } catch (e) {}

    const succeeded = agentOutputs.filter(o => o.ok);

    // Nothing worked: say so plainly instead of "aggregating" a pile of error messages.
    if (!succeeded.length) {
      // One cause for all of them (no internet, no key) is said once.
      const causes = [...new Set(agentOutputs.map(o => String(o.error || o.result || '')))];
      const reasons = causes.length === 1 && causes[0] ? causes[0].slice(0, 400) : agentOutputs.map(o => `- ${o.agent} (${o.taskId}): ${String(o.error || o.result || 'no output').slice(0, 200)}`).join('\n');
      const finalResult = isStopped()
        ? 'The run stopped before any agent finished.'
        : `Every agent in this run failed, so there is no answer to show.\n\n${reasons}`;
      emit({ type: 'pipeline_error', error: 'All agents failed', partial: true });
      emit({ type: 'pipeline_done', pipelineId, taskCount: tasks.length });
      return { plan, agentOutputs, reviews: [], finalResult, taskCount: tasks.length, failedTasks: agentOutputs.length };
    }

    // A single successful specialist task is the answer: its output already streamed
    // live and is promoted verbatim below, so the critic round-trip buys nothing.
    const singleTaskFastPath = agentOutputs.length === 1 && succeeded.length === 1;
    const skipCritic = isStopped() || singleTaskFastPath || fast;
    let reviews = [];
    if (!skipCritic) {
      try {
        reviews = await critic.review(succeeded, query, tasks, emit, signal, effModelPref);
      } catch (e) {
        logger.warn('Critic failed — continuing without review', { error: e.message });
      }
    }

    const rejected = isStopped() ? [] : reviews.filter(r => r.review?.verdict === 'rejected');
    if (rejected.length) {
      emit({ type: 'pipeline_revision', message: 'Revising rejected agent tasks...' });
      await Promise.all(rejected.map(async (review) => {
        const task = tasks.find(t => t.id === review.taskId);
        if (!task) return;
        try {
          const expert = moeRouter.selectExpert(task.agent, task.description, effModelPref);
          const { callLLM } = require('./llm-call');
          const revised = await callLLM({
            provider: expert.provider,
            model: expert.model,
            fallbackModels: expert.fallbackModels,
            timeoutMs: expert.timeoutMs,
            signal,
            messages: [
              { role: 'system', content: `Revise your output for the ${task.agent} task addressing: ${(review.review.issues || []).join(', ')}` },
              { role: 'user', content: `Query: ${query}\nTask: ${task.description}\nPrevious:\n${(review.result || '').substring(0, 4000)}\n\nCritic: ${review.review.summary}\n\nRevised version:` },
            ],
            temperature: 0.15,
            maxTokens: 4096,
          });
          const idx = agentOutputs.findIndex(o => o.taskId === review.taskId);
          if (idx >= 0 && revised) agentOutputs[idx].result = revised;
          emit({ type: 'pipeline_revised', taskId: review.taskId });
        } catch (e) {
          // The original output stands; a failed revision must not lose it.
          logger.warn('Revision failed', { taskId: review.taskId, error: e.message });
        }
      }));
    }

    // For a single successful task the aggregator is pure overhead (and can lossily
    // rewrite code) — promote the agent output directly.
    const usable = agentOutputs.filter(o => o.ok);
    let finalResult;
    if (usable.length === 1) {
      finalResult = usable[0].result;
      emit({ type: 'aggregator_start' });
      emit({ type: 'aggregator_done', tokens: finalResult.length, promoted: true });
    } else {
      try {
        finalResult = await aggregator.aggregate(usable, reviews, query, plan, emit, signal, effModelPref, retrievedContext);
      } catch (e) {
        logger.error('Aggregator failed', { error: e.message });
        finalResult = usable.map(o => o.result).join('\n\n---\n\n');
      }
    }

    const failedTasks = agentOutputs.length - usable.length;
    if (failedTasks) {
      finalResult += `\n\n> ${failedTasks} of ${agentOutputs.length} sub-tasks failed and are not reflected above.`;
    }
    if (wasTimedOut()) emit({ type: 'pipeline_partial', message: 'Returned a best-effort partial result (time budget reached).' });
    emit({ type: 'pipeline_done', pipelineId, taskCount: tasks.length });

    return { plan, agentOutputs, reviews, finalResult, taskCount: tasks.length, failedTasks };
  }

  /**
   * Run tasks as a dependency graph with a bounded worker pool. A task starts as soon as
   * every task it depends on has finished (successfully or not), rather than waiting for
   * a whole batch; at most `budget` run at once, re-read from the Mac runtime governor on
   * every start so a machine under pressure throttles mid-run. Each dependent receives
   * the outputs of the tasks it depends on. A dependency cycle is broken by starting the
   * highest-priority waiting task, so the run cannot deadlock.
   */
  async _schedule(tasks, { query, emit, effModelPref, signal, baseContext, isStopped }) {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const outputs = new Map();      // id → { taskId, agent, result, ok, error }
    const running = new Map();      // id → promise
    const waiting = [...tasks].sort((a, b) => (a.priority || 99) - (b.priority || 99));

    const depsOf = (t) => (t.dependencies || []).filter(d => byId.has(d) && d !== t.id);
    const ready = (t) => depsOf(t).every(d => outputs.has(d));

    const contextFor = (t) => {
      const upstream = depsOf(t)
        .map(d => outputs.get(d))
        .filter(o => o && o.ok)
        .map(o => `[OUTPUT OF ${o.agent.toUpperCase()} TASK ${o.taskId}]\n${String(o.result).slice(0, UPSTREAM_CHARS)}`);
      // Research findings help every task, as before, even without a declared dependency.
      const research = [...outputs.values()]
        .filter(o => o.ok && o.agent === 'research' && !depsOf(t).includes(o.taskId))
        .slice(0, 2)
        .map(o => o.result);
      return [baseContext, ...upstream, ...research].filter(Boolean).join('\n\n');
    };

    const runOne = async (t) => {
      const agent = AGENTS[t.agent] || research;
      let rec;
      try {
        const result = await agent.execute(t, query, contextFor(t), emit, signal, effModelPref);
        rec = isFailure(result)
          ? { taskId: t.id, agent: t.agent, result, ok: false, error: String(result || 'empty output').slice(0, 300) }
          : { taskId: t.id, agent: t.agent, result, ok: true };
      } catch (err) {
        logger.warn('Agent task threw', { taskId: t.id, agent: t.agent, error: err.message });
        rec = { taskId: t.id, agent: t.agent, result: '', ok: false, error: err.message };
      }
      if (!rec.ok) moeRouter.recordFailure(t.agent);
      outputs.set(t.id, rec);
    };

    while (waiting.length || running.size) {
      if (isStopped()) {
        // Record what never ran, so the caller can say so.
        for (const t of waiting.splice(0)) outputs.set(t.id, { taskId: t.id, agent: t.agent, result: '', ok: false, error: 'not started: run stopped' });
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
      agent: AGENTS[t.agent] ? t.agent : 'research',
      dependencies: Array.isArray(t.dependencies) ? t.dependencies.map(String) : [],
    });
  }
  return out;
}

module.exports = new MoAOrchestrator();
module.exports.MoAOrchestrator = MoAOrchestrator;
module.exports.isFailure = isFailure;
module.exports.sanitizeTasks = sanitizeTasks;

const planner = require('./planner-agent');
const research = require('./research-agent');
const coding = require('./coding-agent');
const math = require('./math-agent');
const critic = require('./critic-agent');
const aggregator = require('./aggregator-agent');
const knowledge = require('./knowledge-retrieval');
const moeRouter = require('./moe-router');
const logger = require('../logger');

const PIPELINE_TIMEOUT = parseInt(process.env.MOA_PIPELINE_TIMEOUT, 10) || 180000;

class MoAOrchestrator {
  constructor() {
    this.activePipelines = new Map();
  }

  async execute(query, history = [], onEvent, modelPref) {
    const pipelineId = `pipeline_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const startTime = Date.now();
    this.activePipelines.set(pipelineId, { status: 'running', startTime });

    // Cooperative cancellation: on the hard budget we abort in-flight LLM calls so
    // the pipeline unwinds fast to a best-effort partial answer instead of hanging.
    const controller = new AbortController();
    const signal = controller.signal;
    let timedOut = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      logger.warn('Pipeline timed out — aborting in-flight agents', { pipelineId });
      if (onEvent) onEvent({ type: 'pipeline_error', error: 'Pipeline exceeded time budget', partial: true });
      this.activePipelines.set(pipelineId, { status: 'timeout', startTime });
      controller.abort();
    }, PIPELINE_TIMEOUT);

    if (onEvent) onEvent({ type: 'pipeline_start', pipelineId, query });

    try {
      await knowledge.init();
      await knowledge.seedDefault();
    } catch (e) {
      logger.warn('Knowledge init failed', { error: e.message });
    }

    let plan;
    try {
      plan = await planner.plan(query, history, onEvent, signal, modelPref);
    } catch (e) {
      logger.error('Planner failed', { error: e.message });
      plan = {
        tasks: [{ id: 'task-1', agent: 'coding', description: `Handle: ${query.substring(0, 200)}`, dependencies: [], priority: 1 }],
        original_query: query,
        thinking: 'Fallback: single coding task',
      };
    }

    const tasks = plan.tasks || [];
    if (tasks.length === 0) {
      tasks.push({ id: 'task-1', agent: 'coding', description: `Handle: ${query.substring(0, 200)}`, dependencies: [], priority: 1 });
    }

    try {
      await knowledge.addDocument(query, {
        source: 'query', pipelineId, plan: (plan.thinking || '').substring(0, 500),
      });
    } catch (e) {}

    const agentOutputs = [];
    const completed = new Set();
    const inFlight = new Set();

    const sortedTasks = [...tasks].sort((a, b) => (a.priority || 99) - (b.priority || 99));

    async function executeTask(task, orchestrator) {
      if (completed.has(task.id) || inFlight.has(task.id)) return;
      inFlight.add(task.id);

      const researchContext = agentOutputs
        .filter(o => o.agent === 'research')
        .map(o => o.result)
        .slice(0, 2)
        .join('\n\n');

      let result;
      if (task.agent === 'research') {
        result = await research.execute(task, query, researchContext, onEvent, signal, modelPref);
      } else if (task.agent === 'coding') {
        result = await coding.execute(task, query, researchContext, onEvent, signal, modelPref);
      } else if (task.agent === 'math') {
        result = await math.execute(task, query, researchContext, onEvent, signal, modelPref);
      } else {
        result = await research.execute(task, query, researchContext, onEvent, signal, modelPref);
      }

      agentOutputs.push({ taskId: task.id, agent: task.agent, result });
      completed.add(task.id);
      inFlight.delete(task.id);
    }

    const taskMap = {};
    for (const task of sortedTasks) {
      taskMap[task.id] = task;
    }

    const ready = sortedTasks.filter(t => !(t.dependencies || []).some(d => !completed.has(d) && taskMap[d]));
    const blocked = sortedTasks.filter(t => (t.dependencies || []).some(d => !completed.has(d) && taskMap[d]));

    const batches = [];
    const processed = new Set();

    while (processed.size < sortedTasks.length) {
      const batch = sortedTasks.filter(t =>
        !processed.has(t.id) &&
        (t.dependencies || []).every(d => processed.has(d) || !taskMap[d])
      );
      if (batch.length === 0) {
        const remaining = sortedTasks.find(t => !processed.has(t.id));
        if (remaining) batch.push(remaining);
        else break;
      }
      for (const t of batch) processed.add(t.id);
      batches.push(batch);
    }

    for (const batch of batches) {
      if (batch.length === 0) continue;
      await Promise.all(batch.map(task => executeTask(task, this)));
    }

    try {
      await knowledge.addDocument(
        agentOutputs.map(o => `[${o.agent}] ${(o.result || '').substring(0, 500)}`).join('\n'),
        { source: 'agent_outputs', pipelineId }
      );
    } catch (e) {}

    // If we already blew the budget, skip review/revision and synthesize what we have.
    const reviews = timedOut ? [] : await critic.review(agentOutputs, query, tasks, onEvent, signal, modelPref);
    let needsRevision = !timedOut && reviews.some(r => r.review?.verdict === 'rejected');

    if (needsRevision) {
      if (onEvent) onEvent({ type: 'pipeline_revision', message: 'Revising rejected agent tasks...' });

      const rejectedReviews = reviews.filter(r => r.review?.verdict === 'rejected');
      await Promise.all(rejectedReviews.map(async (review) => {
        const task = tasks.find(t => t.id === review.taskId);
        if (task) {
          try {
            const expert = moeRouter.selectExpert(task.agent, task.description, modelPref);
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
            if (idx >= 0) agentOutputs[idx].result = revised;
            if (onEvent) onEvent({ type: 'pipeline_revised', taskId: review.taskId });
          } catch (e) {
            logger.warn('Revision failed', { taskId: review.taskId, error: e.message });
          }
        }
      }));
    }

    // Latency: for a single, successful task the heavyweight aggregator is pure
    // overhead (and can lossily rewrite code) — promote the agent output directly.
    const isErr = (t) => !t || /\b(failed for task|failed:)/i.test(t);
    let finalResult;
    if (agentOutputs.length === 1 && !isErr(agentOutputs[0].result)) {
      finalResult = agentOutputs[0].result;
      if (onEvent) {
        onEvent({ type: 'aggregator_start' });
        onEvent({ type: 'aggregator_done', tokens: finalResult.length, promoted: true });
      }
    } else {
      try {
        finalResult = await aggregator.aggregate(agentOutputs, reviews, query, plan, onEvent, signal, modelPref);
      } catch (e) {
        logger.error('Aggregator failed', { error: e.message });
        finalResult = agentOutputs.map(o => o.result).join('\n\n---\n\n');
      }
    }

    clearTimeout(timeout);
    if (timedOut && onEvent) onEvent({ type: 'pipeline_partial', message: 'Returned a best-effort partial result (time budget reached).' });
    this.activePipelines.set(pipelineId, {
      status: 'done', endTime: Date.now(), duration: Date.now() - startTime, tasks: tasks.length,
    });

    if (onEvent) onEvent({ type: 'pipeline_done', pipelineId, taskCount: tasks.length });

    return { pipelineId, plan, agentOutputs, reviews, finalResult, taskCount: tasks.length };
  }

  getStats() {
    return {
      activePipelines: this.activePipelines.size,
      pipelines: Array.from(this.activePipelines.entries()).map(([id, state]) => ({
        id, status: state.status, startTime: state.startTime, tasks: state.tasks,
      })),
      moeStats: moeRouter.getStats(),
    };
  }
}

module.exports = new MoAOrchestrator();

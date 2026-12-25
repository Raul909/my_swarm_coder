// @ts-nocheck
// (event streams are free-form)
'use strict';

// Whole Multi-agent runs through the real server, with a fake model that plays every role
// (test/helpers/fake-llm.js). They check what each agent is told and what the page is sent.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withLlm, events } = require('../helpers/fake-llm');

const TASKS = [
  { id: 'task-1', agent: 'coding', description: 'Write the parser' },
  { id: 'task-2', agent: 'coding', description: 'Write tests for the parser', dependencies: ['task-1'] },
];
const plan = (tasks = TASKS) => JSON.stringify({ tasks, thinking: 'two steps' });
const ASK = 'Write a parser module; then write tests for the parser module.';
const LONG = `\`\`\`js\n// parser\n${Array.from({ length: 900 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n// END OF PARSER\n\`\`\``;
const reviews = (verdicts) => JSON.stringify({ reviews: Object.entries(verdicts).map(([id, verdict]) => ({ id, verdict, summary: `${verdict} because`, issues: verdict === 'approved' ? [] : ['off by one'] })) });
const shown = (evs) => evs.reduce((t, e) => (e.type === 'moa_final_restart' ? '' : e.type === 'moa_final_chunk' ? t + e.content : t), '');
const history = [{ role: 'user', content: 'I work on ZEBRA-FORMAT files' }, { role: 'assistant', content: 'Understood.' }];

test('every agent knows the conversation and gets the whole work it builds on', async () => {
  await withLlm({
    planner: plan(),
    coding: ({ text }) => (/Write tests for the parser/.test(text) ? '```js\ntest("parser");\n```' : LONG),
    critic: reviews({ 'task-1': 'approved', 'task-2': 'approved' }),
    aggregator: 'The parser:\n\n[[part-1]]\n\nIts tests:\n\n[[part-2]]\n\nRun them with npm test.',
  }, async (srv, llm) => {
    const evs = await events(srv, '/api/moa/stream', { message: ASK, history });
    const done = evs.find((e) => e.type === 'moa_done');
    assert.ok(done, JSON.stringify(evs.at(-1)));

    for (const role of ['planner', 'coding', 'critic', 'aggregator']) {
      assert.ok(llm.of(role).length, `the ${role} ran`);
      assert.ok(llm.of(role).every((r) => /ZEBRA-FORMAT/.test(r.text)), `the ${role} knows the conversation`);
    }
    const second = llm.of('coding').find((r) => /Write tests for the parser\s*$/.test(r.text));
    for (const r of [second, ...llm.of('critic'), ...llm.of('aggregator')]) assert.match(r.text, /END OF PARSER/, `the ${r.role} sees the end of a long part`);

    // Word for word: the fake aggregator wrote markers, the page got the code.
    assert.ok(done.finalResult.includes(LONG), 'the answer holds the whole code');
    assert.match(done.finalResult, /test\("parser"\)[\s\S]*Run them with npm test\.$/);
    assert.doesNotMatch(done.finalResult, /\[\[part/);
    assert.equal(shown(evs).trim(), done.finalResult.trim(), 'the streamed answer is the kept answer');

    // What the page shows of the run, live and after a reload.
    assert.deepEqual(evs.find((e) => e.type === 'moa_plan').tasks.map((t) => t.id), ['task-1', 'task-2']);
    for (const id of ['task-1', 'task-2']) {
      const at = (type) => evs.findIndex((e) => e.type === type && e.taskId === id);
      assert.ok(at('moa_status') >= 0 && at('moa_status') < at('moa_chunk') && at('moa_chunk') < at('moa_task_done'), `${id} starts, streams, ends`);
      assert.equal(evs[at('moa_task_done')].ms >= 0 && !!evs[at('moa_task_done')].model, true);
      assert.equal(evs[at('moa_critic_review')].verdict, 'approved');
    }
    assert.deepEqual(done.run.tasks.map((t) => [t.id, t.status, t.verdict]), [['task-1', 'done', 'approved'], ['task-2', 'done', 'approved']]);
    assert.equal(done.stats.promptTokens, llm.seen.length * 100, 'tokens are the ones the provider reported');
  });
});

test('a rejected part goes back to its author, and the answer is written from the corrected one', async () => {
  await withLlm({
    planner: plan(),
    coding: ({ text }) => (/The reviewer found/.test(text) ? '```js\nFIXED\n```' : '```js\nBROKEN\n```'),
    critic: reviews({ 'task-1': 'rejected', 'task-2': 'approved' }),
    aggregator: '[[part-1]]\n[[part-2]]',
  }, async (srv, llm) => {
    const evs = await events(srv, '/api/moa/stream', { message: ASK });
    const revision = llm.of('coding').find((r) => /The reviewer found/.test(r.text));
    assert.match(revision.text, /BROKEN[\s\S]*off by one/, 'the author sees the old version and what is wrong');
    assert.match(llm.of('aggregator')[0].text, /FIXED/);
    assert.doesNotMatch(llm.of('aggregator')[0].text, /has serious problems/);
    assert.match(evs.find((e) => e.type === 'moa_done').finalResult, /FIXED/);
    assert.ok(evs.some((e) => e.type === 'moa_task_done' && e.taskId === 'task-1' && e.revised));
  });
});

test('a part that fails is named in the answer, and a missing review is not an opinion', async () => {
  await withLlm({
    planner: plan([{ id: 'a', agent: 'coding', description: 'Write the parser' }, { id: 'b', agent: 'math', description: 'Work out the file size' }, { id: 'c', agent: 'writing', description: 'Explain it' }]),
    math: { status: 400 },
    coding: '```js\nparser();\n```',
    critic: 'I would rather not say.',
    aggregator: '[[part-1]]\n[[part-2]]',
  }, async (srv) => {
    const evs = await events(srv, '/api/moa/stream', { message: ASK });
    const done = evs.find((e) => e.type === 'moa_done');
    const failed = evs.find((e) => e.type === 'moa_task_failed');
    assert.equal(failed.taskId, 'b');
    assert.match(done.finalResult, /parser\(\);[\s\S]*1 of 3 sub-tasks failed, so the answer is missing: Work out the file size/);
    assert.equal(done.run.tasks.find((t) => t.id === 'b').status, 'failed');
    assert.ok(!evs.some((e) => e.type === 'moa_critic_review'), 'no invented verdict');
    assert.ok(evs.some((e) => e.type === 'moa_notice' && /not reviewed/.test(e.message)));
  });
});

test('an answer that hits the length limit is continued by the same model', async () => {
  await withLlm({
    coding: ({ n }) => (n === 1 ? { text: '```js\nconst first = 1;\nconst sec', finish: 'length' } : 'ond = 2;\n```'),
  }, async (srv, llm) => {
    const evs = await events(srv, '/api/moa/stream', { message: 'Write a function that adds two numbers' });
    const done = evs.find((e) => e.type === 'moa_done');
    assert.equal(done.finalResult, '```js\nconst first = 1;\nconst second = 2;\n```');
    assert.equal(shown(evs), done.finalResult);
    assert.equal(llm.of('coding')[0].model, llm.of('coding')[1].model);
    assert.equal(llm.of('planner').length + llm.of('aggregator').length, 0, 'one short request needs one agent');
  });
});

test('a request in words goes to the writing agent, with the skills that are on', async () => {
  await withLlm({ writing: 'Dear landlord' }, async (srv, llm) => {
    const { json } = await srv.request('GET', '/api/skills');
    const skill = (json.skills || [])[0];
    const evs = await events(srv, '/api/moa/stream', { message: 'write an email to my landlord about the heating', skills: skill ? [skill.id] : [] });
    assert.equal(evs.find((e) => e.type === 'moa_done').finalResult, 'Dear landlord');
    assert.equal(llm.of('coding').length, 0);
    if (skill) assert.match(llm.of('writing')[0].text, /SKILLS TO FOLLOW/);
  });
});

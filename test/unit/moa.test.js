// @ts-nocheck
// (the server modules this file loads are not typed yet)
'use strict';

// The pieces of a Multi-agent run that need no server: sharing the room of a request between
// what an agent has to know, joining an answer that was cut off, putting the agents' text into
// the final answer, reading reviews, choosing agents and models, and keeping notes apart.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SWARM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-unit-'));
const load = (p) => require(path.join(__dirname, '..', '..', p));

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { fit, share, brief, recentTurns } = load('server/moa/prompt');
const { trimJoin } = load('server/moa/llm-call');
const { PartSplicer } = load('server/moa/splice');
const { matchReviews } = load('server/moa/critic-agent');
const planner = load('server/moa/planner-agent');
const moeRouter = load('server/moa/moe-router');

after(() => fs.rmSync(process.env.SWARM_DATA_DIR, { recursive: true, force: true }));

test('a text that does not fit keeps its start and its end, and says what is missing', () => {
  const text = `START\n${'line\n'.repeat(2000)}END`;
  const out = fit(text, 500);
  assert.ok(out.length <= 500, `${out.length} characters`);
  assert.match(out, /^START/);
  assert.match(out, /END$/);
  assert.match(out, /\d+ characters left out/);
  assert.equal(fit('short', 500), 'short');
});

test('short texts give their spare room to the long ones', () => {
  const [a, b] = share(1000, [{ text: 'tiny' }, { text: 'x'.repeat(5000) }]);
  assert.equal(a, 'tiny');
  assert.ok(b.length > 800 && a.length + b.length <= 1000, `${b.length} characters`);
});

test('a brief always ends with the request and the task, whatever else has to give way', () => {
  const room = 3000;
  const text = brief(room, {
    query: 'Make it faster', task: 'Rewrite the parser',
    context: {
      history: [{ role: 'user', content: 'Here is my parser' }, { role: 'assistant', content: 'h'.repeat(9000) }],
      memory: 'm'.repeat(9000), retrieved: 'r'.repeat(9000), skills: 'Use tabs',
      upstream: [{ taskId: 'a', agent: 'coding', description: 'Profile it', result: `${'u'.repeat(9000)} THE FINDING` }],
    },
  });
  assert.ok(text.length <= room, `${text.length} characters`);
  assert.match(text, /Here is my parser/);
  assert.match(text, /Use tabs/);
  assert.match(text, /THE FINDING/);
  assert.match(text, /Make it faster[\s\S]*Rewrite the parser\s*$/);
});

test('the conversation handed to a model starts with the person', () => {
  const turns = recentTurns([{ role: 'assistant', content: 'a' }, { role: 'system', content: 's' }, { role: 'user', content: 'b' }]);
  assert.ok(turns.every((t) => t.role === 'user' || t.role === 'assistant'));
  assert.equal(turns.at(-1).content, 'b');
});

test('the rest of a cut-off answer joins without repeating itself', () => {
  assert.equal(trimJoin('```js\nconst a = 1;\nconst b', '```js\n = 2;\n```'), ' = 2;\n```');
  assert.equal(trimJoin('one two three four five', 'three four five six'), ' six');
  assert.equal(trimJoin('Hello', ' there'), ' there');
});

const PARTS = new Map([['part-1', 'Intro:\n```js\nconst a = 1;\n```\n'], ['part-2', 'Second part.']]);
const splice = (text, size) => {
  let shown = '';
  const s = new PartSplicer(PARTS, (t) => { shown += t; });
  for (let i = 0; i < text.length; i += size) s.push(text.slice(i, i + size));
  const out = s.end();
  assert.equal(shown, out, 'what was shown is what is kept');
  return { out, used: [...s.used] };
};
for (const [what, input, expected] of [
  ['a marker on its own line becomes the part', 'Here:\n[[part-1]]\nDone.', 'Here:\nIntro:\n```js\nconst a = 1;\n```\nDone.'],
  ['a fence around a marker goes', 'Here:\n```js\n[[part-1]]\n```\nDone.', 'Here:\nIntro:\n```js\nconst a = 1;\n```\nDone.'],
  ['a marker inside a sentence gets its own lines', 'See [[part-2]] now.', 'See\n\nSecond part.\n\nnow.'],
  ['a marker in the middle of a code block gives only the code', '```js\n// top\n[[part-1]]\n```\n', '```js\n// top\nconst a = 1;\n```\n'],
  ['a bullet, a quote or bold type around a marker goes', '- [[part-2]]\n> **[[part-2]]**\nend', 'Second part.\nSecond part.\nend'],
  ['code after a marker keeps its fence', '```js\n[[part-2]]\nmore();\n```\nend', 'Second part.\n```js\nmore();\n```\nend'],
  ['a marker for a part that does not exist goes', 'a\n[[part-9]]\nb [[part-9]]c', 'a\nb c'],
  ['ordinary text and code stay as they are', 'x = a[i][j]\n```py\nm = [[1, 2], [3, 4]]\n```\n[link](u)', 'x = a[i][j]\n```py\nm = [[1, 2], [3, 4]]\n```\n[link](u)'],
]) {
  test(`final answer: ${what}, however the text arrives`, () => {
    for (let size = 1; size <= input.length; size++) assert.equal(splice(input, size).out, expected, `pieces of ${size}`);
  });
}

test('final answer: the parts that were placed are known', () => {
  assert.deepEqual(splice('[[part-2]]\n', 3).used, ['part-2']);
});

test('an output without a review has none, and reviews find their output', () => {
  const outputs = [{ taskId: 'task-1' }, { taskId: 'task-2' }];
  const ok = { verdict: 'approved' };
  assert.deepEqual(matchReviews({ reviews: [{ id: 'task-2', ...ok }] }, outputs).map((r) => r && r.id), [null, 'task-2']);
  assert.deepEqual(matchReviews({ reviews: [{ id: 'id=task-2', ...ok }, { id: 'task-1', ...ok }] }, outputs).map((r) => r.id), ['task-1', 'id=task-2']);
  assert.deepEqual(matchReviews({ reviews: [{ id: '1', ...ok }, { id: '2', verdict: 'rejected' }] }, outputs).map((r) => r.verdict), ['approved', 'rejected'], 'by order when no id is known');
  assert.deepEqual(matchReviews({ reviews: [{ id: 'task-1', verdict: 'maybe' }] }, outputs), [null, null]);
  assert.deepEqual(matchReviews(null, outputs), [null, null]);
});

test('a request without a plan goes to the agent that suits it', () => {
  for (const [query, agent] of [
    ['write a poem about autumn', 'writing'],
    ['write an email to my landlord about the heating', 'writing'],
    ['implement a function that parses ISO dates', 'coding'],
    ['fix the bug in this Python class', 'coding'],
  ]) assert.equal(planner.singleTask(query, '').tasks[0].agent, agent, query);
});

test('agents of one run use different models when those are about as good', () => {
  const router = load('server/provider-router');
  const registry = load('server/providers/provider-registry');
  const real = { rank: router.rankForTask, usable: registry.usableCount };
  const row = (model, total, meetsBar = true) => ({ provider: 'groq', model, total, quality: 0.7, meetsBar });
  let rows = [row('best', 0.80), row('near', 0.76), row('far', 0.60)];
  router.rankForTask = () => rows;
  registry.usableCount = () => 1;
  try {
    const pick = (avoid) => moeRouter.selectExpert('coding', 'write code', { avoid: new Set(avoid.map((m) => moeRouter.modelKey('groq', m))) }).model;
    assert.equal(pick([]), 'best');
    assert.equal(pick(['best']), 'near');
    assert.equal(pick(['best', 'near']), 'best', 'a clearly weaker model is no improvement');
    rows = [row('best', 0.80), row('near', 0.79, false)];
    assert.equal(pick(['best']), 'best', 'nor is one that is not up to the job');
  } finally { router.rankForTask = real.rank; registry.usableCount = real.usable; }
});

test('notes from earlier runs stay inside their account and project', async () => {
  const embedder = load('server/vector/embedder');
  const context = load('server/context');
  const real = embedder.embed;
  embedder._ready = true;
  embedder.mode = 'bge';
  embedder.embed = async () => [1, 0];      // everything is as similar as can be
  try {
    const kb = load('server/moa/knowledge-retrieval');
    const as = (owner, fn) => context.run({ owner }, fn);
    await as('ann', () => kb.addDocument('ann, project one', {}, { projectId: 'one' }));
    await as('ann', () => kb.addDocument('ann, project two', {}, { projectId: 'two' }));
    await as('bob', () => kb.addDocument('bob, project one', {}, { projectId: 'one' }));
    const found = async (owner, projectId) => (await as(owner, () => kb.search('q', 10, { projectId }))).map((h) => h.text);
    assert.deepEqual(await found('ann', 'one'), ['ann, project one']);
    assert.deepEqual(await found('bob', 'one'), ['bob, project one']);
    assert.deepEqual(await found('bob', 'two'), []);
  } finally { embedder.embed = real; }
});

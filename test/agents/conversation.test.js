// @ts-nocheck
// (event streams are free-form)
'use strict';

// One conversation, whoever answers: Auto, Multi-agent and coding agents through the real server.
// The model is fake (test/helpers/fake-llm.js) and the coding agent is a small Node script.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { withLlm, events } = require('../helpers/fake-llm');

const said = (evs) => evs.filter((e) => e.type === 'text').map((e) => e.text).join('');
const slow = (n) => ({ text: Array.from({ length: n }, (_, i) => `Line ${i + 1} of a long answer, padded so that one line is one piece.`).join('\n'), delay: 60 });

/** A coding agent that says which words of interest its prompt held. */
async function addHelper(srv) {
  const file = path.join(srv.home, 'helper.js');
  fs.writeFileSync(file, `
const prompt = process.argv[2];
console.log(JSON.stringify({ type: 'text', text: 'HELPER saw ' + ['ZEBRA', 'PARSER-CODE', 'SKILL-RULE'].filter((w) => prompt.includes(w)).join('+') }));
`);
  const r = await srv.request('POST', '/api/agents/custom', { body: { name: 'Helper', command: process.execPath, args: [file, '{prompt}'] } });
  assert.equal(r.status, 200, r.text);
  return r.json.agent.id;
}

async function addProject(srv, name = 'app') {
  const dir = path.join(srv.home, name);
  fs.mkdirSync(dir);
  const r = await srv.request('POST', '/api/projects', { body: { folderPath: dir, name } });
  return r.json.project;
}

const start = async (srv, body = {}, headers = {}) => (await srv.request('POST', '/api/agents/sessions', { body: { agent: 'auto', ...body }, headers })).json.session;
const say = (srv, id, prompt, more = {}) => events(srv, `/api/agents/sessions/${id}/messages`, { prompt, ...more });
const read = async (srv, id, headers = {}) => (await srv.request('GET', `/api/agents/sessions/${id}`, { headers })).json;

/** Send, read until `enough(text so far)`, then drop the connection, as a phone that locks does. */
async function sendAndLeave(srv, id, prompt, enough) {
  const gone = new AbortController();
  const res = await fetch(`${srv.base}/api/agents/sessions/${id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }), signal: gone.signal });
  let text = '';
  for await (const chunk of res.body) { text += Buffer.from(chunk).toString(); if (enough(text)) break; }
  gone.abort();
}

test('Auto, a coding agent and Multi-agent answer in one conversation, each knowing what came before', async () => {
  await withLlm({
    chat: ({ text }) => (/What did we do/.test(text) ? 'We did it all.' : 'Noted: ZEBRA.'),
    planner: JSON.stringify({ tasks: [{ id: 'task-1', agent: 'coding', description: 'Write the parser' }, { id: 'task-2', agent: 'coding', description: 'Write its tests', dependencies: ['task-1'] }] }),
    coding: '```js\nPARSER-CODE\n```',
    critic: '{"reviews":[]}',
    aggregator: 'Here:\n\n[[part-1]]\n\n[[part-2]]',
  }, async (srv, llm) => {
    const helper = await addHelper(srv);
    const project = await addProject(srv);
    const { id } = await start(srv, { projectId: project.id, title: 'One task' });

    let evs = await say(srv, id, 'The project is called ZEBRA');
    assert.equal(said(evs), 'Noted: ZEBRA.');
    const end = evs.find((e) => e.type === 'turn_end');
    assert.ok(end.provider && end.model, 'who answered');
    assert.deepEqual([end.usage.inputTokens, end.usage.outputTokens, end.usage.exact], [100, 10, true]);

    evs = await say(srv, id, 'Add a readme', { agent: helper });
    assert.deepEqual(evs.filter((e) => e.type === 'handoff').map((e) => [e.from, e.to, e.carried]), [['auto', helper, true]]);
    assert.match(said(evs), /HELPER saw ZEBRA/);

    evs = await say(srv, id, 'Write the parser; then write its tests', { agent: 'moa' });
    assert.ok(llm.of('planner').every((r) => /HELPER saw/.test(r.text)), 'the planner knows what the agent did');
    assert.match(said(evs), /PARSER-CODE/);
    assert.deepEqual(evs.find((e) => e.type === 'moa_run').run.tasks.map((t) => t.status), ['done', 'done']);

    await say(srv, id, 'What did we do so far?', { agent: 'auto' });
    const asked = llm.of('chat').at(-1).text;
    for (const word of [/HELPER saw/, /\[Helper did this turn\]/, /PARSER-CODE/]) assert.match(asked, word);
    assert.equal(asked.match(/What did we do so far\?/g).length, 1, 'the question is sent once');

    evs = await say(srv, id, 'Go on', { agent: helper });
    assert.match(said(evs), /ZEBRA\+PARSER-CODE/);

    // All of it is there after a reload, with who answered each turn.
    const { session, transcript } = await read(srv, id);
    assert.equal(session.turns, 5);
    assert.deepEqual(transcript.filter((e) => e.type === 'assistant_text').map((e) => e.agent), ['auto', helper, 'moa', 'auto', helper]);
    assert.equal(transcript.filter((e) => e.type === 'turn_end').length, 5);
    assert.ok(transcript.findIndex((e) => e.type === 'run') < transcript.findIndex((e) => e.agent === 'moa' && e.type === 'assistant_text'));
    assert.equal((await srv.request('GET', `/api/agents/sessions?projectId=${project.id}`)).json.sessions.length, 1, 'one task, one conversation');
  });
});

test('a turn goes on without the page that started it, and another page can join it', async () => {
  await withLlm({ chat: slow(30) }, async (srv) => {
    const { id } = await start(srv);
    await sendAndLeave(srv, id, 'A long question', (t) => /Line 2 of/.test(t));
    const during = await read(srv, id);
    assert.equal(during.session.status, 'running');
    assert.equal(during.session.running.turn, 1);

    const joined = (await (await fetch(`${srv.base}/api/agents/sessions/${id}/events`)).text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
    assert.equal(joined[0].type, 'user_prompt', 'the question comes first');
    assert.match(said(joined), /^Line 1 of[\s\S]*Line 30 of/, 'the whole answer, from its start');
    assert.equal(joined.at(-1).type, 'turn_done');

    const after = await read(srv, id);
    assert.equal(after.session.status, 'idle');
    assert.match(after.transcript.find((e) => e.type === 'assistant_text').text, /Line 30 of/);
    const idle = await (await fetch(`${srv.base}/api/agents/sessions/${id}/events`)).text();
    assert.match(idle, /"type":"idle"/);
  });
});

test('Stop ends the turn and keeps what was already said', async () => {
  await withLlm({ chat: ({ n }) => (n === 1 ? slow(200) : 'Yes.') }, async (srv) => {
    const { id } = await start(srv);
    await sendAndLeave(srv, id, 'A long question', (t) => /Line 3 of/.test(t));
    assert.equal((await srv.request('POST', `/api/agents/sessions/${id}/stop`)).json.success, true);
    let now;
    for (let i = 0; i < 40; i++) { now = await read(srv, id); if (now.session.status === 'idle') break; await new Promise((r) => { setTimeout(r, 25); }); }
    assert.equal(now.session.status, 'idle');
    assert.match(now.transcript.find((e) => e.type === 'assistant_text').text, /Line 3 of/);
    assert.ok(now.transcript.some((e) => e.type === 'stopped'));
    assert.equal((await say(srv, id, 'And now?')).at(-1).type, 'turn_done', 'the conversation can go on');
  });
});

test('an agent needs a folder: a conversation that began without one is given it, and never moves to another', async () => {
  await withLlm({ chat: 'Noted.' }, async (srv) => {
    const helper = await addHelper(srv);
    const { id } = await start(srv);
    await say(srv, id, 'It is about ZEBRA');
    const refused = await say(srv, id, 'Do it', { agent: helper });
    assert.deepEqual(refused.filter((e) => e.type === 'agent_error').map((e) => [e.status, e.code]), [[400, 'NO_FOLDER']]);

    const [first, second] = [await addProject(srv, 'first'), await addProject(srv, 'second')];
    const moved = await srv.request('PATCH', `/api/agents/sessions/${id}`, { body: { projectId: first.id } });
    assert.equal(moved.json.session.cwd, first.folderPath);
    assert.match(said(await say(srv, id, 'Do it')), /HELPER saw ZEBRA/);
    const again = await srv.request('PATCH', `/api/agents/sessions/${id}`, { body: { projectId: second.id } });
    assert.equal(again.json.session.projectId, first.id);
  });
});

test('a chat from an earlier version becomes a conversation once, with its messages', async () => {
  await withLlm({ chat: ({ n }) => `Answer ${n}.` }, async (srv, llm) => {
    const project = await addProject(srv);
    const chat = (await srv.request('POST', `/api/projects/${project.id}/chats`, { body: { title: 'Old chat' } })).json.chat;
    const old = { 'x-project-id': project.id, 'x-chat-id': chat.id };
    await events(srv, '/api/chat/stream', { message: 'The project is called ZEBRA' }, { headers: old });
    // How the page of that time carried an agent conversation into a chat.
    await events(srv, '/api/chat/stream', { message: '[Context: the conversation so far with coding agents]\nUser: hi\n\n[Question]\nWhat next?' }, { headers: old });

    const body = { projectId: project.id, fromChat: chat.id };
    const first = await start(srv, body);
    assert.equal((await start(srv, body)).id, first.id, 'asking twice makes one conversation');
    assert.deepEqual([first.title, first.turns, first.fromChat], ['Old chat', 2, chat.id]);
    const { transcript } = await read(srv, first.id);
    assert.deepEqual(transcript.filter((e) => e.text).map((e) => e.text), ['The project is called ZEBRA', 'Answer 1.', 'What next?', 'Answer 2.']);

    await say(srv, first.id, 'Go on');
    assert.match(llm.of('chat').at(-1).text, /ZEBRA/);
    assert.equal((await srv.request('GET', `/api/projects/${project.id}/chats`)).json.chats.length, 1, 'the old chat is left alone');
    await srv.request('DELETE', `/api/agents/sessions/${first.id}`);
    assert.equal((await srv.request('GET', `/api/projects/${project.id}/chats`)).json.chats.length, 0, 'deleting the conversation deletes the old chat too');
  });
});

test('conversations are private to an account, and leave with their project', async () => {
  await withLlm({ chat: 'Hello.' }, async (srv) => {
    const project = await addProject(srv);
    const local = await start(srv, { projectId: project.id });
    const signUp = async (username) => {
      const r = await fetch(`${srv.base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'long-enough-1' }) });
      return { cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
    };
    const [admin, other] = [await signUp('first'), await signUp('second')];
    const theirs = await start(srv, {}, other);
    const listed = async (headers) => (await srv.request('GET', '/api/agents/sessions', { headers })).json.sessions.map((s) => s.id);

    assert.deepEqual(await listed(admin), [local.id], 'the first account keeps what was made before accounts');
    assert.deepEqual(await listed(other), [theirs.id]);
    for (const [method, tail, body] of [['GET', ''], ['PATCH', '', { title: 'mine' }], ['POST', '/stop', {}], ['POST', '/messages', { prompt: 'hi' }], ['GET', '/events'], ['DELETE', '']]) {
      assert.equal((await srv.request(method, `/api/agents/sessions/${local.id}${tail}`, { headers: other, body })).status, 404, `${method} ${tail}`);
      assert.equal((await srv.request(method, `/api/agents/sessions/${theirs.id}${tail}`, { headers: admin, body })).status, 404, `${method} ${tail} the other way round`);
    }
    await srv.request('DELETE', `/api/projects/${project.id}`, { headers: admin });
    assert.deepEqual(await listed(admin), []);
  });
});

// @ts-nocheck: most of this file is code that runs inside the browser page, which tsc cannot resolve.
'use strict';
/* global window, document */

// One conversation on the page, whoever answers. The real app in headless Chrome, with a fake
// model (test/helpers/fake-llm.js) and a coding agent that is a small script
// (test/helpers/fake-agent.js). With no browser installed each test skips with a reason.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { startFakeLlm, llmEnv, events } = require('../helpers/fake-llm');
const { addAgent, letGo } = require('../helpers/fake-agent');
const { wire } = require('../helpers/wire');
const { withApp, skipReason, until } = require('./browser');

const lines = (n) => Array.from({ length: n }, (_, i) => `Line ${i + 1} of a long answer, padded so that one line is one piece.`).join('\n');
const PLAN = JSON.stringify({ tasks: [{ id: 'task-1', agent: 'coding', description: 'Write the parser' }, { id: 'task-2', agent: 'coding', description: 'Write its tests', dependencies: ['task-1'] }] });

/** Run fn in the app with a model that answers from `script`, or skip. */
async function appTest(t, script, fn, opts = {}) {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  const llm = await startFakeLlm(script);
  try { await withApp((app) => fn({ ...app, llm }), { ...opts, env: { ...llmEnv(llm), ...opts.env } }); } finally { await llm.close(); }
}

const ask = async (page, text) => { await page.fill('#chat-input', text); await page.press('#chat-input', 'Enter'); };
const answered = (page) => page.waitForFunction(() => !document.querySelector('#chat-send').classList.contains('stop'), null, { timeout: 20000 });
const pick = async (page, name) => { await page.click('#agent-picker'); await page.click(`.menu button:has-text("${name}")`); };
const reload = async (page) => { await page.reload({ waitUntil: 'load' }); await page.waitForFunction(() => window.__swarmReady === true, null, { timeout: 20000 }); };
const sessions = async (srv) => (await srv.request('GET', '/api/agents/sessions')).json.sessions;
const messages = (page) => page.locator('#messages .msg .bubble, #messages .msg.assistant .body').allInnerTexts();

test('a follow-up knows the earlier messages, and Multi-agent works in the same conversation', async (t) => {
  await appTest(t, {
    chat: ({ text }) => (/What is it called/.test(text) ? 'It is called ZEBRA.' : 'Noted.'),
    planner: PLAN, coding: '```js\nPARSER-CODE\n```', critic: '{"reviews":[]}', aggregator: 'Both parts:\n\n[[part-1]]\n\n[[part-2]]',
  }, async ({ srv, page, llm, errors }) => {
    await ask(page, 'The project is called ZEBRA');
    await answered(page);
    await ask(page, 'What is it called?');
    await answered(page);
    assert.deepEqual(llm.of('chat').at(-1).messages.filter((m) => m.role !== 'system').map((m) => m.content), ['The project is called ZEBRA', 'Noted.', 'What is it called?']);

    await pick(page, 'Multi-agent');
    await ask(page, 'Write the parser; then write its tests');
    await answered(page);
    assert.match(llm.of('planner')[0].text, /ZEBRA/, 'the planner does not know the conversation');
    assert.match(await page.locator('#messages .run > summary').innerText(), /2 parts/);
    const before = await messages(page);
    assert.match(before.at(-1), /Both parts:[\s\S]*PARSER-CODE/);

    // The same after a reload, the card of the run included.
    await reload(page);
    await page.waitForSelector('#messages .run');
    assert.deepEqual(await messages(page), before);
    assert.equal(await page.locator('#chat-list .list-item').count(), 1, 'one task is one conversation');
    assert.equal((await sessions(srv)).length, 1);
    assert.deepEqual(errors, []);
  });
});

test('an answer goes on while the page is closed or has no connection, and is shown whole afterwards', async (t) => {
  await appTest(t, { chat: { text: lines(40), delay: 60 } }, async ({ srv, page, errors }) => {
    const wifi = await wire(Number(new URL(srv.base).port));
    await page.goto(wifi.base);
    await page.waitForFunction(() => window.__swarmReady === true);
    await ask(page, 'A long question');
    await page.waitForSelector('#messages .msg.assistant:has-text("Line 3 of")');
    await reload(page);
    await page.waitForSelector('#messages .msg.assistant:has-text("Line 5 of")');
    assert.equal(await page.locator('#chat-send.stop').count(), 1, 'the page does not say that the answer is still being written');
    assert.match((await messages(page))[1], /^Line 1 of/, 'the beginning is missing');

    wifi.cut();
    await page.waitForSelector('.statusbar:has-text("Connection lost")');
    assert.equal(await page.locator('#chat-send.stop').count(), 0, 'it offers to stop what it cannot reach');
    await until(async () => (await sessions(srv))[0].status === 'idle', 'the answer to be finished without the page', 15000);
    wifi.mend();
    await page.waitForSelector('#messages .msg.assistant:has-text("Line 40 of")');
    await answered(page);
    const shown = await messages(page);
    assert.equal(shown.length, 2, 'the question or the answer is there twice');
    assert.equal(shown[1].match(/Line 7 of/g).length, 1);
    assert.deepEqual(errors, []);
  });
});

test('a coding agent takes over a conversation that has no folder: the page asks for one, once', async (t) => {
  await appTest(t, { chat: 'Noted.' }, async ({ srv, page }) => {
    await addAgent(srv);
    const dir = path.join(srv.home, 'site');
    fs.mkdirSync(dir);
    letGo(dir);
    await reload(page);
    await ask(page, 'It is about ZEBRA');
    await answered(page);
    await pick(page, 'Helper');
    await ask(page, 'Now do it');
    await page.waitForSelector('.modal:visible:has-text("Helper works in a folder")');
    await page.click('.modal:visible button:has-text("Cancel")');
    assert.equal(await page.inputValue('#chat-input'), 'Now do it', 'the message is gone after Cancel');
    assert.equal((await sessions(srv))[0].turns, 1);

    await page.press('#chat-input', 'Enter');
    await page.waitForSelector('.modal:visible .folder-list .list-item');
    await page.fill('.modal:visible input.field', dir);
    await page.press('.modal:visible input.field', 'Enter');
    await page.waitForSelector('#messages .msg.assistant:has-text("FINISHED")');
    await answered(page);
    await page.waitForSelector('#messages .notice.handoff:has-text("Auto → Helper")');
    const [s, ...others] = await sessions(srv);
    assert.deepEqual([others.length, s.turns, s.cwd], [0, 2, fs.realpathSync(dir)]);
    assert.match(await page.innerText('#btn-project'), /site/);

    await ask(page, 'And once more');
    await page.waitForSelector('#messages .msg.assistant:has-text("once more")');
    assert.equal(await page.locator('.modal:visible').count(), 0, 'it asked for the folder again');
  });
});

test('an agent that is not installed: the install command is typed into a terminal, not run', async (t) => {
  const typed = [];
  await appTest(t, {}, async ({ page }) => {
    await pick(page, 'Gemini CLI');
    await page.waitForSelector('.modal:visible:has-text("Install Gemini CLI")');
    assert.equal(await page.innerText('.modal:visible .copy-line'), 'npm install -g @google/gemini-cli');
    await page.click('.modal:visible button:has-text("Open in the terminal")');
    await until(() => typed.length > 0, 'the command in the terminal');
    assert.deepEqual(typed, ['inpm install -g @google/gemini-cli'], 'typed once, and without Enter');
    assert.match(await page.innerText('#agent-picker'), /Auto/, 'an agent that is not there was picked');
  }, {
    before: async (page) => {
      // This Mac may have any of the agents: say that none is installed.
      const none = async (route) => {
        const res = await route.fetch().catch(() => null);
        if (!res) return;   // the test is over
        const d = await res.json();
        for (const a of d.agents) Object.assign(a, { installed: false, ready: false, install: a.install || `npm install -g @google/${a.id}-cli` });
        await route.fulfill({ response: res, json: d });
      };
      await page.route(/\/api\/agents(\?.*)?$/, none);
      await page.route('**/api/terminals**', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(route.request().method() === 'POST' ? { success: true, terminal: { id: 't1', title: 'install' } } : { success: true, backend: { ok: true }, terminals: [] }) }));
      await page.routeWebSocket(/\/ws\/terminal\//, (ws) => {
        ws.onMessage((m) => { if (String(m).startsWith('i')) typed.push(String(m)); });
        setTimeout(() => ws.send('o% '), 50);
      });
    },
  });
});

test('chats from an earlier version are listed, open as conversations and go on', async (t) => {
  await appTest(t, { chat: ({ n }) => `Answer ${n}.` }, async ({ srv, page, makeProject, llm }) => {
    const { id } = await makeProject('old', { 'a.txt': 'x' });
    const { chat } = (await srv.request('POST', `/api/projects/${id}/chats`, { body: { title: 'Old chat' } })).json;
    await events(srv, '/api/chat/stream', { message: 'It is called ZEBRA' }, { headers: { 'x-project-id': id, 'x-chat-id': chat.id } });
    await page.evaluate(async (pid) => {
      const ws = await import('/js/workspace.js');
      await ws.loadProjects();
      await ws.selectProject(pid);
    }, id);
    await page.click('#chat-list .list-item:has-text("Old chat")');
    await page.waitForSelector('#messages .msg.assistant:has-text("Answer 1.")');
    await ask(page, 'What next?');
    await page.waitForSelector('#messages .msg.assistant:has-text("Answer 2.")');
    assert.match(llm.of('chat').at(-1).text, /ZEBRA/);
    assert.equal(await page.locator('#chat-list .list-item').count(), 1, 'the old chat is listed next to its conversation');
  });
});

test('without a key the answer says what is missing, and the question can be asked again', async (t) => {
  if (skipReason()) { t.skip(skipReason()); return; }
  await withApp(async ({ srv, page }) => {
    await ask(page, 'Hello there');
    await page.waitForSelector('#messages .notice.crit button:has-text("Add API key")');
    await answered(page);
    await page.click('#messages .notice.crit button:has-text("Try again")');
    await until(async () => (await sessions(srv))[0].turns === 2, 'the question to be sent again');
    await answered(page);
    assert.deepEqual(await page.locator('#messages .bubble').allInnerTexts(), ['Hello there', 'Hello there']);
    assert.equal((await sessions(srv)).length, 1);
  });
});

test('beside an open file, the lines above and below the conversation do not wrap', async (t) => {
  await appTest(t, { chat: 'Noted.' }, async ({ srv, page, makeProject }) => {
    await addAgent(srv, { name: 'Careful Helper' });
    await reload(page);
    const { id } = await makeProject('shop-api', { 'total.js': 'module.exports = 1;\n' });
    await page.evaluate(async (pid) => { const ws = await import('/js/workspace.js'); await ws.loadProjects(); await ws.selectProject(pid); }, id);
    await ask(page, 'Why does the test for free shipping of an order of exactly one hundred fail?');
    await answered(page);
    await page.waitForSelector('#convo-head .cc-stats');
    await pick(page, 'Careful Helper');
    assert.equal(await page.innerText('#composer-note'), 'Careful Helper works in shop-api');
    /** What is taller than one line, or sticks out of its row. */
    const broken = () => page.evaluate(() => ['#convo-head', '.composer-foot'].flatMap((sel) => {
      const row = document.querySelector(sel);
      return [...row.children].filter((c) => c.offsetHeight > 28 || c.getBoundingClientRect().right > row.getBoundingClientRect().right + 1).map((c) => `${sel}: ${c.innerText}`);
    }));
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 800 });
      assert.deepEqual(await broken(), [], `alone, in a window of ${width}`);
    }
    await page.setViewportSize({ width: 1440, height: 800 });
    assert.match(await page.innerText('#convo-head .cc-stats'), /100 in · 10 out/, 'there is room for the totals');
    await page.evaluate(async () => { await (await import('/js/workspace.js')).openFile('total.js'); });
    await page.waitForSelector('.CodeMirror');
    assert.deepEqual(await broken(), [], 'beside the editor');
  });
});

test('the end of an answer stays in view when the terminal opens or the window changes, unless you scrolled up', async (t) => {
  await appTest(t, { chat: lines(40) }, async ({ page }) => {
    /** Pixels of the conversation above and below what is in view, once the page is drawn. */
    const place = () => page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(window.requestAnimationFrame);
      const m = document.querySelector('#messages');
      return { above: m.scrollTop, below: m.scrollHeight - m.scrollTop - m.clientHeight };
    });
    const atEnd = async (when) => { const { below } = await place(); assert.ok(below < 2, `${when}: ${below} pixels of the answer went out of view`); };
    await ask(page, 'Count to 40');
    await page.waitForSelector('#convo-head .cc-stats');
    await atEnd('answered');
    await page.click('.sidepanel button:has-text("Terminal")');
    await page.waitForSelector('#panel:not([hidden])');
    await atEnd('terminal open');
    await page.setViewportSize({ width: 1440, height: 760 });
    await atEnd('a lower window');

    await page.evaluate(() => document.querySelector('#messages').scrollTo(0, 100));
    assert.equal((await place()).above, 100);
    await page.setViewportSize({ width: 1440, height: 700 });
    assert.equal((await place()).above, 100, 'someone who reads further up is thrown to the end');
  });
});

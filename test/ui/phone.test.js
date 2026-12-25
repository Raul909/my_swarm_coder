// @ts-nocheck: most of this file is code that runs inside the browser page, which tsc cannot resolve.
'use strict';
/* global window, document, history */

// The phone's page (public/mobile/) in a phone-sized headless Chrome: what the Swarm Dispatch app
// shows. A fake model and a coding agent that is a small script answer. With no browser installed
// each test skips with a reason.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { startFakeLlm, llmEnv } = require('../helpers/fake-llm');
const { addAgent, letGo } = require('../helpers/fake-agent');
const { wire } = require('../helpers/wire');
const { withApp, skipReason, until } = require('./browser');

const KEY = 'gsk_aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY';
const lines = (n) => Array.from({ length: n }, (_, i) => `Line ${i + 1} of a long answer, padded so that one line is one piece.`).join('\n');

/** Run fn on the phone's page with a model that answers from `script`, or skip. */
async function phoneTest(t, script, fn, opts = {}) {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  const llm = await startFakeLlm(script);
  try {
    await withApp((app) => fn({ ...app, llm }), { startPath: '/mobile/', waitReady: false, device: 'Pixel 7', ...opts, env: { ...llmEnv(llm), ...opts.env } });
  } finally { await llm.close(); }
}

const connected = (page) => page.waitForFunction(() => document.querySelector('#conn-label').textContent === 'Connected', null, { timeout: 15000 });
const ask = async (page, text) => { await page.fill('#m-input', text); await page.click('#m-send'); };
const answered = (page) => page.waitForFunction(() => !document.querySelector('#m-send').classList.contains('stop'), null, { timeout: 20000 });
const messages = (page, host = '#m-messages') => page.locator(`${host} .msg .bubble, ${host} .msg.assistant .body`).allInnerTexts();
const sessions = async (srv) => (await srv.request('GET', '/api/agents/sessions')).json.sessions;
const tab = (page, name) => page.click(`.m-nav-btn[data-tab="${name}"]`);
/** Run in the computer's page: what the desktop app gives it, with the answers of desktop/swarm_desktop/phone.py. */
const giveBridge = () => {
  window.pywebview = { api: {
    version: async () => ({ version: '0', platform: 'darwin' }),
    phone_status: async () => ({ enabled: true, external: false, port: 51234, addresses: ['http://192.168.1.20:51234/mobile/'], qr: '<svg viewBox="0 0 1 1"></svg>', firewallHelp: 'HELP' }),
    phone_blocked: async () => window.__blocked,
  } };
};

test('a conversation on the phone goes on, and is the same one on the computer', async (t) => {
  await phoneTest(t, { chat: ({ text }) => (/What is it called/.test(text) ? 'It is called ZEBRA.' : 'Noted.') }, async ({ srv, page, context, llm, errors }) => {
    await connected(page);
    await ask(page, 'The project is called ZEBRA');
    await answered(page);
    await ask(page, 'What is it called?');
    await answered(page);
    assert.deepEqual(llm.of('chat').at(-1).messages.filter((m) => m.role !== 'system').map((m) => m.content), ['The project is called ZEBRA', 'Noted.', 'What is it called?']);
    const said = await messages(page);
    assert.deepEqual(said, ['The project is called ZEBRA', 'Noted.', 'What is it called?', 'It is called ZEBRA.']);

    // The computer has it, and goes on with it.
    const computer = await context.newPage();
    await computer.setViewportSize({ width: 1280, height: 800 });
    await computer.goto(`${srv.base}/`);
    await computer.waitForFunction(() => window.__swarmReady === true);
    await computer.waitForSelector('#messages .msg.assistant:has-text("It is called ZEBRA")');
    assert.deepEqual(await messages(computer, '#messages'), said);
    await computer.fill('#chat-input', 'Thanks');
    await computer.press('#chat-input', 'Enter');
    await until(async () => (await sessions(srv))[0].turns === 3, 'the computer\'s message to be answered');

    // The phone shows that as soon as it looks again.
    await tab(page, 'tasks');
    await tab(page, 'chat');
    await page.waitForSelector('#m-messages .msg.user:has-text("Thanks")');
    assert.equal((await sessions(srv)).length, 1);
    assert.deepEqual(errors, []);
  });
});

test('an answer is not lost when the phone goes away: out of reach, or the app closed', async (t) => {
  await phoneTest(t, { chat: { text: lines(40), delay: 60 } }, async ({ srv, page, errors }) => {
    const wifi = await wire(Number(new URL(srv.base).port));
    await page.goto(`${wifi.base}mobile/`);
    await connected(page);
    await ask(page, 'A long question');
    await page.waitForSelector('#m-messages .msg.assistant:has-text("Line 3 of")');
    // Android closed the app: opened again, it is back in the conversation, still being answered.
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#m-messages .msg.assistant:has-text("Line 5 of")');
    assert.equal(await page.locator('#m-send.stop').count(), 1, 'the page does not say that the answer is still being written');

    wifi.cut();
    await page.waitForFunction(() => /Reconnecting|Can't reach/.test(document.querySelector('#conn-label').textContent));
    assert.equal(await page.locator('#m-send.stop').count(), 0, 'it offers to stop what it cannot reach');
    await until(async () => (await sessions(srv))[0].status === 'idle', 'the answer to be finished without the phone', 15000);
    wifi.mend();
    await page.waitForSelector('#m-messages .msg.assistant:has-text("Line 40 of")', { timeout: 20000 });
    await answered(page);
    await connected(page);
    const shown = await messages(page);
    assert.equal(shown.length, 2, 'the question or the answer is there twice');
    assert.match(shown[1], /^Line 1 of/);
    assert.equal(shown[1].match(/Line 7 of/g).length, 1);
    assert.deepEqual(errors, []);
  });
});

test('a message that cannot be sent stays in the box, and can be sent when the computer answers again', async (t) => {
  await phoneTest(t, { chat: 'Noted.' }, async ({ srv, page }) => {
    const wifi = await wire(Number(new URL(srv.base).port));
    await page.goto(`${wifi.base}mobile/`);
    await connected(page);
    await ask(page, 'First');
    await answered(page);
    wifi.cut();
    await ask(page, 'And then?');
    await page.waitForSelector('.toast:has-text("the message was not sent")');
    assert.equal(await page.inputValue('#m-input'), 'And then?');
    assert.equal(await page.isDisabled('#m-send'), true, 'it can be pressed, and does nothing');
    assert.equal(await page.locator('#m-send.stop').count(), 0, 'it offers to stop a message that was not sent');
    wifi.mend();
    await page.waitForFunction(() => !document.querySelector('#m-send').disabled, null, { timeout: 20000 });
    await page.click('#m-send');
    await page.waitForFunction(() => document.querySelectorAll('#m-messages .msg.assistant .body').length === 2);
    assert.deepEqual(await messages(page), ['First', 'Noted.', 'And then?', 'Noted.']);

    // The first message of a new conversation as well.
    await page.click('#m-new');
    wifi.cut();
    await ask(page, 'Something else');
    await page.waitForSelector('.toast:has-text("Swarm could not be reached.")');
    assert.equal(await page.inputValue('#m-input'), 'Something else');
    await page.waitForFunction(() => /Can't reach/.test(document.querySelector('#conn-label').textContent), null, { timeout: 3000 });
    wifi.mend();
    await connected(page);
    await page.click('#m-send');
    await answered(page);
    assert.deepEqual(await messages(page), ['Something else', 'Noted.']);
  });
});

test('Back leads from the other tabs to the chat, also after the page was loaded again', async (t) => {
  await phoneTest(t, {}, async ({ page, errors }) => {
    await connected(page);
    const open = () => page.locator('.m-view.visible').getAttribute('id');
    const before = await page.evaluate(() => history.length);
    await tab(page, 'tasks');
    assert.equal(await open(), 'm-tasks-panel');
    assert.equal(await page.isVisible('#m-input-bar'), false, 'the message box is in the way of the list');
    await tab(page, 'settings');
    await page.waitForSelector('#m-server-url');
    await page.goBack();
    assert.equal(await open(), 'm-messages', 'Back from Settings does not lead to the chat');
    await tab(page, 'settings');
    await page.reload({ waitUntil: 'load' });
    assert.equal(await open(), 'm-settings-panel');
    await tab(page, 'chat');
    await page.waitForSelector('#m-messages.visible');
    await tab(page, 'tasks');
    assert.equal(await page.evaluate(() => history.length), before + 1, 'every tab adds a step that Back has to go through');
    assert.deepEqual(errors, []);
  });
});

test('a coding agent works in the folder chosen on the phone, and can be stopped', async (t) => {
  await phoneTest(t, { chat: 'Noted.' }, async ({ srv, page, makeProject, errors }) => {
    await makeProject('other', {});
    const { dir } = await makeProject('site', {});
    await addAgent(srv);
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#m-agent option:has-text("Helper")', { state: 'attached' });
    assert.equal(await page.isVisible('#m-permission'), false, 'Auto has no rights to choose');
    await page.selectOption('#m-agent', { label: 'Helper' });
    await page.selectOption('#m-permission', 'plan');

    await ask(page, 'Do it');
    await page.waitForSelector('.modal:visible:has-text("Helper works in a folder")');
    await page.click('.modal:visible button:has-text("Cancel")');
    assert.equal(await page.inputValue('#m-input'), 'Do it', 'the message is gone after Cancel');
    assert.equal((await sessions(srv)).length, 0);
    await page.click('#m-send');
    await page.click('.modal:visible .m-folders button:has-text("site")');
    await page.waitForSelector('#m-messages .msg.assistant:has-text("Working on: Do it")');
    const [s] = await sessions(srv);
    assert.deepEqual([s.cwd, s.permission, s.status, s.title], [fs.realpathSync(dir), 'plan', 'running', 'Do it']);
    assert.equal(await page.isDisabled('#m-folder'), true, 'a conversation cannot move to another folder');

    // It is in the list while the phone shows something else, and Stop ends it.
    await page.click('#m-new');
    assert.equal(await page.inputValue('#m-agent') === 'auto', false, 'the choice for the next task is forgotten');
    await tab(page, 'tasks');
    await page.waitForSelector('.m-task:has-text("Do it") .m-task-status.running');
    assert.equal(await page.innerText('#m-count'), '1');
    await page.click('.m-task:has-text("Do it")');
    await page.click('#m-send.stop');
    await page.waitForSelector('#m-messages .notice:has-text("Stopped.")');
    await answered(page);

    // Then it is told to go on, and finishes.
    letGo(dir);
    await ask(page, 'Go on');
    await page.waitForSelector('#m-messages .msg.assistant:has-text("FINISHED")');
    await answered(page);
    await tab(page, 'tasks');
    await page.waitForSelector('.m-task .m-task-status.done');
    assert.deepEqual(errors, []);
  });
});

test('an API key pasted on the phone is neither sent nor kept', async (t) => {
  await phoneTest(t, {}, async ({ srv, page, llm }) => {
    await connected(page);
    /** @type {string[]} */ const posted = [];
    page.on('request', (r) => { if (r.method() === 'POST' && (r.postData() || '').includes(KEY)) posted.push(new URL(r.url()).pathname); });
    await ask(page, `use ${KEY} please`);
    await page.waitForSelector('.modal:visible:has-text("This looks like an API key")');
    await page.click('.modal:visible button:has-text("Edit message")');
    assert.equal(await page.inputValue('#m-input'), `use ${KEY} please`);
    assert.deepEqual(posted, ['/api/keys/detect'], 'the key went somewhere else than the check');
    assert.equal((await sessions(srv)).length, 0, 'the conversation was made, with the key in its title');
    assert.equal(llm.seen.length, 0);
    assert.equal(await page.evaluate((key) => JSON.stringify(localStorage).includes(key), KEY), false);
  });
});

test('from another device the page asks to sign in, says what is wrong, and signs out again', async (t) => {
  await phoneTest(t, { chat: 'Noted.' }, async ({ srv, page }) => {
    assert.equal((await srv.request('POST', '/api/auth/register', { body: { username: 'phone', password: 'phone-pass-12345' } })).status, 200);
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.auth-card');
    assert.equal(await page.evaluate(() => { document.querySelector('#m-input').focus(); return document.activeElement.id; }), '', 'the page behind the sign-in can be reached');
    await page.fill('input[name=u]', 'phone');
    await page.fill('input[name=p]', 'wrong-password');
    await page.click('.auth-card button');
    await page.waitForFunction(() => document.querySelector('.form-error').textContent.length > 5);
    await page.fill('input[name=p]', 'phone-pass-12345');
    await page.click('.auth-card button');
    await connected(page);
    assert.equal(await page.locator('.auth-screen').count(), 0);
    await ask(page, 'Hello');
    await answered(page);
    await tab(page, 'settings');
    await page.waitForSelector('.m-row:has-text("Signed in as"):has-text("phone")');
    await page.click('button:has-text("Sign out")');
    await page.waitForSelector('input[name=u]');
  }, { env: { SWARM_REQUIRE_LOGIN: '1' } });
});

test('without a key or an agent the page says what is missing and where to add it', async (t) => {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  await withApp(async ({ srv, page }) => {
    await connected(page);
    // An agent that is installed on this machine may show up; the sentence is about none at all.
    const agents = (await srv.request('GET', '/api/agents?quick=1')).json.agents.filter((a) => a.installed && a.ready);
    if (!agents.length) await page.waitForSelector('.welcome:has-text("Nobody can answer yet")');
    await page.selectOption('#m-agent', 'auto');
    await ask(page, 'Hello');
    await page.waitForSelector('#m-messages .notice.crit:has-text("API key")');
    await answered(page);
    await tab(page, 'tasks');
    await page.waitForSelector('.m-task-status.failed:has-text("Failed")');
  }, { startPath: '/mobile/', waitReady: false, device: 'Pixel 7' });
});

test('on the computer, Settings → Phone shows the address, and whether a phone gets through', async (t) => {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  let otherDeviceAt = 0;
  await withApp(async ({ page, errors }) => {
    await page.evaluate(() => window.swarmDesktop.settings('phone'));
    await page.waitForSelector('.phone-card .qr svg');
    assert.equal(await page.innerText('.phone-addr'), 'http://192.168.1.20:51234/mobile/');
    await page.waitForSelector('.phone-card .notice.warn:has-text("firewall on this Mac is keeping phones out. HELP")');
    await page.evaluate(() => { window.__blocked = false; });
    await page.waitForSelector('.phone-card .notice:has-text("Waiting for a phone")', { timeout: 6000 });
    otherDeviceAt = Date.now();
    await page.waitForSelector('.phone-card .notice.good:has-text("A phone reached this computer just now.")', { timeout: 6000 });

    // Nobody asks any more once something else is on screen, until this is on screen again.
    await page.click('.nav-item[data-page="chat"]');
    await page.waitForTimeout(3500);
    const asked = await page.evaluate(() => window.__asked);
    await page.waitForTimeout(3500);
    assert.equal(await page.evaluate(() => window.__asked), asked, 'the page goes on asking');
    await page.click('.nav-item[data-page="settings"]');
    await page.waitForSelector('.phone-card .notice.good');
    assert.ok(await page.evaluate(() => window.__asked) > asked);
    assert.deepEqual(errors, []);
  }, {
    before: async (page) => {
      await page.addInitScript(() => { window.__blocked = true; window.__asked = 0; });
      await page.addInitScript(giveBridge);
      await page.route('**/api/auth/status', async (route) => {
        const answer = await (await route.fetch()).json();
        assert.equal(answer.otherDeviceAt, 0, 'the browser on this computer counts as another device');
        await page.evaluate(() => { window.__asked += 1; }).catch(() => {});
        await route.fulfill({ json: { ...answer, otherDeviceAt } });
      });
    },
  });
});

test('Settings → Phone fills in when the app is slow to start and gives the page its functions late', async (t) => {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  await withApp(async ({ page }) => {
    await page.evaluate(() => window.swarmDesktop.settings('phone'));
    await page.waitForSelector('.settings-body :text("set up in the desktop app")');   // it looks like a browser so far
    await page.evaluate(giveBridge);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('pywebviewready')));
    await page.waitForSelector('.phone-addr:has-text("http://192.168.1.20:51234/mobile/")', { timeout: 5000 });
  });
});

test('in the app a link is copied, because it has nowhere to open, and code can be copied without https', async (t) => {
  await phoneTest(t, { chat: 'See [the page](https://example.com/a?b=1).\n\n```js\nlet a = 1;\n```' }, async ({ page, blocked }) => {
    await connected(page);
    await ask(page, 'A link');
    await answered(page);
    await page.click('#m-messages a');
    await page.waitForSelector('.toast:has-text("Link copied")');
    await page.click('[title="Copy code"]');
    assert.deepEqual(await page.evaluate(() => window.__copied.map((s) => s.trim())), ['https://example.com/a?b=1', 'let a = 1;']);
    assert.match(page.url(), /\/mobile\/$/);
    assert.deepEqual(blocked, []);
  }, {
    before: async (page) => {
      // A page on http://192.168.x.y has no navigator.clipboard. The real clipboard of this machine is left alone.
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'userAgent', { value: `${navigator.userAgent.replace(')', '; wv)')}` });
        Object.defineProperty(navigator, 'clipboard', { value: undefined });
        window.__copied = [];
        document.execCommand = () => { window.__copied.push(document.activeElement.value); return true; };
      });
    },
  });
});

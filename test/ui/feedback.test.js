// @ts-nocheck: most of this file is code that runs inside the browser page (page.evaluate), which tsc cannot resolve.
'use strict';
/* global document */

// Opening folders, files that change outside Swarm, and a newcomer's first minutes, in the real
// app in headless Chrome. No key is real and nothing leaves this computer (test/ui/browser.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { withApp, skipReason, until } = require('./browser');

const why = skipReason();
const ui = (name, fn, opts) => test(name, { skip: why }, () => withApp(fn, opts));
const KEY = 'gsk_aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY';

const editor = (page) => page.evaluate(() => document.querySelector('.CodeMirror').CodeMirror.getValue());
const type = (page, text) => page.evaluate((t) => document.querySelector('.CodeMirror').CodeMirror.replaceRange(t, { line: 0, ch: 0 }), text);
const openIn = async (page, id, file) => {
  await page.evaluate(async ([pid, rel]) => {
    const ws = await import('/js/workspace.js');
    await ws.loadProjects();
    await ws.selectProject(pid);
    if (rel) await ws.openFile(rel);
  }, [id, file]);
  if (file) await page.waitForSelector('.CodeMirror');
};
let later = 0;
/** Write a file as another program would: new text and a different time. */
function writeOutside(file, text) {
  fs.writeFileSync(file, text);
  const when = new Date(Date.now() + 60000 * ++later);
  fs.utimesSync(file, when, when);
}

ui('a file with Windows line endings keeps them after an edit', async ({ page, makeProject }) => {
  const { id, dir } = await makeProject('crlf', { 'win.txt': 'one\r\ntwo\r\n', 'unix.txt': 'one\ntwo\n' });
  await openIn(page, id, 'win.txt');
  await type(page, 'X');
  await page.click('#btn-save-file');
  await until(() => fs.readFileSync(path.join(dir, 'win.txt'), 'utf8') === 'Xone\r\ntwo\r\n', 'the saved file with CRLF');
  await page.evaluate(async () => (await import('/js/workspace.js')).openFile('unix.txt'));
  await until(async () => (await editor(page)) === 'one\ntwo\n', 'the second file');
  await type(page, 'X');
  await page.click('#btn-save-file');
  await until(() => fs.readFileSync(path.join(dir, 'unix.txt'), 'utf8') === 'Xone\ntwo\n', 'the saved file with LF');
});

ui('files made or changed outside Swarm show up, and unsaved typing is never replaced', async ({ page, makeProject }) => {
  const { id, dir } = await makeProject('live', { 'a.txt': 'first' });
  await openIn(page, id, 'a.txt');
  await page.click('.nav-item[data-page="files"]');
  fs.mkdirSync(path.join(dir, 'made'));
  fs.writeFileSync(path.join(dir, 'made-outside.js'), '1');
  await page.waitForSelector('#file-tree .tree-row[data-path="made-outside.js"]');
  writeOutside(path.join(dir, 'a.txt'), 'changed outside');
  await until(async () => (await editor(page)) === 'changed outside', 'the open file to follow the disk', 12000);
  await type(page, 'MINE ');
  writeOutside(path.join(dir, 'a.txt'), 'changed again');
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(await editor(page), 'MINE changed outside');
});

ui('opening the same folder again does not make a second project', async ({ page, makeProject }) => {
  const { dir } = await makeProject('one', { 'a.js': 'let a = 1;' });
  for (let i = 0; i < 2; i++) await page.evaluate(async (d) => (await import('/js/workspace.js')).addProject(d), dir);
  assert.equal(await page.evaluate(async () => (await import('/js/api.js')).state.projects.length), 1);
});

// What Windows and Linux browsers get: the server has no folder dialog there.
const noSystemDialog = (page) => page.route('**/api/system/pick-folder', (r) => r.fulfill({ status: 501, contentType: 'application/json', body: '{"success":false,"error":"none here","code":"UNSUPPORTED"}' }));
const BOX = '.modal[aria-label="Open folder"]';

ui('a folder can be found by clicking, and a wrong path is explained', async ({ page, srv }) => {
  const dir = path.join(srv.home, 'code', 'my-app');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.js'), 'let a = 1;');
  await page.evaluate(() => { import('/js/workspace.js').then((w) => w.openFolder()); });
  await page.click(`${BOX} .list-item:has-text("code")`);
  await page.click(`${BOX} .list-item:has-text("my-app")`);
  await page.waitForFunction((b) => document.querySelector(`${b} input`).value.endsWith('my-app'), BOX);
  await page.fill(`${BOX} input`, path.join(srv.home, 'nope'));
  await page.click(`${BOX} .primary`);
  await page.waitForSelector(`${BOX} .hint:has-text("Folder not found")`);
  await page.fill(`${BOX} input`, dir);
  await page.click(`${BOX} .primary`);
  await page.waitForSelector(BOX, { state: 'detached' });
  await page.waitForFunction(async () => ((await import('/js/api.js')).activeProject() || {}).name === 'my-app');
}, { before: noSystemDialog });

ui('Cancel in the system folder dialog opens nothing else', async ({ page }) => {
  await page.evaluate(async () => (await import('/js/workspace.js')).openFolder());
  assert.equal(await page.locator(BOX).count(), 0);
}, { before: (page) => page.route('**/api/system/pick-folder', (r) => r.fulfill({ contentType: 'application/json', body: '{"success":true,"cancelled":true,"folderPath":null}' })) });

ui('an API key typed into the chat is stopped and put in the box it belongs in', async ({ page }) => {
  const sent = [];
  page.on('request', (r) => { if (r.method() === 'POST' && !r.url().endsWith('/api/keys/detect')) sent.push(`${r.url()} ${r.postData() || ''}`); });
  const ask = '.modal[aria-label="This looks like an API key"]';
  await page.fill('#chat-input', `here is my key ${KEY}`);
  await page.press('#chat-input', 'Enter');
  await page.click(`${ask} button:has-text("Edit message")`);
  assert.equal(await page.inputValue('#chat-input'), `here is my key ${KEY}`, 'the message is still there to edit');
  await page.press('#chat-input', 'Enter');
  await page.click(`${ask} button:has-text("Add it under Settings")`);
  await page.waitForFunction((k) => document.activeElement.getAttribute('aria-label') === 'Groq API key' && document.activeElement.value === k, KEY);
  assert.equal(await page.inputValue('#chat-input'), 'here is my key', 'the key is gone from the message');
  assert.equal(await page.locator('#messages .msg').count(), 0);
  assert.deepEqual(sent.filter((s) => s.includes(KEY)), [], 'the key was not sent as a message');
});

ui('with no key, the first message leads to the Groq box and its free key', async ({ page }) => {
  await page.fill('#chat-input', 'What is a string?');
  await page.press('#chat-input', 'Enter');
  await page.click('.notice.crit button:has-text("Add API key")');
  await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === 'Groq API key');
  const link = page.locator('.prov-card.wanted .sub a');
  assert.equal(await link.innerText(), 'Get a free Groq key');
  assert.match(await link.getAttribute('href'), /^https:\/\/console\.groq\.com\//);
});

ui('the choices under the message box explain themselves, and the first prompts suit the moment', async ({ page, makeProject }) => {
  assert.match(await page.getAttribute('#agent-picker', 'title'), /^Auto: Swarm chooses an AI model/);
  assert.match(await page.getAttribute('#model-select', 'title'), /^Best model for the task: /);
  await page.click('#agent-picker');
  assert.match(await page.getAttribute('.menu button:has-text("Multi-agent")', 'title'), /Several models work on one request/);
  await page.keyboard.press('Escape');
  assert.ok(!/project/i.test(await page.locator('.prompt-list').innerText()), 'no project prompts without a project');
  const { id } = await makeProject('app', { 'a.js': 'let a = 1;' });
  await openIn(page, id);
  await page.waitForSelector('.prompt-list button:has-text("What does this project do?")');
});

// @ts-nocheck: most of this file is code that runs inside the browser page (page.evaluate), which tsc cannot resolve.
'use strict';
/* global window, document */

// Slice S8: web UI data loss. One test per confirmed bug id.
// These drive the real app (served by test/helpers/server.js on 127.0.0.1) in headless Chrome.
// With no browser installed each test skips with a reason instead of failing. Agent turns and
// terminals are played by page.route / page.routeWebSocket fakes: no coding agent, no login, no key.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixed } = require('../helpers/bug');
const { withApp, skipReason, until, gate } = require('./browser');

/** Run fn in a browser app, or skip. @param {import('node:test').TestContext} t */
function browserTest(t) {
  const why = skipReason();
  if (why) t.skip(why);
  return !why;
}

/** @param {import('playwright').Page} page */
const tabDirty = (page, id) => page.evaluate(async (tid) => {
  const { allTabs } = await import('/js/layout.js');
  const tab = allTabs().find((x) => x.id === tid);
  return tab ? !!tab.dirty : null;
}, id);

/** @param {import('playwright').Page} page */
const editorValue = (page) => page.evaluate(() => /** @type {any} */ (document.querySelector('.CodeMirror')).CodeMirror.getValue());

/** Open a project and a file in the editor, the way the sidebar does. */
async function openInEditor(page, projectId, rel) {
  await page.evaluate(async ([pid, file]) => {
    const ws = await import('/js/workspace.js');
    await ws.loadProjects();
    await ws.selectProject(pid);
    await ws.openFile(file);
  }, [projectId, rel]);
  await page.waitForSelector('.CodeMirror');
}

/** Make the file look edited by someone else: new text and a clearly different mtime. */
function editOnDisk(file, text) {
  fs.writeFileSync(file, text);
  const when = new Date(Date.now() + 60000);
  fs.utimesSync(file, when, when);
}

// ── V-04, V-43: no project needed ────────────────────────────────────────────

fixed('V-04', 'a broken swarm_dispatched value in localStorage does not kill the phone page', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, errors }) => {
    for (const bad of ['{', 'null', '"text"', '[null, 3]']) {
      await page.evaluate((v) => localStorage.setItem('swarm_dispatched', v), bad);
      errors.length = 0;
      await page.reload({ waitUntil: 'load' });
      await page.click('.m-nav-btn[data-tab="tasks"]');
      assert.equal(await page.locator('#m-tasks-panel.visible').count(), 1, `Tasks tab opens with swarm_dispatched=${bad}`);
      assert.deepEqual(errors, [], `page error with swarm_dispatched=${bad}`);
    }
  }, { startPath: '/mobile/', waitReady: false });
});

fixed('V-43', 'a remote image in a model reply is not loaded until the user asks', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, context, blocked }) => {
    // Pages other than the app (the new tab) get a stub answer here; the app page keeps its own route.
    /** @type {string[]} */ const elsewhere = [];
    await context.route('**/*', (route) => {
      elsewhere.push(route.request().url());
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'stub' });
    });
    const found = await page.evaluate(async () => {
      const { renderMarkdown } = await import('/js/ui.js');
      const frag = renderMarkdown('![pixel](https://img.example.invalid/p.png?leak=1)\n\n![inline](data:image/png;base64,iVBORw0KGgo=)\n\n<picture><source srcset="https://img.example.invalid/s.png"><img src="//img.example.invalid/q.png"></picture>');
      const host = document.createElement('div');
      host.id = 'md-test';
      // On screen and on top, so the click below is a real user click (the app body does not scroll).
      Object.assign(host.style, { position: 'fixed', top: '0', left: '0', zIndex: '99999', background: '#fff' });
      host.append(frag);
      document.body.append(host);
      return {
        remoteImgs: [...host.querySelectorAll('img')].filter((i) => /example\.invalid/.test(i.getAttribute('src') || '')).length,
        sources: host.querySelectorAll('source').length,
        placeholders: host.querySelectorAll('.img-blocked').length,
        dataImgs: [...host.querySelectorAll('img')].filter((i) => (i.getAttribute('src') || '').startsWith('data:image/')).length,
      };
    });
    await page.waitForTimeout(400);
    assert.deepEqual(blocked.filter((u) => u.includes('example.invalid')), [], 'the browser asked for a remote image on render');
    assert.equal(found.remoteImgs, 0, 'a remote <img src> is still in the DOM');
    assert.equal(found.sources, 0, 'a <source srcset> is still in the DOM');
    assert.equal(found.placeholders, 2, 'each remote image has a click-to-load placeholder');
    assert.equal(found.dataImgs, 1, 'an inline data: image still renders');
    // The page CSP (img-src 'self' data: blob:) never lets the app page fetch it. Clicking the
    // placeholder opens the image in a new tab instead; the app page itself still asks nothing.
    const opened = context.waitForEvent('page');
    await page.click('#md-test .img-blocked');
    const tab = await opened;
    await until(() => tab.url() === 'https://img.example.invalid/p.png?leak=1', 'the new tab to open at the image URL');
    assert.equal(await tab.evaluate(() => window.opener), null, 'the new tab can reach the app through window.opener');
    assert.ok(elsewhere.some((u) => u.startsWith('https://img.example.invalid/p.png')), 'the new tab asked for the image');
    await page.waitForTimeout(200);
    assert.deepEqual(blocked.filter((u) => u.includes('example.invalid')), [], 'the app page asked for a remote image');
    assert.equal(await page.locator('#md-test img[src*="example.invalid"]').count(), 0, 'a remote <img> was put in the app page');
  });
});

test('keys page: a key the health check could not test, and a skipped provider, read "not checked"', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page }) => {
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    await page.route('**/api/keys', (route) => json(route, {
      success: true,
      providers: [{ id: 'groq', name: 'Groq', pasteable: true }, { id: 'cohere', name: 'Cohere', pasteable: true }],
      accounts: { groq: [{ id: 'k1', masked: 'gsk_…0001', status: 'ready', source: 'environment' }] },
    }));
    await page.route('**/api/keys/health', (route) => json(route, {
      success: true, count: 1,
      keys: [{ provider: 'groq', id: 'k1', status: 'unchecked', message: 'Not checked: this provider has no free key check', latencyMs: 0 }],
      skipped: [{ provider: 'cohere', reason: 'no key configured' }],
    }));
    await page.evaluate(async () => {
      let view = document.querySelector('#view-keys');
      if (!view) { view = document.createElement('div'); view.id = 'view-keys'; document.body.append(view); }
      const actions = document.createElement('div');
      actions.id = 'keys-test-actions';
      for (const el of [view, actions]) Object.assign(/** @type {HTMLElement} */ (el).style, { position: 'fixed', zIndex: '99999', background: '#fff' });
      Object.assign(actions.style, { top: '0', right: '0' });
      document.body.append(actions);
      (await import('/js/keys.js')).paintKeys(actions);
    });
    await page.waitForSelector('#view-keys .key-row');
    await page.click('#keys-test-actions button');
    await page.waitForSelector('#view-keys .key-row .badge:has-text("not checked")');
    const seen = await page.evaluate(() => ({
      badges: [...document.querySelectorAll('#view-keys .key-row .badge')].map((b) => (b.textContent || '').trim()),
      cards: [...document.querySelectorAll('#view-keys .prov-card .head')].map((c) => (c.textContent || '').trim()),
      toasts: [...document.querySelectorAll('.toast')].map((x) => (x.textContent || '').trim()),
    }));
    assert.ok(!seen.badges.some((b) => /^(ready|ok|rejected)/.test(b)), `an unchecked key was shown as ${seen.badges.join(', ')}`);
    assert.ok(seen.cards.some((c) => c.startsWith('Cohere') && c.includes('not checked')), `the skipped provider is not marked: ${seen.cards.join(' | ')}`);
    assert.ok(seen.toasts.some((x) => x.includes('1 key not checked')), `the toast does not say what was not checked: ${seen.toasts.join(' | ')}`);
    assert.ok(!seen.toasts.some((x) => /All 1 keys answered/.test(x)), 'the toast counts an unchecked key as answered');
  });
});

// ── V-15, V-16: the editor ───────────────────────────────────────────────────

fixed('V-15', 'saving a file that changed on disk answers 409 and offers a reload', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, makeProject }) => {
    const { id, dir } = await makeProject('p15', { 'a.txt': 'original' });
    const file = path.join(dir, 'a.txt');
    await openInEditor(page, id, 'a.txt');
    editOnDisk(file, 'written by the agent');
    await page.evaluate(() => /** @type {any} */ (document.querySelector('.CodeMirror')).CodeMirror.setValue('my edit'));
    await page.click('#btn-save-file');
    await page.waitForSelector('.modal[aria-label="File changed on disk"]');
    assert.equal(fs.readFileSync(file, 'utf8'), 'written by the agent', 'the save overwrote the newer file');
    assert.equal(await tabDirty(page, 'file:a.txt'), true, 'a refused save must stay unsaved');
    // Reload from disk: the buffer takes the agent's text and is clean.
    await page.click('.modal button:has-text("Reload from disk")');
    await until(async () => (await editorValue(page)) === 'written by the agent', 'the editor to reload');
    assert.equal(await tabDirty(page, 'file:a.txt'), false);
    assert.equal(await page.locator('.modal[aria-label="File changed on disk"]').count(), 0);
  });
  await overwriteAfterConflict();
});

/** Second half of V-15: Keep editing saves nothing; Overwrite saves the buffer. */
async function overwriteAfterConflict() {
  await withApp(async ({ page, makeProject }) => {
    const { id, dir } = await makeProject('p15b', { 'a.txt': 'original' });
    const file = path.join(dir, 'a.txt');
    await openInEditor(page, id, 'a.txt');
    editOnDisk(file, 'agent version');
    await page.evaluate(() => /** @type {any} */ (document.querySelector('.CodeMirror')).CodeMirror.setValue('my edit'));
    await page.click('#btn-save-file');
    await page.waitForSelector('.modal[aria-label="File changed on disk"]');
    await page.click('.modal button:has-text("Keep editing")');
    assert.equal(fs.readFileSync(file, 'utf8'), 'agent version');
    assert.equal(await tabDirty(page, 'file:a.txt'), true);
    await page.click('#btn-save-file');
    await page.waitForSelector('.modal[aria-label="File changed on disk"]');
    await page.click('.modal button:has-text("Overwrite")');
    await until(() => fs.readFileSync(file, 'utf8') === 'my edit', 'the overwrite to reach the disk');
    await until(async () => (await tabDirty(page, 'file:a.txt')) === false, 'the tab to turn clean');
  });
}

fixed('V-16', 'text typed during a save is not marked saved', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, makeProject }) => {
    const { id, dir } = await makeProject('p16', { 'a.txt': 'start' });
    const file = path.join(dir, 'a.txt');
    await openInEditor(page, id, 'a.txt');
    const held = gate();
    const release = gate();
    await page.route('**/api/projects/*/file', async (route) => {
      if (route.request().method() === 'PUT') { held.resolve(); await release.promise; }
      await route.continue();
    });
    await page.evaluate(() => /** @type {any} */ (document.querySelector('.CodeMirror')).CodeMirror.setValue('first'));
    await page.click('#btn-save-file');
    await held.promise;
    // The save is in flight. Type more.
    await page.evaluate(() => { const cm = /** @type {any} */ (document.querySelector('.CodeMirror')).CodeMirror; cm.replaceRange(' + typed during the save', { line: 0, ch: 5 }); });
    release.resolve();
    await until(() => fs.readFileSync(file, 'utf8') === 'first', 'the save to land');
    await page.waitForTimeout(300);
    assert.equal(await tabDirty(page, 'file:a.txt'), true, 'text typed during the save was marked saved');
    assert.equal(await editorValue(page), 'first + typed during the save');
  });
});

// ── V-17, V-47, V-42, C-12: the agent panel ──────────────────────────────────

/**
 * A fake agent backend. The turn stays open until finishTurn() is called.
 * @param {import('playwright').Page} page
 * @param {{ sessionModel?: string }} [o]
 */
async function mockAgents(page, o = {}) {
  const log = { stops: /** @type {string[]} */ ([]), messages: 0, patches: 0, patchStatus: 200 };
  const turnOpen = gate();
  const finish = gate();
  const sessionOf = (projectId) => ({ id: 'sess-A', agent: 'fake', projectId, cwd: '/tmp/fake-project', title: 'do it', model: o.sessionModel || '', permission: 'edit', totals: {}, skills: [] });
  await page.route('**/api/agents**', async (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === '/api/agents') return json({ success: true, agents: [{ id: 'fake', name: 'Fake', installed: true, ready: true, models: [], defaultModel: '' }] });
    if (pathname === '/api/agents/sessions' && req.method() === 'GET') return json({ success: true, sessions: [] });
    if (pathname === '/api/agents/sessions' && req.method() === 'POST') return json({ success: true, session: sessionOf(req.postDataJSON().projectId) });
    if (pathname === '/api/agents/sessions/sess-A' && req.method() === 'PATCH') {
      log.patches += 1;
      if (log.patchStatus !== 200) return json({ success: false, error: 'disk full' }, log.patchStatus);
      return json({ success: true, session: { ...sessionOf('x'), ...req.postDataJSON() } });
    }
    if (pathname === '/api/agents/sessions/sess-A/stop') { log.stops.push('sess-A'); return json({ success: true }); }
    if (pathname === '/api/agents/sessions/sess-A/messages') {
      log.messages += 1;
      turnOpen.resolve();
      await finish.promise;
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'turn_done', session: { id: 'sess-A', title: 'do it', agent: 'fake' } })}\n\n` });
    }
    return route.fallback();
  });
  return { log, turnOpen, finishTurn: finish.resolve };
}

/** Select the fake agent in a project and start a turn without waiting for it. */
async function startTurn(page, projectId, text = 'go') {
  await page.evaluate(async ([pid, prompt]) => {
    const ws = await import('/js/workspace.js');
    const ag = await import('/js/agents.js');
    await ws.loadProjects();
    await ws.selectProject(pid);
    await ag.loadAgents();
    ag.selectAgent('fake');
    /** @type {any} */ (window).__turn = ag.sendToAgent(prompt);
  }, [projectId, text]);
}

fixed('V-17', 'Stop after switching away from the running conversation stops that turn', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, makeProject }) => {
    const fake = await mockAgents(page);
    const { id } = await makeProject('p17', { 'a.txt': 'x' });
    await startTurn(page, id);
    await fake.turnOpen.promise;
    // What a project switch does to the view: the conversation on screen is closed.
    await page.evaluate(async () => { (await import('/js/agents.js')).closeAgentSession(); });
    await page.evaluate(async () => { await (await import('/js/agents.js')).stopAgent(); });
    assert.deepEqual(fake.log.stops, ['sess-A'], 'Stop did not reach the running session');
    fake.finishTurn();
    await page.evaluate(() => /** @type {any} */ (window).__turn);
  });
});

fixed('V-47', 'the running session id is kept apart from the current one: a finished turn does not bring a closed session back', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, makeProject }) => {
    const fake = await mockAgents(page);
    const { id } = await makeProject('p47', { 'a.txt': 'x' });
    await startTurn(page, id);
    await fake.turnOpen.promise;
    await page.evaluate(async () => { (await import('/js/agents.js')).closeAgentSession(); });
    fake.finishTurn();
    await page.evaluate(() => /** @type {any} */ (window).__turn);
    const after = await page.evaluate(async () => {
      const ag = await import('/js/agents.js');
      const { state } = await import('/js/api.js');
      return { current: ag.currentAgentSession(), shown: state.agentSessionId, busy: ag.agentBusy() };
    });
    assert.equal(after.current, null, 'the old session came back as the current one');
    assert.equal(after.shown, null);
    assert.equal(after.busy, false);
  });
});

fixed('C-12', 'switching project while a turn runs is blocked', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, makeProject }) => {
    const fake = await mockAgents(page);
    const { id } = await makeProject('p12', { 'a.txt': 'x' });
    await makeProject('p12-other', { 'b.txt': 'y' });
    await startTurn(page, id);
    await fake.turnOpen.promise;
    const during = await page.evaluate(async () => {
      const ws = await import('/js/workspace.js');
      const { state } = await import('/js/api.js');
      const before = state.projectId;
      await ws.selectProject(null);
      return { before, after: state.projectId };
    });
    assert.equal(during.after, during.before, 'the project changed under a running turn');
    assert.ok(await page.locator('.toast.warn').count(), 'the user is told why');
    fake.finishTurn();
    await page.evaluate(() => /** @type {any} */ (window).__turn);
    const later = await page.evaluate(async () => {
      const ws = await import('/js/workspace.js');
      const { state } = await import('/js/api.js');
      await ws.selectProject(null);
      return state.projectId;
    });
    assert.equal(later, null, 'switching works again once the turn is over');
  });
});

fixed('V-42', 'a failed PATCH of model and permission stops the turn from starting', async (t) => {
  if (!browserTest(t)) return;
  await withApp(async ({ page, makeProject }) => {
    // The stored session has another model than the composer shows, so a PATCH is needed first.
    const fake = await mockAgents(page, { sessionModel: 'older-model' });
    fake.log.patchStatus = 500;
    const { id } = await makeProject('p42', { 'a.txt': 'x' });
    await startTurn(page, id);
    await until(() => fake.log.patches === 1, 'the PATCH');
    await page.waitForTimeout(500);
    const started = fake.log.messages;
    fake.finishTurn();   // never leave a turn hanging, whatever the assertions say
    assert.equal(started, 0, 'the turn started although the PATCH failed');
    const sent = await page.evaluate(() => /** @type {any} */ (window).__turn);
    assert.equal(sent, false, 'sendToAgent reports that nothing was sent');
    assert.ok(await page.locator('.toast.crit').count(), 'the user is told');
    // Control: with the PATCH working the same turn does start.
    fake.log.patchStatus = 200;
    const sent2 = await page.evaluate(async () => (await import('/js/agents.js')).sendToAgent('again'));
    assert.equal(sent2, true);
    assert.equal(fake.log.messages, 1);
  });
});

// ── V-18: terminals ──────────────────────────────────────────────────────────

fixed('V-18', 'closing a terminal with a running process asks first', async (t) => {
  if (!browserTest(t)) return;
  const deleted = /** @type {string[]} */ ([]);
  let n = 0;
  await withApp(async ({ page }) => {
    await page.route('**/api/terminals**', async (route) => {
      const req = route.request();
      const { pathname } = new URL(req.url());
      const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (req.method() === 'DELETE') { deleted.push(pathname.split('/').pop() || ''); return json({ success: true }); }
      if (req.method() === 'POST') { n += 1; return json({ success: true, terminal: { id: `t${n}`, title: 'zsh' } }); }
      return json({ success: true, backend: { ok: true }, terminals: [] });
    });
    await page.evaluate(async () => { await (await import('/js/terminal.js')).openTerminal({ profile: 'shell' }); });
    await page.waitForSelector('#term-tabs .tab .x');
    // A running terminal: x asks. Cancel keeps it.
    await page.click('#term-tabs .tab .x');
    await page.waitForSelector('.modal[aria-label="Close this terminal?"]');
    await page.click('.modal button:has-text("Cancel")');
    assert.deepEqual(deleted, [], 'closed without the user agreeing');
    assert.equal(await page.locator('#term-tabs .tab').count(), 1);
    // Agreeing closes it.
    await page.click('#term-tabs .tab .x');
    await page.waitForSelector('.modal[aria-label="Close this terminal?"]');
    await page.click('.modal button:has-text("Close terminal")');
    await until(() => deleted.includes('t1'), 'the terminal to be deleted');
    assert.equal(await page.locator('#term-tabs .tab').count(), 0);
    // An ended terminal closes without asking.
    await page.evaluate(async () => { await (await import('/js/terminal.js')).openTerminal({ profile: 'shell' }); });
    await page.waitForSelector('#term-tabs .tab:has-text("(ended)")');
    await page.click('#term-tabs .tab .x');
    await until(() => deleted.includes('t2'), 'the ended terminal to be deleted');
    assert.equal(await page.locator('.modal[aria-label="Close this terminal?"]').count(), 0, 'asked about a terminal that already ended');
  }, {
    // Installed before the page loads, or Playwright does not see the sockets.
    before: (page) => page.routeWebSocket(/\/ws\/terminal\//, (ws) => {
      // The second terminal is a process that has already ended.
      if (ws.url().includes('/t2')) setTimeout(() => ws.send('x{"exit":0}'), 300);
    }),
  });
});

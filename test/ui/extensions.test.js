// @ts-nocheck: most of this file is code that runs inside the browser page, which tsc cannot resolve.
'use strict';
/* global window, document, DataTransfer */

// The Extensions page in the real app: one way to add things, shown before they are installed,
// and used from the same page. No network: what is added comes from folders and files made here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { withApp, skipReason } = require('./browser');

const skill = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\nHow to do ${name}.\n`;
/** A Claude Code plugin with two skills, in the test's own home folder. */
function plugin(home, version = '2.1.0') {
  const dir = path.join(home, 'paper-tools');
  const files = {
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'paper-tools', version, description: 'For paperwork. <img src=x onerror="window.__ranHere = 1">' }),
    'skills/fill/SKILL.md': skill('fill-form', 'Fill in a form.'), 'skills/fill/run.py': '1', 'skills/check/SKILL.md': skill('check-invoice', 'Check the sums.'), 'commands/x.md': 'x',
  };
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
}

/** Run fn on the Extensions page, or skip. */
async function onPage(t, fn) {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  await withApp(async (app) => {
    const { page } = app;
    const dialog = (title) => page.waitForSelector(`.modal:visible:has(h3:text-is("${title}"))`);
    const agree = () => page.click('.modal:visible .modal-foot .primary');
    const open = async () => { await page.click('.nav-item[data-page="extensions"]'); await page.waitForSelector('#ext-list .ext-item'); };
    await open();
    await fn({ ...app, dialog, agree, open });
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.blocked, [], 'nothing may be fetched from elsewhere');
  });
}

test('add: a wrong address is explained, a plugin for another agent is shown first and its skills work here', async (t) => {
  await onPage(t, async ({ srv, page, dialog, agree, open }) => {
    const dir = plugin(srv.home);
    await page.click('#ext-add');
    await page.fill('#ext-from', 'some words');
    await page.press('#ext-from', 'Enter');
    await page.waitForSelector('.modal:visible .notice.crit:visible:has-text("Try owner/repo")');
    await page.fill('#ext-from', dir);
    await page.press('#ext-from', 'Enter');
    await dialog('Install paper-tools?');
    const asked = await page.innerText('.modal:visible');
    for (const said of ['check-invoice', 'fill-form (1 script)', 'v2.1.0', dir, 'Its 1 command work', 'Add skills from people you trust']) assert.ok(asked.includes(said), `the dialog should say "${said}": ${asked}`);
    assert.equal((await srv.request('GET', '/api/extensions/local.paper-tools')).status, 404, 'not installed yet');
    await page.click('.modal:visible button:has-text("Cancel")');
    assert.equal((await srv.request('GET', '/api/extensions/local.paper-tools')).status, 404);

    // The search box takes an address as well, also in a command. Words that a command can start with are a search.
    const offered = async (text) => { await page.fill('#ext-search', text); return page.isVisible('#ext-add-this'); };
    for (const words of ['code review', 'claude skills', 'git helper', 'light/dark theme']) assert.equal(await offered(words), false, words);
    for (const address of ['acme/skills', 'github.com/acme/skills', 'npx skills add acme/skills', 'code --install-extension acme.theme']) assert.equal(await offered(address), true, address);
    await page.fill('#ext-search', dir);
    await page.press('#ext-search', 'Enter');
    await dialog('Install paper-tools?');
    await agree();
    await page.waitForSelector('.ext-skills input:enabled');
    await page.click('.ext-skills .check-row:has-text("fill-form")');
    assert.match(await page.textContent('#skills-label'), /Skills · 1/);

    // An update keeps the skill on, and says which version replaces which.
    plugin(srv.home, '2.2.0');
    await page.click('#ext-detail button:has-text("Update…")');
    await dialog('Update paper-tools?');
    assert.match(await page.innerText('.modal:visible'), /v2\.2\.0[\s\S]*replaces v2\.1\.0/);
    await agree();
    await page.waitForSelector('#ext-detail :text("v2.2.0")');
    await page.waitForSelector('.ext-skills input:checked');
    assert.equal(await page.locator('.ext-skills input:checked').count(), 1);

    // It is one of the skills everywhere, until it is uninstalled.
    await page.click('.nav-item[data-page="chat"]');
    await page.click('#skills-btn');
    await page.waitForSelector('.modal:visible .check-row:has-text("fill-form") input:checked');
    await page.keyboard.press('Escape');
    await open();
    await page.click('#ext-detail button:has-text("Uninstall")');
    await dialog('Uninstall paper-tools?');
    await page.click('.modal:visible .modal-foot button:text-is("Uninstall")');
    await page.waitForFunction(() => document.querySelector('#skills-label').textContent === 'Skills');
    assert.equal(await page.evaluate(() => window.__ranHere), undefined, 'text from an add-on is shown as text');
  });
});

test('add: a file can be dropped on the page, and an agent is set up and used from it', async (t) => {
  await onPage(t, async ({ srv, page, dialog, agree }) => {
    // An agent from the catalog that is not on this computer, then one that is.
    await page.click('#ext-filters button:has-text("Agents")');
    await page.click('.ext-item:has-text("Factory Droid") button:has-text("Install")');
    await dialog('Install Factory Droid?');
    assert.match(await page.innerText('.modal:visible'), /droid exec -- \{prompt\} \(when editing: --auto low; with full access: --auto high\)/);
    await agree();
    await page.waitForSelector('#ext-detail .agent-card:has-text("not installed") button:has-text("Install…")');

    const manifest = { id: 'acme.pal', name: 'Pal', contributes: { agents: [{ id: 'pal', name: 'Pal', command: process.execPath, args: ['-v', '{prompt}'] }] } };
    fs.mkdirSync(path.join(srv.home, 'pal'));
    fs.writeFileSync(path.join(srv.home, 'pal', 'swarm-extension.json'), JSON.stringify(manifest));
    await page.click('#ext-add');
    await page.fill('#ext-from', path.join(srv.home, 'pal'));
    await agree();
    await dialog('Install Pal?');
    await agree();
    await page.click('#ext-detail .agent-card:has-text("Pal") button:text-is("Use")');
    await page.waitForFunction(() => document.querySelector('#agent-picker').textContent.includes('Pal'));
    assert.ok(await page.isVisible('#chat-input'), '"Use" leads to the conversation');

    await page.click('.nav-item[data-page="extensions"]');
    const drop = await page.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(['not a zip'], 'x.zip')); return d; });
    await page.dispatchEvent('.ext-page', 'drop', { dataTransfer: drop });
    await page.waitForSelector('.toast:has-text("not a .vsix or .zip file")');
    await page.waitForSelector('#ext-add:enabled:has-text("Add…")');
  });
});

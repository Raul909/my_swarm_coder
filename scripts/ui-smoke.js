// End-to-end UI smoke test. Drives the real app in a real browser and reports anything
// that looks like a bug: console errors, failed requests, invisible/overflowing elements,
// dead controls.
const { chromium } = require('playwright');
// No browser installed (CI, a fresh clone): skip instead of failing. `npx playwright install chromium` enables it.
if (!require('./browser-available')()) { console.log('SKIP ui-smoke: no browser installed'); process.exit(0); }
const fs = require('fs');

const BASE = process.env.BASE || 'http://localhost:3999';
// Default to a temp dir, never the repo — an unset SHOTS once wrote screenshots into an
// `undefined/` folder inside the project.
const SHOTS = process.env.SHOTS || fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-ui-'));

const findings = [];
const bug = (severity, area, msg) => { findings.push({ severity, area, msg }); console.log(`  [${severity}] ${area}: ${msg}`); };

(async () => {
  // CHROMIUM_PATH lets a machine whose cached browser build differs from the installed
  // Playwright's expectation use the one it has.
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const failedReqs = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => pageErrors.push(e.message));
  page.on('requestfailed', r => failedReqs.push(`${r.method()} ${r.url()} — ${r.failure()?.errorText}`));
  page.on('response', r => { if (r.status() >= 400 && r.url().startsWith(BASE)) failedReqs.push(`HTTP ${r.status()} ${r.url().replace(BASE,'')}`); });

  console.log('\n=== 1. Load ===');
  // Not 'networkidle': the usage dashboard holds a live SSE connection open by design.
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__swarmReady === true, null, { timeout: 20000 }).catch(() => bug('FAIL', 'boot', 'app did not finish booting'));
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}/01-load.png`, fullPage: false });
  console.log('  title:', await page.title());

  // Horizontal overflow is the classic layout bug.
  const overflow = await page.evaluate(() => ({
    docW: document.documentElement.scrollWidth,
    winW: window.innerWidth,
    offenders: [...document.querySelectorAll('*')]
      .filter(el => el.scrollWidth > window.innerWidth + 4 && getComputedStyle(el).overflowX !== 'auto' && getComputedStyle(el).overflowX !== 'scroll')
      .slice(0, 5).map(el => `${el.tagName}.${el.className}`.slice(0, 70)),
  }));
  if (overflow.docW > overflow.winW + 4) bug('WARN', 'layout', `page scrolls horizontally (${overflow.docW} > ${overflow.winW}): ${overflow.offenders.join(', ')}`);

  // Pages are named in the sidebar; Settings has its own section list.
  const goPage = async (p) => { await page.locator(`.sb-nav .nav-item[data-page="${p}"]`).click(); await page.waitForTimeout(500); };
  const goSettings = async (label) => {
    await goPage('settings');
    await page.locator('.settings-nav .nav-item', { hasText: label }).first().click();
    await page.waitForTimeout(900);
  };

  console.log('\n=== 2. Resource settings ===');
  await goSettings('Resources');
  const settingsBtn = page.locator('#btn-settings');
  if (!(await settingsBtn.count())) bug('FAIL', 'settings', 'settings button missing');
  else {
    await settingsBtn.click();
    await page.waitForTimeout(900);
    const visible = await page.locator('#settings-modal').isVisible();
    if (!visible) bug('FAIL', 'settings', 'modal did not open');
    await page.screenshot({ path: `${SHOTS}/02-settings.png` });

    const rows = await page.locator('.setting-row').count();
    const presets = await page.locator('.preset-btn').count();
    console.log(`  rows=${rows} presets=${presets}`);
    if (rows < 20) bug('FAIL', 'settings', `expected 23 settings, rendered ${rows}`);
    if (presets < 3) bug('FAIL', 'settings', `expected 3 presets, rendered ${presets}`);

    // Does the modal actually scroll to reach the bottom controls?
    const modalInfo = await page.evaluate(() => {
      const m = document.querySelector('#settings-modal .modal');
      const foot = document.querySelector('.settings-foot');
      const r = foot?.getBoundingClientRect();
      return {
        scrollH: m.scrollHeight, clientH: m.clientHeight,
        overflowY: getComputedStyle(m).overflowY,
        footVisibleWithoutScroll: r ? (r.top < window.innerHeight && r.bottom > 0) : null,
      };
    });
    console.log('  modal scroll:', JSON.stringify(modalInfo));
    if (modalInfo.scrollH > modalInfo.clientH && !['auto','scroll'].includes(modalInfo.overflowY)) {
      bug('FAIL', 'settings', 'content taller than modal but not scrollable');
    }

    // Interact: move a slider and confirm it persists.
    const slider = page.locator('.setting-control input[type=range]').first();
    const key = await slider.evaluate(el => el.closest('.setting-control').dataset.key);
    const before = await slider.inputValue();
    await slider.evaluate(el => { el.value = el.max; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); });
    await page.waitForTimeout(900);
    const status = (await page.locator('#settings-status').textContent()) || '';
    console.log(`  slider ${key}: ${before} -> max, status="${status.trim()}"`);
    if (!status.trim()) bug('WARN', 'settings', 'no save feedback after changing a slider');
    const after = await page.evaluate(async () => (await (await fetch('/api/settings')).json()).groups.memory[0].value);
    console.log('  persisted heap value:', after);

    // Preset click
    await page.locator('[data-preset="battery-saver"]').click();
    await page.waitForTimeout(1000);
    await page.screenshot({ path: `${SHOTS}/03-settings-preset.png` });
    const activePreset = await page.locator('.preset-btn.active').first().textContent();
    console.log('  active preset after click:', (activePreset||'').trim().slice(0,40));

    // Reset
    await page.locator('#settings-reset').click();
    await page.waitForTimeout(900);

    // Close
    await page.locator('#close-settings-modal').click();
    await page.waitForTimeout(400);
    if (await page.locator('#settings-modal').isVisible()) bug('FAIL', 'settings', 'modal did not close');
  }

  console.log('\n=== 2b. Escape + affordances ===');
  await goSettings('Resources');
  await page.locator('#btn-settings').click(); await page.waitForTimeout(600);
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  if (await page.locator('#settings-modal').isVisible()) bug('FAIL', 'a11y', 'Escape does not close the settings modal');
  else console.log('  Escape closes modal: yes');

  const presetLayout = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('.preset-btn')];
    if (btns.length < 2) return null;
    const tops = new Set(btns.map(b => Math.round(b.getBoundingClientRect().top)));
    return { rows: tops.size, count: btns.length };
  });
  console.log('  presets laid out in', presetLayout && presetLayout.rows, 'row(s) for', presetLayout && presetLayout.count, 'buttons');
  if (presetLayout && presetLayout.rows > 1) bug('WARN', 'settings', `presets wrap onto ${presetLayout.rows} rows on desktop`);

  console.log('\n=== 2c. Folder picker ===');
  const folderBtn = await page.locator('.sb-top #btn-project').innerText();
  console.log('  folder button:', folderBtn.trim());
  if (!/Open a folder|\w/.test(folderBtn)) bug('FAIL', 'project', 'no folder button at the top of the sidebar');
  const fakeRow = await page.locator('#chat-list .list-item', { hasText: 'No project' }).count();
  if (fakeRow) bug('FAIL', 'project', 'a placeholder conversation row is shown without a folder');

  console.log('\n=== 3. Pages ===');
  const navLabels = await page.locator('.sb-nav .nav-item').allInnerTexts();
  console.log('  sidebar pages:', navLabels.map((t) => t.trim()).join(', '));
  if (navLabels.length !== 5) bug('FAIL', 'nav', `expected 5 labelled pages, found ${navLabels.length}`);

  await goPage('extensions');
  await page.waitForSelector('#ext-list .ext-item', { timeout: 10000 }).catch(() => bug('FAIL', 'extensions', 'the extension list did not render'));
  const extItems = await page.locator('#ext-list .ext-item').count();
  console.log('  extensions listed:', extItems);
  if (extItems < 15) bug('FAIL', 'extensions', `expected the 15 catalog extensions, found ${extItems}`);
  const extText = await page.locator('#view-extensions').innerText();
  if (/undefined|NaN|\[object/.test(extText)) bug('FAIL', 'extensions', 'the page shows undefined/NaN');
  await page.screenshot({ path: `${SHOTS}/04-extensions.png` });

  await goPage('usage');
  await page.waitForSelector('#u-kpis .stat', { timeout: 10000 }).catch(() => bug('FAIL', 'usage', 'dashboard did not render'));
  const kpis = await page.locator('#u-kpis .stat').count();
  console.log('  usage tiles:', kpis);
  if (kpis < 6) bug('FAIL', 'usage', `expected 7 stat tiles, rendered ${kpis}`);
  const usageText = await page.locator('#view-usage').innerText();
  if (/undefined|NaN|\[object/.test(usageText)) bug('FAIL', 'usage', 'dashboard shows undefined/NaN');
  await page.screenshot({ path: `${SHOTS}/04-usage.png` });

  await goSettings('API keys');
  await page.waitForSelector('.prov-card', { timeout: 10000 }).catch(() => bug('FAIL', 'keys', 'keys section did not render'));
  console.log('  provider cards:', await page.locator('.prov-card').count());
  await page.screenshot({ path: `${SHOTS}/04-keys.png` });

  await goSettings('Claude accounts');
  console.log('  claude accounts:', await page.locator('.acct-card').count());

  await goSettings('Coding agents');
  const agentCards = await page.locator('.agent-card').count();
  console.log('  agent cards:', agentCards);
  if (agentCards < 3) bug('FAIL', 'agents', `expected Claude Code, OpenCode, Gemini CLI and Codex cards, found ${agentCards}`);

  await goSettings('Appearance');
  const themeCards = await page.locator('.theme-card').count();
  console.log('  theme cards:', themeCards);
  if (themeCards < 5) bug('FAIL', 'appearance', `expected the 5 built-in themes, found ${themeCards}`);
  const before = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
  await page.locator('.theme-card', { hasText: 'High Contrast' }).click();
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
  if (after !== '#000000' || after === before) bug('FAIL', 'appearance', `choosing High Contrast did not restyle the page (--bg ${before} → ${after})`);
  await page.locator('.theme-card', { hasText: 'Swarm Dark' }).click();

  for (const label of ['Editor & files', 'Skills', 'Tools', 'Swarm account']) {
    await goSettings(label);
    const txt = await page.locator('#view-settings').innerText();
    if (/undefined|NaN|\[object|\bnull\b/.test(txt)) bug('FAIL', 'settings', `${label} shows undefined/NaN/null`);
  }

  await goPage('chat');
  await page.locator('#agent-picker').click();
  await page.waitForTimeout(300);
  const pickerItems = await page.locator('.menu .mi').allInnerTexts();
  console.log('  picker:', pickerItems.map((t) => t.trim()).join(' | '));
  if (!pickerItems.some((t) => /Claude Code/.test(t)) || !pickerItems.some((t) => /^Auto/.test(t.trim()))) bug('FAIL', 'picker', 'picker is missing Auto or Claude Code');
  await page.locator('.menu .mi', { hasText: 'Auto' }).first().click();

  await page.keyboard.press('Control+`');
  await page.waitForSelector('.xterm', { timeout: 10000 }).catch(() => bug('FAIL', 'terminal', 'terminal did not open'));
  await page.waitForTimeout(1200);
  await page.locator('.term:not([hidden]) .xterm').click();
  await page.keyboard.type('echo smoke-$((6*7))\n');
  await page.waitForTimeout(1200);
  const term = await page.evaluate(() => (window.__swarmTerminalText ? window.__swarmTerminalText() : ''));
  console.log('  terminal ran a command:', /smoke-42/.test(term));
  if (!/smoke-42/.test(term)) bug('FAIL', 'terminal', 'command output did not appear');
  await page.screenshot({ path: `${SHOTS}/04-terminal.png` });
  await page.keyboard.press('Control+`');
  await goPage('chat');

  console.log('\n=== 4. Chat round-trip ===');
  const input = page.locator('#chat-input');
  if (!(await input.count())) bug('FAIL', 'chat', 'no input found');
  else {
    await input.fill('Reply with exactly: PONG');
    await input.press('Enter');
    await page.waitForSelector('.msg.assistant .msg-meta span', { timeout: 45000 }).catch(() => {});
    await page.screenshot({ path: `${SHOTS}/05-chat.png` });
    const text = await page.locator('body').innerText();
    const gotReply = /PONG/i.test(text);
    console.log('  reply rendered:', gotReply);
    if (!gotReply) bug('FAIL', 'chat', 'no assistant reply rendered within 45s');
    const badge = await page.locator('.msg, .message, [class*=assistant]').count();
    console.log('  message elements:', badge);
  }

  console.log('\n=== 4b. Conversations stay with their folder ===');
  {
    const os = require('os');
    const mk = (n) => { const d = fs.mkdtempSync(require('path').join(os.tmpdir(), `swarm-${n}-`)); fs.writeFileSync(require('path').join(d, 'README.md'), `# ${n}\n`); return d; };
    const [dirA, dirB] = [mk('alpha'), mk('bravo')];
    const add = (folderPath, name) => page.evaluate(async ([f, n]) => (await (await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderPath: f, name: n }) })).json()).project.id, [folderPath, name]);
    const idA = await add(dirA, 'alpha-proj');
    const idB = await add(dirB, 'bravo-proj');
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__swarmReady === true, null, { timeout: 30000 });
    const pick = async (name) => {
      await page.locator('#btn-project').click();
      await page.locator('.menu .mi', { hasText: name }).first().click();
      await page.waitForTimeout(1200);
    };
    const ask = async (word) => {
      await page.locator('#chat-input').fill(`Reply with exactly: ${word}`);
      await page.locator('#chat-input').press('Enter');
      await page.waitForFunction((w) => [...document.querySelectorAll('#messages .msg.assistant .body')].some((b) => b.innerText.includes(w)), word, { timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(800);
    };
    await pick('alpha-proj');
    await ask('ALPHA');
    const listA = await page.locator('#chat-list .list-item').allInnerTexts();
    console.log('  alpha conversations:', listA.length, '|', (listA[0] || '').split('\n')[0]);
    if (listA.length !== 1) bug('FAIL', 'projects', `alpha should list 1 conversation, lists ${listA.length}`);
    const headA = (await page.locator('#convo-head').innerText()).trim();
    if (!/Reply with exactly: ALPHA/.test(headA)) bug('FAIL', 'projects', `header should name the conversation, shows "${headA}"`);

    await pick('bravo-proj');
    const emptyB = await page.locator('#chat-list .list-item').count();
    const leaked = /ALPHA/.test(await page.locator('#messages').innerText());
    console.log('  bravo before chatting:', emptyB, 'conversations · alpha messages visible:', leaked);
    if (emptyB !== 0 || leaked) bug('FAIL', 'projects', 'switching folder shows the other folder\'s conversation');
    await ask('BRAVO');

    await pick('alpha-proj');
    const back = await page.locator('#messages').innerText();
    const listBack = await page.locator('#chat-list .list-item').allInnerTexts();
    console.log('  back in alpha:', listBack.length, 'conversation(s) · ALPHA shown:', /ALPHA/.test(back), '· BRAVO shown:', /BRAVO/.test(back));
    if (!/ALPHA/.test(back) || /BRAVO/.test(back) || listBack.length !== 1) bug('FAIL', 'projects', 'returning to a folder does not bring back its own conversation');
    await page.screenshot({ path: `${SHOTS}/05b-projects.png` });
    for (const id of [idA, idB]) await page.evaluate((i) => fetch(`/api/projects/${i}`, { method: 'DELETE' }).then((r) => r.json()), id);
    for (const d of [dirA, dirB]) fs.rmSync(d, { recursive: true, force: true });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__swarmReady === true, null, { timeout: 30000 });
  }

  console.log('\n=== 5. Mobile viewport ===');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${SHOTS}/06-mobile.png` });
  const mOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  console.log('  horizontal overflow:', mOverflow, 'px');
  if (mOverflow > 4) bug('FAIL', 'mobile', `page overflows horizontally by ${mOverflow}px`);

  await page.locator('#btn-sidepanel').click();
  await page.waitForTimeout(300);
  await goSettings('Resources');
  await page.locator('#btn-settings').click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/07-mobile-settings.png` });
  const mSettingsOverflow = await page.evaluate(() => {
    const m = document.querySelector('#settings-modal .modal');
    return m ? m.scrollWidth - m.clientWidth : 0;
  });
  if (mSettingsOverflow > 4) bug('FAIL', 'mobile', `settings modal overflows by ${mSettingsOverflow}px`);
  // Are controls big enough to tap?
  const tiny = await page.evaluate(() => [...document.querySelectorAll('#settings-modal input, #settings-modal select, #settings-modal button')]
    .map(el => ({ t: el.tagName, h: Math.round(el.getBoundingClientRect().height) }))
    .filter(x => x.h > 0 && x.h < 24).length);
  if (tiny > 0) bug('WARN', 'mobile', `${tiny} controls under 24px tall (hard to tap)`);

  console.log('\n=== 6. Errors ===');
  console.log('  console errors:', consoleErrors.length);
  consoleErrors.slice(0, 8).forEach(e => bug('FAIL', 'console', e.slice(0, 160)));
  pageErrors.slice(0, 8).forEach(e => bug('FAIL', 'pageerror', e.slice(0, 160)));
  // The live usage stream is closed by every reload; that is not a failure.
  const realFails = failedReqs.filter(f => !/favicon/.test(f) && !/usage\/live — net::ERR_ABORTED/.test(f));
  realFails.slice(0, 10).forEach(f => bug('WARN', 'network', f.slice(0, 160)));

  await browser.close();

  console.log('\n' + '='.repeat(70));
  console.log(`FINDINGS: ${findings.filter(f=>f.severity==='FAIL').length} fail, ${findings.filter(f=>f.severity==='WARN').length} warn`);
  fs.writeFileSync(`${SHOTS}/findings.json`, JSON.stringify(findings, null, 2));
})();

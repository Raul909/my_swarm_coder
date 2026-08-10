// End-to-end UI smoke test. Drives the real app in a real browser and reports anything
// that looks like a bug: console errors, failed requests, invisible/overflowing elements,
// dead controls.
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.env.BASE || 'http://localhost:3999';
// Default to a temp dir, never the repo — an unset SHOTS once wrote screenshots into an
// `undefined/` folder inside the project.
const SHOTS = process.env.SHOTS || fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-ui-'));

const findings = [];
const bug = (severity, area, msg) => { findings.push({ severity, area, msg }); console.log(`  [${severity}] ${area}: ${msg}`); };

(async () => {
  const browser = await chromium.launch();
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
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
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

  console.log('\n=== 2. Settings panel ===');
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

  const poolState = await page.evaluate(() => {
    const el = document.getElementById('key-pool-list');
    if (!el) return null;
    return { overflows: el.scrollHeight > el.clientHeight + 2, marked: el.classList.contains('is-scrollable') };
  });
  console.log('  provider list:', JSON.stringify(poolState));
  if (poolState && poolState.overflows && !poolState.marked) bug('FAIL', 'sidebar', 'provider list overflows but has no scroll affordance');

  console.log('\n=== 3. Other modals ===');
  for (const [btn, modal, name] of [['#btn-stats', '#stats-modal', 'stats'], ['#btn-sync', '#key-modal', 'keys']]) {
    if (!(await page.locator(btn).count())) { bug('WARN', name, `${btn} missing`); continue; }
    await page.locator(btn).click();
    await page.waitForTimeout(2500);
    const vis = await page.locator(modal).isVisible().catch(()=>false);
    console.log(`  ${name}: visible=${vis}`);
    if (!vis) bug('WARN', name, 'modal did not open');
    else {
      await page.screenshot({ path: `${SHOTS}/04-${name}.png` });
      const body = await page.locator(`${modal} .modal-body`).textContent();
      if (/Loading|undefined|NaN|\[object/.test(body||'')) bug('FAIL', name, `modal body shows placeholder/garbage: ${(body||'').trim().slice(0,90)}`);
      const close = page.locator(`${modal} .icon-btn`).first();
      await close.click(); await page.waitForTimeout(300);
    }
  }

  console.log('\n=== 4. Chat round-trip ===');
  const input = page.locator('#user-input, textarea').first();
  if (!(await input.count())) bug('FAIL', 'chat', 'no input found');
  else {
    await input.fill('Reply with exactly: PONG');
    await input.press('Enter');
    await page.waitForTimeout(9000);
    await page.screenshot({ path: `${SHOTS}/05-chat.png` });
    const text = await page.locator('body').innerText();
    const gotReply = /PONG/i.test(text);
    console.log('  reply rendered:', gotReply);
    if (!gotReply) bug('FAIL', 'chat', 'no assistant reply rendered within 9s');
    const badge = await page.locator('.msg, .message, [class*=assistant]').count();
    console.log('  message elements:', badge);
  }

  console.log('\n=== 5. Mobile viewport ===');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${SHOTS}/06-mobile.png` });
  const mOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  console.log('  horizontal overflow:', mOverflow, 'px');
  if (mOverflow > 4) bug('FAIL', 'mobile', `page overflows horizontally by ${mOverflow}px`);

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
  const realFails = failedReqs.filter(f => !/favicon/.test(f));
  realFails.slice(0, 10).forEach(f => bug('WARN', 'network', f.slice(0, 160)));

  await browser.close();

  console.log('\n' + '='.repeat(70));
  console.log(`FINDINGS: ${findings.filter(f=>f.severity==='FAIL').length} fail, ${findings.filter(f=>f.severity==='WARN').length} warn`);
  fs.writeFileSync(`${SHOTS}/findings.json`, JSON.stringify(findings, null, 2));
})();

#!/usr/bin/env node
'use strict';

// ─── Mobile dispatch smoke test ──────────────────────────────────────────────
// Drives /mobile/ the way a phone does: in a phone-sized browser, over this machine's
// LAN address (not localhost, so the server treats it as another device), against a
// server it starts itself with throwaway data. Checks sign-in, sending with Auto and
// Multi-agent, and the Tasks and Settings tabs. Every send must settle: the page once threw
// on the first line of send and stayed "generating" forever, and nothing noticed for weeks.
//
// With no API keys in the throwaway data, a send ends in the server's "no provider"
// error, which is enough: the point is that the page handles it. Point SWARM_DATA_DIR at
// a data folder with keys to see a real answer. Run with `npm run mobile:check` (needs
// `npx playwright install chromium`).
//
// If this machine's firewall blocks incoming connections to Node (macOS does even for the
// machine's own LAN address), it tests over loopback with SWARM_REQUIRE_LOGIN=1 instead,
// which makes the server demand sign-in exactly as it does for another device, and says so.

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { chromium, devices } = require('playwright');
// No browser installed (CI, a fresh clone): skip instead of failing. `npx playwright install chromium` enables it.
if (!require('./browser-available')()) { console.log('SKIP mobile-smoke: no browser installed'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const SHOTS = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-mobile-shots-'));

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

function lanAddress() {
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const a of iface || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function until(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  console.log('\nMobile dispatch smoke test');
  console.log('─'.repeat(70));
  const lan = lanAddress();
  if (!lan) throw new Error('this machine has no LAN address, so there is no way to reach it as another device');
  const port = await freePort();
  const ownData = !process.env.SWARM_DATA_DIR;
  const data = process.env.SWARM_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-mobile-data-'));
  // With throwaway data the server also gets a throwaway home: the registry finds Claude
  // Code logins under ~/.claude*, and a test must not spend anyone's Claude plan.
  const isolate = ownData ? { HOME: data, USERPROFILE: data } : {};
  let server = null;
  let log = '';
  const start = (extraEnv = {}) => {
    server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...isolate, PORT: String(port), BIND_HOST: '0.0.0.0', SWARM_DATA_DIR: data, ...extraEnv },
    });
    server.stdout.on('data', (d) => { log += d; });
    server.stderr.on('data', (d) => { log += d; });
    return until(async () => (await fetch(`http://127.0.0.1:${port}/api/ping`)).ok, 30000);
  };
  const stop = () => new Promise((resolve) => {
    if (server.exitCode !== null || server.signalCode) return resolve();
    server.once('exit', resolve);
    server.kill('SIGTERM');
  });
  let browser;
  try {
    if (!(await start())) throw new Error(`the server did not start:\n${log.slice(-1500)}`);
    let BASE = `http://${lan}:${port}`;
    const reachable = await fetch(`${BASE}/api/ping`, { signal: AbortSignal.timeout(4000) }).then((r) => r.ok, () => false);
    if (!reachable) {
      console.log(`  NOTE  ${BASE} is unreachable from this machine; a firewall is blocking incoming connections`);
      console.log(`        to ${process.execPath}. Testing over loopback, with sign-in required as for a phone.`);
      await stop();
      if (!(await start({ SWARM_REQUIRE_LOGIN: '1' }))) throw new Error(`the server did not restart:\n${log.slice(-1500)}`);
      BASE = `http://127.0.0.1:${port}`;
    }

    // Accounts can only be made on the computer itself; the phone then signs in.
    const user = `phone${Date.now().toString(36)}`;
    const pass = 'phone-pass-12345';
    const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }),
    });
    check('an account can be made on the computer', reg.ok, `HTTP ${reg.status}`);

    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(`${BASE}/mobile/`, { waitUntil: 'domcontentloaded' });
    const form = page.locator('form:has(input[name=u])');
    const asked = await form.waitFor({ timeout: 15000 }).then(() => true, () => false);
    check('from another device, the page asks to sign in', asked, BASE);
    await page.screenshot({ path: path.join(SHOTS, '01-sign-in.png') });
    if (asked) {
      await page.fill('input[name=u]', user);
      await page.fill('input[name=p]', pass);
      await Promise.all([page.waitForEvent('load', { timeout: 15000 }), form.locator('button').click()]);
    }
    const connected = await page.waitForFunction(() => document.getElementById('conn-label')?.textContent === 'Connected', null, { timeout: 15000 })
      .then(() => true, () => false);
    check('once signed in, it connects', connected, await page.textContent('#conn-label'));
    const models = await page.locator('#m-model option').count();
    check('the model list loads', models >= 1, `${models} option(s)`);

    // A send has settled when there is an answer or an error, and the button is Send again and not Stop.
    const replies = page.locator('.msg.assistant .body, .notice.crit');
    async function send(text) {
      const before = await replies.count();
      await page.fill('#m-input', text);
      await page.click('#m-send');
      await until(async () => (await replies.count()) > before, 120000);
      const settled = await page.waitForFunction(() => !document.getElementById('m-send').classList.contains('stop'), null, { timeout: 120000 })
        .then(() => true, () => false);
      const added = (await replies.count()) - before;
      const last = added > 0 ? (await replies.last().innerText()).trim().replace(/\s+/g, ' ').slice(0, 90) : '';
      const stuck = await page.locator('.typing').count();
      return { settled, added, last, stuck };
    }

    const simple = await send('Reply with exactly one word: pong');
    check('a send with Auto settles', simple.settled && simple.added > 0 && !simple.stuck, simple.last || 'no reply rendered');
    await page.screenshot({ path: path.join(SHOTS, '02-auto.png') });

    await page.click('#m-new');
    await page.selectOption('#m-agent', 'moa');
    const moa = await send('Reply with exactly one word: pong');
    check('a Multi-agent send settles', moa.settled && moa.added > 0 && !moa.stuck, moa.last || 'no reply rendered');
    await page.screenshot({ path: path.join(SHOTS, '03-moa.png') });

    await page.click('.m-nav-btn[data-tab=tasks]');
    await page.waitForSelector('.m-task-status', { timeout: 10000 }).catch(() => {});
    const statuses = await page.locator('.m-task-status').allTextContents();
    check('Tasks lists both sends, none stuck "Working"', statuses.length >= 2 && !statuses.includes('Working'), statuses.join(', ') || 'none');
    check('the input bar hides on other tabs', !(await page.locator('#m-input-bar').isVisible()));
    await page.screenshot({ path: path.join(SHOTS, '04-tasks.png') });

    await page.click('.m-nav-btn[data-tab=settings]');
    await page.waitForSelector('#m-server-url', { timeout: 10000 });
    check('Settings shows this server', (await page.textContent('#m-server-url')) === BASE, await page.textContent('#m-server-url'));
    await page.screenshot({ path: path.join(SHOTS, '05-settings.png') });

    const wider = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('the page fits a phone screen', wider <= 4, wider > 4 ? `${wider}px too wide` : '');
    check('no script errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  } finally {
    if (browser) await browser.close();
    if (server) await stop();
    if (ownData) fs.rmSync(data, { recursive: true, force: true });
  }
  console.log('─'.repeat(70));
  console.log(`  ${passed}/${passed + failed} checks passed · screenshots in ${SHOTS}\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); process.exit(1); });

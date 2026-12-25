'use strict';
/* global window */

// Browser harness for the S8 tests (not a test file: the glob only runs *.test.js).
// One call = one throwaway server (test/helpers/server.js: 127.0.0.1, temp HOME, temp data dir)
// and one headless Chrome with a fresh profile. Every request that is not to 127.0.0.1 is
// aborted and recorded, so no test touches the network. The system's folder dialog is refused:
// it would open on the screen of whoever sits at this computer, and what they choose there would
// become a project of the test. No browser is ever downloaded:
// CHROMIUM_PATH (or an installed Playwright browser) is used, and when there is none the
// caller skips with skipReason().

const fs = require('node:fs');
const path = require('node:path');
const browserAvailable = require('../../scripts/browser-available');
const { startServer } = require('../helpers/server');

/** @returns {string | false} a reason to skip, or false when a browser can be launched. */
function skipReason() {
  return browserAvailable() ? false : 'no browser installed (set CHROMIUM_PATH or install a Playwright browser)';
}

/**
 * @template T
 * @param {(ctx: {
 *   srv: import('../helpers/server').Server,
 *   page: import('playwright').Page,
 *   context: import('playwright').BrowserContext,
 *   blocked: string[],
 *   errors: string[],
 *   makeProject: (name: string, files: Record<string, string>) => Promise<{ id: string, dir: string }>,
 * }) => Promise<T>} fn
 * @param {{ before?: (page: import('playwright').Page) => Promise<void>, startPath?: string, waitReady?: boolean, env?: Record<string, string>, device?: string }} [opts]
 *   `env` is added to the server's environment, such as llmEnv(llm) of test/helpers/fake-llm.js;
 *   `device` is a phone that Playwright knows, such as 'Pixel 7'
 * @returns {Promise<T>}
 */
async function withApp(fn, opts = {}) {
  const { chromium, devices } = require('playwright');
  const srv = await startServer({ env: opts.env });
  /** @type {import('playwright').Browser | null} */
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const context = await browser.newContext(opts.device ? devices[opts.device] : { viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    /** @type {string[]} */ const blocked = [];
    /** @type {string[]} */ const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', (route) => {
      const url = route.request().url();
      let host = ''; let pathname = '';
      try { ({ hostname: host, pathname } = new URL(url)); } catch { /* odd url */ }
      if (pathname === '/api/system/pick-folder') return route.fulfill({ status: 501, contentType: 'application/json', body: '{"success":false,"error":"No system dialog in tests","code":"UNSUPPORTED"}' });
      if (host === '127.0.0.1') return route.continue();
      blocked.push(url);
      return route.abort();
    });
    if (opts.before) await opts.before(page);
    await page.goto(srv.base + (opts.startPath || '/'), { waitUntil: 'load' });
    if (opts.waitReady !== false) await page.waitForFunction(() => /** @type {any} */ (window).__swarmReady === true, null, { timeout: 20000 });
    /** @type {(name: string, files: Record<string, string>) => Promise<{ id: string, dir: string }>} */
    const makeProject = async (name, files) => {
      const dir = path.join(srv.home, name);
      fs.mkdirSync(dir, { recursive: true });
      for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text);
      const r = await srv.request('POST', '/api/projects', { body: { folderPath: dir, name } });
      if (!r.json || !r.json.project) throw new Error(`project create failed: ${r.status} ${r.text}`);
      return { id: r.json.project.id, dir };
    };
    return await fn({ srv, page, context, blocked, errors, makeProject });
  } finally {
    if (browser) await browser.close().catch(() => {});
    // stop() ends the server, then removes the temp folder; a late write can make that remove fail once. The folder is a temp one, so retry, then let it go.
    for (let i = 0; i < 4; i++) {
      try { await srv.stop(); break; } catch { if (i === 3) break; await new Promise((r) => setTimeout(r, 250)); }
    }
  }
}

/** Poll a node-side condition. @param {() => boolean | Promise<boolean>} cond @param {string} what @param {number} [ms] */
async function until(cond, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** A promise you resolve from outside. @returns {{ promise: Promise<void>, resolve: () => void }} */
function gate() {
  /** @type {() => void} */ let resolve = () => {};
  const promise = new Promise((r) => { resolve = () => r(undefined); });
  return { promise, resolve };
}

module.exports = { withApp, skipReason, until, gate };

'use strict';

// Lists the Express routes of server.js. Run it as `npm run routes` (prints the list and the
// count) or call listRoutes() from a test. server.js is loaded in a child process with the same
// scrubbed environment as every other harness server, on a free port, and stopped at once.
// Slice S11 compares docs/api.md with this count.

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { REPO, freePort, makeSandbox, scrubbedEnv } = require('./server');

/** Child mode: load the app, print ROUTES <json>, exit. */
function child() {
  const { app, server } = require(path.join(REPO, 'server.js'));
  /** @type {string[]} */
  const out = [];
  /** @param {any[]} stack @param {string} prefix */
  function walk(stack, prefix) {
    for (const layer of stack) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]).map((m) => m.toUpperCase());
        for (const m of methods) out.push(`${m} ${prefix}${layer.route.path}`);
      } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
        const mount = layer.regexp && !layer.regexp.fast_slash
          ? layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)\$?$/, '').replace(/\\\//g, '/')
          : '';
        walk(layer.handle.stack, prefix + mount);
      }
    }
  }
  walk(app._router.stack, '');
  console.log('ROUTES ' + JSON.stringify(out));
  server.close();
  process.exit(0);
}

/** @returns {Promise<string[]>} one "METHOD /path" entry per Express route */
async function listRoutes() {
  const box = makeSandbox();
  try {
    const port = await freePort();
    const env = scrubbedEnv({ home: box.home, dataDir: box.dataDir, extra: { PORT: String(port), BIND_HOST: '127.0.0.1' } });
    const r = spawnSync(process.execPath, [__filename, '--child'], { cwd: REPO, env, encoding: 'utf8', timeout: 60000 });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('ROUTES '));
    if (!line) throw new Error('route listing failed:\n' + (r.stderr || r.stdout || '').slice(-2000));
    return JSON.parse(line.slice('ROUTES '.length));
  } finally {
    box.cleanup();
  }
}

module.exports = { listRoutes };

if (require.main === module) {
  if (process.argv[2] === '--child') child();
  else listRoutes().then((routes) => {
    for (const r of routes) console.log(r);
    console.log(`Express routes: ${routes.length}`);
  }).catch((e) => { console.error(e.message); process.exit(1); });
}

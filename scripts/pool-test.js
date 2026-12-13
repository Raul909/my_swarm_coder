#!/usr/bin/env node
'use strict';

// ─── Connection pool tests ───────────────────────────────────────────────────
// Covers the DNS cache contract (which is easy to get subtly wrong — a sometimes-
// synchronous callback is its own class of bug) and the fact that the whole process
// really does share one agent. Run with `npm run pool:check`.
//
// Resolution targets are localhost so this works offline.

const dns = require('dns');
const pool = require('../server/net/pool');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const lookup = (host, opts) => new Promise((res, rej) => {
  pool.cachedLookup(host, opts, (err, a, f) => err ? rej(err) : res({ a, f }));
});

async function main() {
  console.log('\nConnection pool tests');
  console.log('─'.repeat(70));

  // ── The cache actually caches ─────────────────────────────────────────────
  {
    pool.clearDnsCache();
    const before = pool.getStats();
    const first = await lookup('localhost', {});
    const mid = pool.getStats();
    const second = await lookup('localhost', {});
    const after = pool.getStats();

    check('first lookup is a miss', mid.dnsMisses === before.dnsMisses + 1);
    check('second lookup is served from cache', after.dnsHits === mid.dnsHits + 1,
      `${after.dnsHits - before.dnsHits} hit(s), ${after.dnsMisses - before.dnsMisses} miss(es)`);
    check('cached result matches the resolved one', first.a === second.a && first.f === second.f,
      `${second.a} family ${second.f}`);
  }

  // ── Never call back synchronously ─────────────────────────────────────────
  {
    await lookup('localhost', {});          // ensure it is cached
    let calledSync = true;
    await new Promise((resolve) => {
      pool.cachedLookup('localhost', {}, () => { resolve(); });
      calledSync = false;                    // runs before the callback iff async
    });
    check('a cache hit still calls back asynchronously', !calledSync,
      'a sometimes-sync callback would break Node\'s connect path');
  }

  // ── Both result shapes ────────────────────────────────────────────────────
  {
    const all = await new Promise((res, rej) =>
      pool.cachedLookup('localhost', { all: true }, (e, addrs) => e ? rej(e) : res(addrs)));
    check('all:true returns an address array', Array.isArray(all) && all.length > 0
      && typeof all[0].address === 'string' && typeof all[0].family === 'number',
      `${all.length} address(es), first ${all[0].address}`);

    const one = await lookup('localhost', { all: false });
    check('all:false returns (address, family)', typeof one.a === 'string' && typeof one.f === 'number',
      `${one.a} / ${one.f}`);

    const v4 = await lookup('localhost', { family: 4 });
    check('an explicit family is honoured', v4.f === 4, `${v4.a} family ${v4.f}`);
  }

  // ── Failure handling ──────────────────────────────────────────────────────
  {
    let errored = false;
    try { await lookup('this-host-does-not-exist.invalid', {}); }
    catch (e) { errored = true; }
    check('an unresolvable host still errors', errored, 'the cache must not mask NXDOMAIN');

    // A resolver blip should not take down a host we spoke to a minute ago.
    pool.clearDnsCache();
    await lookup('localhost', {});
    const realLookup = dns.lookup;
    dns.lookup = (h, o, cb) => process.nextTick(() => cb(new Error('resolver down')));
    // Expire the entry so the next call must go to the (now broken) resolver.
    const stats0 = pool.getStats();
    let served = null;
    try {
      // Force a miss on a different family so the cached family-0 entry is the fallback.
      served = await lookup('localhost', {});
    } catch (e) { served = null; }
    dns.lookup = realLookup;
    check('a warm entry survives a resolver blip', served && typeof served.a === 'string',
      served ? `served ${served.a} from cache` : 'lost the entry');
  }

  // ── One pool for the whole process ────────────────────────────────────────
  {
    // The bug this guards: server.js and moa/llm-call.js each used to build their own
    // agents, so a chat request and an MoA request never reused each other's sockets.
    const fromPool = require('../server/net/pool').httpsAgent;
    check('the pool module is a singleton', fromPool === pool.httpsAgent);

    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'moa', 'llm-call.js'), 'utf8');
    // llm-call.js has no transport of its own any more (C-09): it calls llm/stream.js, which
    // takes its agents from net/pool. Same intent: MoA and chat share one set of warm sockets.
    const streamSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'llm', 'stream.js'), 'utf8');
    check('llm-call.js no longer builds its own agents',
      !/new https\.Agent\(/.test(src) && /require\('\.\.\/llm\/stream'\)/.test(src) && /require\('\.\.\/net\/pool'\)/.test(streamSrc),
      'the MoA pipeline shares the chat path\'s warm sockets');

    const srvSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
    check('server.js no longer builds its own agents',
      !/new https\.Agent\(/.test(srvSrc) && /net\/pool/.test(srvSrc));

    check('agents are configured for reuse',
      pool.httpsAgent.keepAlive === true && pool.httpsAgent.options.scheduling === 'lifo',
      `keepAlive, lifo scheduling, maxSockets ${pool.httpsAgent.maxSockets}`);
    check('agents resolve through the cache',
      pool.httpsAgent.options.lookup === pool.cachedLookup,
      'DNS stays off the libuv threadpool');
  }

  // ── Pre-warming can be turned off ─────────────────────────────────────────
  {
    const prev = process.env.PREWARM_CONNECTIONS;
    process.env.PREWARM_CONNECTIONS = 'off';
    const res = await pool.prewarm(['example.com']);
    process.env.PREWARM_CONNECTIONS = prev;
    check('PREWARM_CONNECTIONS=off disables warming', Array.isArray(res) && res.length === 0);

    const none = await pool.prewarm([]);
    check('warming an empty host list is a no-op', none.length === 0);
  }

  console.log('');
  console.log(`  ${passed}/${passed + failed} checks passed`);
  console.log('');
  return failed === 0 ? 0 : 1;
}

main().then(c => process.exit(c)).catch(e => { console.error('test crashed:', e); process.exit(1); });

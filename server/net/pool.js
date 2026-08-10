'use strict';

// ─── Shared connection pool ──────────────────────────────────────────────────
// One place that owns outbound sockets, for three reasons.
//
// 1. There were two pools. server.js kept an https.Agent for streamLLM and
//    moa/llm-call.js kept a second one for the agent pipeline. Two agents means two
//    socket pools and two TLS session caches, so a chat request and an MoA request in
//    the same session never reused each other's connection — each paid its own
//    handshake. Measured cold connect on this machine: Groq 75ms (39 tcp + 36 tls),
//    NVIDIA 45ms, OpenRouter 75ms. Sharing one pool halves the occasions we pay it.
//
// 2. DNS was on the libuv threadpool. Node's http/https default to dns.lookup(), which
//    runs on the same 4-thread pool as every fs read, so project indexing can queue in
//    front of a provider connection. Measured penalty under fs load: 2ms → 3.5-8ms.
//    Small, but it is also pure repetition — nine hostnames, resolved over and over.
//    A TTL cache removes both the repetition and the threadpool dependency.
//
// 3. The first request after startup always paid a cold handshake. Pre-warming the
//    providers that actually have keys moves that cost off the path the user is
//    watching, which is exactly when they are paying most attention.

const dns = require('dns');
const http = require('http');
const https = require('https');
const logger = require('../logger');
const settings = require('../settings');

const dnsTtlMs = () => settings.get('network.dnsCacheTtlMs');

const dnsCache = new Map();   // `${hostname}|${family}` → { addresses, at }
const stats = { dnsHits: 0, dnsMisses: 0, dnsErrors: 0, prewarmed: 0, prewarmFailed: 0 };

function deliver(addresses, options, callback) {
  if (options && options.all) return callback(null, addresses);
  const first = addresses[0];
  callback(null, first.address, first.family);
}

/**
 * Drop-in replacement for dns.lookup with a TTL cache. Handed to the agents so every
 * connection they open resolves from memory instead of the threadpool.
 */
function cachedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  options = options || {};

  const family = options.family || 0;
  const key = `${hostname}|${family}`;
  const hit = dnsCache.get(key);

  if (hit && Date.now() - hit.at < dnsTtlMs()) {
    stats.dnsHits++;
    // Always resolve asynchronously — a sometimes-sync callback is a class of bug all
    // by itself, and Node's connect path does not expect one.
    return process.nextTick(() => deliver(hit.addresses, options, callback));
  }

  stats.dnsMisses++;
  dns.lookup(hostname, { family, all: true, hints: options.hints }, (err, addresses) => {
    if (err || !addresses || !addresses.length) {
      stats.dnsErrors++;
      // Serve a stale entry rather than failing the request outright: a resolver blip
      // should not take down a provider we were talking to a minute ago.
      if (hit) return deliver(hit.addresses, options, callback);
      return callback(err || new Error(`No address for ${hostname}`));
    }
    dnsCache.set(key, { addresses, at: Date.now() });
    deliver(addresses, options, callback);
  });
}

const agentOptions = {
  keepAlive: true,
  keepAliveMsecs: 30000,   // TCP keep-alive probes, which also hold NAT state open
  maxSockets: 128,
  maxFreeSockets: 32,
  scheduling: 'lifo',      // reuse the hottest socket, letting the coldest ones lapse
  lookup: cachedLookup,
};

const httpsAgent = new https.Agent(agentOptions);
const httpAgent = new http.Agent(agentOptions);

/**
 * Open a connection so it is already established when the first real request arrives.
 * A HEAD to / is the cheapest thing that leaves a socket in the agent's free pool; the
 * status code is irrelevant — 401 or 404 establishes the connection just as well as 200.
 */
function warmHost(hostname, { port = 443, path = '/', timeout = 5000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = https.request({ hostname, port, path, method: 'HEAD', agent: httpsAgent, timeout }, (res) => {
      res.resume();
      res.on('end', () => { stats.prewarmed++; resolve({ hostname, ok: true, ms: Date.now() - t0 }); });
    });
    req.on('error', (e) => { stats.prewarmFailed++; resolve({ hostname, ok: false, error: e.message }); });
    req.on('timeout', () => { req.destroy(); stats.prewarmFailed++; resolve({ hostname, ok: false, error: 'timeout' }); });
    req.end();
  });
}

/**
 * Warm every host in `hostnames`, in parallel and best-effort. Never rejects: a provider
 * that is unreachable at boot is the router's problem, not the pool's.
 */
async function prewarm(hostnames = []) {
  if (process.env.PREWARM_CONNECTIONS === 'off' || !hostnames.length) return [];
  const results = await Promise.all([...new Set(hostnames)].map(h => warmHost(h)));
  const ok = results.filter(r => r.ok);
  if (ok.length) {
    logger.info('Pre-warmed provider connections', {
      warmed: ok.map(r => `${r.hostname}(${r.ms}ms)`).join(', '),
      failed: results.filter(r => !r.ok).map(r => r.hostname).join(', ') || 'none',
    });
  }
  return results;
}

function getStats() {
  return {
    ...stats,
    dnsCached: dnsCache.size,
    dnsTtlMs: dnsTtlMs(),
    sockets: Object.keys(httpsAgent.sockets).length,
    freeSockets: Object.values(httpsAgent.freeSockets).reduce((n, arr) => n + arr.length, 0),
  };
}

function clearDnsCache() { dnsCache.clear(); }

module.exports = { httpsAgent, httpAgent, cachedLookup, prewarm, warmHost, getStats, clearDnsCache };

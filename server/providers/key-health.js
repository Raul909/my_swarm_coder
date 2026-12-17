'use strict';

// ─── Key health check ────────────────────────────────────────────────────────
// Verifies every key the caller can see, in parallel, without spending completion quota:
// an authenticated GET on the provider's /models listing. (The legacy keys-manager pinged
// NVIDIA with a chat completion against a model that reached end-of-life on 2026-08-26,
// so every NVIDIA key reported "error" no matter how healthy it was.)

const http = require('http');
const https = require('https');
const registry = require('./provider-registry');
const endpoints = require('./endpoints');
const pool = require('../net/pool');
const { isOffline } = require('./availability');

function probe(provider, acct) {
  const ep = endpoints.get(provider);
  const t0 = Date.now();
  if (ep.subprocess) {
    const v = require('../claude/cli').version();
    return Promise.resolve({ ok: !!v, code: v ? 200 : 0, message: v ? `Claude Code ${v}` : 'claude CLI not found', latencyMs: Date.now() - t0 });
  }
  if (ep.local) {
    return new Promise((resolve) => {
      const req = http.request({ hostname: '127.0.0.1', port: 11434, path: '/api/tags', timeout: 2000, agent: pool.httpAgent }, (res) => {
        res.resume();
        res.on('end', () => resolve({ ok: res.statusCode === 200, code: res.statusCode, message: res.statusCode === 200 ? 'Running' : 'Offline', latencyMs: Date.now() - t0 }));
      });
      req.on('error', () => resolve({ ok: false, code: 0, message: 'Ollama is not running', latencyMs: Date.now() - t0 }));
      req.on('timeout', () => req.destroy());
      req.end();
    });
  }
  // Only an endpoint that refuses a bad key proves anything: OpenRouter's model listing is
  // public, so a made-up key got 200 there and showed "healthy". `keyPath` names the one
  // that checks the key; without any path the key is reported as unchecked, never healthy.
  const pathName = ep.keyPath || ep.modelsPath || ep.healthPath;
  if (!pathName) return Promise.resolve({ ok: false, unchecked: true, code: 0, message: 'Not checked: this provider has no free key check', latencyMs: 0 });
  const isHttp = ep.protocol === 'http';
  return new Promise((resolve) => {
    const req = (isHttp ? http : https).request({
      hostname: ep.host, port: ep.port || (isHttp ? 80 : 443), path: pathName, method: 'GET', timeout: 7000, agent: isHttp ? pool.httpAgent : pool.httpsAgent,
      headers: { Authorization: `Bearer ${acct.key}` },
    }, (res) => {
      res.resume();
      res.on('end', () => {
        const code = res.statusCode;
        const ok = code >= 200 && code < 300;
        resolve({
          ok, code, latencyMs: Date.now() - t0,
          message: ok ? 'Active' : code === 401 || code === 403 ? 'Rejected — key invalid or revoked' : code === 429 ? 'Rate limited' : `HTTP ${code}`,
        });
      });
    });
    req.on('error', (e) => resolve({ ok: false, code: 0, message: isOffline(e) ? `No internet connection: ${ep.name} could not be reached` : e.message, latencyMs: Date.now() - t0 }));
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.end();
  });
}

async function checkAll(owner) {
  const visible = registry.describe(owner);
  const jobs = [];
  for (const [provider, rows] of Object.entries(visible)) {
    for (const row of rows) {
      const acct = (registry.accounts[provider] || []).find((a) => a.id === row.id);
      if (!acct) continue;
      jobs.push(probe(provider, acct).then((r) => {
        if (!r.ok && (r.code === 401 || r.code === 403)) registry.report(provider, acct.id, false, r.code, r.latencyMs);
        if (r.code === 429) registry.report(provider, acct.id, false, 429, r.latencyMs);
        return {
          id: acct.id, name: acct.label || acct.envVar || acct.id, provider, masked: acct.masked,
          source: acct.source, mine: !!acct.owner,
          status: r.ok ? 'healthy' : r.unchecked ? 'unchecked' : r.code === 429 ? 'cooldown' : 'error',
          httpCode: r.code, latencyMs: r.latencyMs, message: r.message,
        };
      }));
    }
  }
  return Promise.all(jobs);
}

/**
 * Providers that checkAll() has nothing to probe, with the reason. (A key that exists is
 * always probed, so the only reason left is that no key is visible to this caller.)
 */
function skippedProviders(owner) {
  const visible = registry.describe(owner);
  return endpoints.list()
    .filter((provider) => !(visible[provider] || []).length)
    .map((provider) => ({ provider, reason: provider === 'ollama' ? 'Ollama is not set up' : 'no key configured' }));
}

module.exports = { checkAll, probe, skippedProviders };

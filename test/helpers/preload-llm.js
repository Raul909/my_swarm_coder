'use strict';

// Loaded into a test server with NODE_OPTIONS=--require: two fake providers on
// 127.0.0.1:$FAKE_PORT for the real router to choose between, and the stand-in embeddings.
// The keys are made-up strings; nothing here talks to a real provider.

require('./mock-embedder');

// Computed path on purpose: tsc follows literal require() calls into server/**, which is not typed yet.
/** @param {string} p @returns {any} */
const load = (p) => require(require('node:path').join(__dirname, '..', '..', p));

const endpoints = load('server/providers/endpoints');
const registry = load('server/providers/provider-registry');
const router = load('server/provider-router');

/** @type {Record<string, Array<{ id: string, role: string, tier: number, ctx: number }>>} */
const MODELS = {
  fakeone: [{ id: 'one-coder-large', role: 'coder', tier: 1, ctx: 131072 }, { id: 'one-general', role: 'general', tier: 1, ctx: 131072 }],
  faketwo: [{ id: 'two-reasoning', role: 'reasoning', tier: 1, ctx: 131072 }, { id: 'two-general', role: 'general', tier: 1, ctx: 131072 }],
};
for (const [name, models] of Object.entries(MODELS)) {
  endpoints.ENDPOINTS[name] = {
    name: `Fake ${name}`, host: '127.0.0.1', port: Number(process.env.FAKE_PORT), protocol: 'http',
    path: `/${name}/v1/chat/completions`, modelsPath: `/${name}/v1/models`, usage: false, models,
  };
  router.providers[name] = { name: `Fake ${name}`, capabilities: { vision: false }, status: 'healthy', latencyMs: 0, lastError: null, consecutiveFailures: 0 };
  router._lastProbe[name] = Date.now();   // the health probe speaks https only
  registry.accounts[name] = [];
  registry.addKey(name, `test-key-${name}`, { persist: false });
}

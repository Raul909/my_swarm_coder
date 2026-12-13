'use strict';

// Loaded into a test server with NODE_OPTIONS=--require, so the server answers chat requests from
// a fake provider on 127.0.0.1:$FAKE_PORT instead of a real one. Used by the C-10 test only.
// The key is a made-up string; nothing here talks to a real provider.

// Computed path on purpose: tsc follows literal require() calls into server/**, which is not typed yet.
/** @param {string} p @returns {any} */
const load = (p) => require(require('node:path').join(__dirname, '..', '..', p));

const endpoints = load('server/providers/endpoints');
const registry = load('server/providers/provider-registry');
const router = load('server/provider-router');

const port = Number(process.env.FAKE_PORT);
endpoints.ENDPOINTS.fake = {
  name: 'Fake', host: '127.0.0.1', port, protocol: 'http', path: '/v1/chat/completions',
  modelsPath: '/v1/models', usage: false,
  models: [{ id: 'm1', role: 'general', tier: 1, ctx: 32768 }],
};
router.providers.fake = { name: 'Fake', capabilities: { vision: false }, status: 'healthy', latencyMs: 0, lastError: null, consecutiveFailures: 0 };
registry.accounts.fake = [];
registry.addKey('fake', 'test-key-1', { persist: false });
router.selectProvider = () => ({ providerName: 'fake', keyObj: registry.nextKey('fake'), model: 'm1', task: { label: 'test' }, decision: null });

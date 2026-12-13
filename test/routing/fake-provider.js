'use strict';

// A fake OpenAI-compatible provider for the routing tests: a node:http server on a free
// 127.0.0.1 port that the test starts itself. It can drop the socket, cut a stream, answer
// 400/401/408/429 or send reasoning-only chunks. Keys in tests are made-up strings such as
// "test-key-1"; nothing here ever talks to a real provider.

const http = require('node:http');
// Computed path on purpose: tsc follows literal require() calls into server/**, which is not typed yet.
/** @param {string} p @returns {any} */
const load = (p) => require(require('node:path').join(__dirname, '..', '..', p));

const endpoints = load('server/providers/endpoints');

/** One SSE frame. @param {unknown} obj */
const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
/** @param {string} text @param {string | null} [finish] */
const content = (text, finish = null) => frame({ choices: [{ delta: { content: text }, finish_reason: finish }] });
/** @param {string} text */
const reasoning = (text) => frame({ choices: [{ delta: { reasoning_content: text } }] });
const DONE = 'data: [DONE]\n\n';

/**
 * Start a fake provider.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, n: number, body: string) => void} handler
 * @returns {Promise<{ port: number, requests: Array<{ url: string, auth: string | undefined, body: string }>, close: () => Promise<void> }>}
 */
async function startFake(handler) {
  /** @type {Array<{ url: string, auth: string | undefined, body: string }>} */
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ url: req.url || '', auth: req.headers.authorization, body });
      handler(req, res, requests.length, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    port: addr.port,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** Answer with a clean SSE stream that ends with finish_reason and [DONE]. @param {import('node:http').ServerResponse} res @param {string} text */
function ok(res, text = 'ok text') {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(content(text.slice(0, 3)));
  res.write(content(text.slice(3), 'stop'));
  res.end(DONE);
}

/** Answer with a JSON error status. @param {import('node:http').ServerResponse} res @param {number} status @param {Record<string, string>} [headers] */
function fail(res, status, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: { message: `fake ${status}` } }));
}

/**
 * Make `name` a provider the code can reach: an entry in the wire table and in the router.
 * @param {string} name
 * @param {number} port
 * @param {Record<string, unknown>} [extra]
 * @returns {() => void} undo
 */
function register(name, port, extra = {}) {
  endpoints.ENDPOINTS[name] = {
    name: `Fake ${name}`, host: '127.0.0.1', port, protocol: 'http', path: '/v1/chat/completions',
    modelsPath: '/v1/models', usage: false,
    models: [{ id: 'm1', role: 'general', tier: 1, ctx: 32768 }, { id: 'm2', role: 'general', tier: 1, ctx: 32768 }],
    ...extra,
  };
  const router = load('server/provider-router');
  router.providers[name] = { name: `Fake ${name}`, capabilities: { vision: false }, status: 'healthy', latencyMs: 0, lastError: null, consecutiveFailures: 0 };
  return () => { delete endpoints.ENDPOINTS[name]; delete router.providers[name]; };
}

/** @param {number} ms @param {unknown} value */
const after = (ms, value) => new Promise((resolve) => { setTimeout(() => resolve(value), ms).unref(); });

module.exports = { startFake, register, ok, fail, frame, content, reasoning, DONE, after };

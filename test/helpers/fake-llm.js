// @ts-nocheck
// (the script of a fake model is free-form)
'use strict';

// A fake model for tests that need a whole server. It answers from a script, plays every role of
// a Multi-agent run (it knows the role by the system prompt) and records what it was sent.
// The server reaches it through preload-llm.js. Nothing here talks to a real provider.

const http = require('node:http');
const path = require('node:path');
const { startServer } = require('./server');

const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const ROLES = { Planner: 'planner', Research: 'research', Coding: 'coding', Math: 'math', Writing: 'writing', Critic: 'critic', Aggregator: 'aggregator' };
const roleOf = (system) => ROLES[(/You are the MoA (\w+)/.exec(system) || [])[1]] || 'chat';

/**
 * Start the fake model. `script[role]` is the answer: a string, `{ text, finish, delay, reasoning }`,
 * `{ status }` for an HTTP error, or a function of the request that returns one of these.
 * `seen` lists the requests: { role, provider, model, messages, text, n }.
 */
async function startFakeLlm(script = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      if (/models$/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
      const { messages, model } = JSON.parse(body);
      const role = roleOf((messages.find((m) => m.role === 'system') || {}).content || '');
      const rec = { role, provider: req.url.split('/')[1], model, messages, text: messages.map((m) => m.content).join('\n'), n: seen.filter((x) => x.role === role).length + 1 };
      seen.push(rec);
      let out = typeof script[role] === 'function' ? script[role](rec) : script[role];
      if (out === undefined) out = `(${role} answer)`;
      if (typeof out === 'string') out = { text: out };
      if (out.status) { res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `fake ${out.status}` } })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (out.reasoning) res.write(frame({ choices: [{ delta: { reasoning_content: out.reasoning } }] }));
      for (const piece of out.text.match(/[\s\S]{1,60}/g) || []) {
        if (res.destroyed) return;
        res.write(frame({ choices: [{ delta: { content: piece } }] }));
        if (out.delay) await new Promise((r) => { setTimeout(r, out.delay); });
      }
      res.write(frame({ choices: [{ delta: {}, finish_reason: out.finish || 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    port: server.address().port, seen, script,
    of: (role) => seen.filter((x) => x.role === role),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/** The environment that makes a test server use the fake model. */
const llmEnv = (llm) => ({ NODE_OPTIONS: `--require ${path.join(__dirname, 'preload-llm.js')}`, FAKE_PORT: String(llm.port) });

/** Run fn(server, llm) with a server that answers from `script`. */
async function withLlm(script, fn, opts = {}) {
  const llm = await startFakeLlm(script);
  try {
    const srv = await startServer({ ...opts, env: { ...(opts.env || {}), ...llmEnv(llm) } });
    try { return await fn(srv, llm); } finally { await srv.stop(); }
  } finally { await llm.close(); }
}

/** POST and collect the events of a streamed answer. */
async function events(srv, urlPath, body, { headers = {}, signal } = {}) {
  const res = await fetch(srv.base + urlPath, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  return (await res.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
}

module.exports = { startFakeLlm, llmEnv, withLlm, events };

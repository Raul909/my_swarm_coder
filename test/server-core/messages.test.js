'use strict';

// What a person gets when a message cannot be answered: a key pasted into it, or no provider.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { withServer } = require('../helpers/server');

const KEY = 'gsk_aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY';

/** Every text file under a folder, joined. @param {string} dir @returns {string} */
function allText(dir) {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'latin1')).join('\n');
}

test('a message that holds an API key is refused on every route, and kept nowhere', () => withServer(async (srv) => {
  for (const [route, field] of [
    ['/api/chat/stream', 'message'], ['/api/moa/stream', 'message'], ['/api/dispatch', 'message'],
    ['/api/agents/sessions/any/messages', 'prompt'], ['/api/claude/sessions/any/messages', 'prompt'],
  ]) {
    const r = await srv.request('POST', route, { body: { [field]: `use ${KEY} please` } });
    assert.equal(r.status, 400, route);
    assert.equal(r.json.code, 'KEY_IN_MESSAGE', route);
    assert.equal(r.json.provider, 'groq', route);
    assert.match(r.json.error, /looks like a Groq API key, so it was not sent\. Add it under Settings/);
    assert.ok(!r.text.includes(KEY), `${route} does not repeat the key`);
  }
  const d = (await srv.request('POST', '/api/keys/detect', { body: { text: `x ${KEY}` } })).json;
  assert.deepEqual([d.found, d.provider, d.key], [true, 'groq', KEY]);
  assert.equal((await srv.request('POST', '/api/keys/detect', { body: { text: 'What is a string?' } })).json.found, false);
  assert.ok(!allText(srv.dataDir).includes(KEY), 'the key is not in the data folder');
}));

test('with no key at all, chat and multi-agent say how to get one', () => withServer(async (srv) => {
  for (const route of ['/api/chat/stream', '/api/moa/stream']) {
    const r = await srv.request('POST', route, { body: { message: 'What is a string?' } });
    const last = r.text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).find((e) => e.error);
    assert.ok(last, `${route} ends with an error event`);
    assert.equal(last.code, 'NO_PROVIDER', route);
    assert.match(last.error, /Add an API key \(Groq has a free one\)/);
  }
}));

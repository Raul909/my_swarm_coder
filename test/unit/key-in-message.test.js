'use strict';

// An API key pasted into a message is recognised, and ordinary text is not taken for one
// (server/utils/key-in-message.js). Every key here is made up.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { findKey, hideKeys } = require('../../server/utils/key-in-message');

const R = 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY';

test('keys of the providers Swarm offers are found inside a sentence', () => {
  for (const [key, provider] of /** @type {Array<[string, string | null]>} */ ([
    [`gsk_${R}`, 'groq'], [`AIza${R}abc`, 'gemini'], [`nvapi-${R}`, 'nvidia'], [`sk-or-v1-${R}`, 'openrouter'],
    [`sk-ant-api03-${R}`, null], [`sk-proj-${R}`, 'openai'], [`hf_${R}`, 'hf'], [`xai-${R}`, 'xai'],
    [`pplx-${R}`, 'perplexity'], [`fw_${R}`, 'fireworks'], [`sk-${R}`, null],
  ])) {
    const found = findKey(`my key is "${key}", use it`);
    assert.ok(found, `${key.slice(0, 8)}… is found`);
    assert.equal(found.key, key);
    assert.equal(found.provider, provider);
    assert.equal(hideKeys(`a ${key} b`), 'a [API key removed] b');
  }
});

test('ordinary text, code and placeholders are not keys', () => {
  for (const text of [
    'String', 'What does gsk_ mean?', 'GROQ_API_KEY=gsk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', 'sk-your-key-here',
    '.task-list-item-with-a-very-long-class-name-in-css { }', 'the risk-assessment-of-a-very-long-project-name',
    'commit 50404bb7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', 'https://example.com/a/very/long/path/to/some/page?id=1234567890',
    '<div class="mask-image-linear-gradient-something">', '',
  ]) {
    assert.equal(findKey(text), null, text);
    assert.equal(hideKeys(text), text);
  }
  assert.equal(findKey(undefined), null);
  assert.equal(findKey({ text: 'x' }), null);
});

'use strict';

// Slice S5: extensions, tools, scraper. One test per confirmed bug id (todo until fixed).

const assert = require('node:assert/strict');
const { bug, pending } = require('../helpers/bug');
const { src } = require('../helpers/files');

bug('V-03', 'a tar that unpacks beyond the size cap is refused before extraction', () => {
  pending('build a small tar whose entries sum past the cap, install it, expect refusal (extensions/index.js:290-309)');
});

bug('V-09-custom', 'corrupt custom-agent and tools files are kept as .bad and not overwritten', () => {
  pending('seed .swarm/agents/custom.json and the tools file with "{bad", save once, expect .bad copies (custom-store.js:17, tools.js:24)');
});

bug('V-20-custom', 'a custom agent whose command is a shell interpreter is refused', () => {
  assert.match(src('server/agents/custom-store.js'), /\b(bash|zsh|sh)\b[^\n]*(refuse|reject|deny|blocked|not allowed)/i,
    'custom-store.js has no shell-interpreter refusal');
});

bug('V-31', 'the scraper follows at most 5 redirects and never to a private or loopback host', () => {
  pending('serve a 302 chain on 127.0.0.1 and call the fetcher, expect a refusal (moa/lead-scraper.js:145, agents/tools.js:60-67)');
});

bug('V-37-aider', 'the aider catalog entry does not pass --yes-always in read-only mode', () => {
  assert.ok(!/--yes-always/.test(src('server/extensions/catalog/aider/swarm-extension.json')),
    'the aider catalog entry always passes --yes-always');
});

bug('V-38', 'installing an extension needs a confirmation that lists its commands', () => {
  pending('click-level check in the UI plus server-side arg validation (extensions/index.js:87, public/js/extensions.js:76)');
});

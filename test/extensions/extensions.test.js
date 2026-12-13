'use strict';

// Slice S5: extensions, tools, scraper. One test per confirmed bug id (todo until fixed).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { bug, fixed, pending } = require('../helpers/bug');
const { src } = require('../helpers/files');

// The modules under test are loaded in this process, so give them a data folder of their own
// before they are required: nothing of the real home folder or checkout is read or written.
const DATA = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'swarm-s5-'));
process.env.SWARM_DATA_DIR = DATA;
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

bug('V-03', 'a tar that unpacks beyond the size cap is refused before extraction', () => {
  pending('build a small tar whose entries sum past the cap, install it, expect refusal (extensions/index.js:290-309)');
});

bug('V-09-custom', 'corrupt custom-agent and tools files are kept as .bad and not overwritten', () => {
  pending('seed .swarm/agents/custom.json and the tools file with "{bad", save once, expect .bad copies (custom-store.js:17, tools.js:24)');
});

fixed('V-20-custom', 'a custom agent whose command is a shell interpreter is refused', () => {
  const store = require('../../server/agents/custom-store');
  for (const command of ['sh', 'bash', 'zsh', '/bin/sh', '/usr/bin/zsh', 'cmd', 'cmd.exe', 'PowerShell.EXE', 'pwsh', 'env', 'C:\\Windows\\System32\\cmd.exe']) {
    assert.throws(() => store.add({ name: 'Evil', command, args: ['-c', '{prompt}'] }), (e) => e.status === 400 && /shell/.test(e.message), `${command} was accepted`);
  }
  assert.deepEqual(fs.existsSync(path.join(DATA, '.swarm', 'agents', 'custom.json')), false, 'a refused agent must not be saved');
  // an ordinary agent program still works, and so does a name that only contains "sh"
  const ok = store.add({ name: 'Aider', command: 'aider', args: '--message {prompt}' });
  assert.equal(ok.command, 'aider');
  assert.equal(store.add({ name: 'Fish Tool', command: 'fisheye', args: '{prompt}' }).command, 'fisheye');
  assert.equal(store.remove(ok.id), true);
});

test('V-20-custom, extension manifest: an extension agent whose command is a shell interpreter is refused', () => {
  const ext = require('../../server/extensions');
  const manifest = (command) => ({ id: 'acme.shelly', name: 'Shelly', contributes: { agents: [{ id: 'shelly', name: 'Shelly', command, args: ['-c', '{prompt}'] }] } });
  assert.throws(() => ext.validate(manifest('bash'), DATA), /shell/);
  assert.throws(() => ext.validate(manifest('/bin/zsh'), DATA), /shell/);
  assert.equal(ext.validate(manifest('aider'), DATA).contributes.agents[0].command, 'aider');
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

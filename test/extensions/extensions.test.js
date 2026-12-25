'use strict';

// Slice S5: extensions, tools, scraper. One test per confirmed bug id, all fixed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { fixed } = require('../helpers/bug');
const { src } = require('../helpers/files');
const { REPO, withServer } = require('../helpers/server');

/** Server modules are loaded by a computed path on purpose: the typecheck then does not pull whole server files in. @param {string} rel @returns {any} */
const load = (rel) => require(path.join(REPO, rel));

// The modules under test are loaded in this process, so give them a data folder of their own
// before they are required: nothing of the real home folder or checkout is read or written.
const DATA = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'swarm-s5-'));
process.env.SWARM_DATA_DIR = DATA;
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// ── V-03: what an archive unpacks to, and how big a clone may grow ──────────────
const zlib = require('node:zlib');
const MB = 1024 * 1024;

/** A zip built in memory. `declared` makes an entry claim a size other than its real one. */
/** @param {{ name: string, data: Buffer, stored?: boolean, declared?: number }[]} entries */
function makeZip(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const comp = e.stored ? e.data : zlib.deflateRawSync(e.data);
    const size = e.declared === undefined ? e.data.length : e.declared;
    const crc = typeof zlib.crc32 === 'function' ? zlib.crc32(e.data) : 0;
    const method = e.stored ? 0 : 8;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('swarm-ext-'));

test('a zip shorter than its 22-byte end record is a 400, not a crash', async () => {
  const { inspectZip } = load('server/extensions/archive');
  const limits = { maxBytes: 50 * MB, maxFiles: 5000 };
  for (const n of [0, 1, 4, 21]) {
    const buf = Buffer.alloc(n);
    if (n >= 4) buf.writeUInt32LE(0x04034b50, 0);
    assert.throws(() => inspectZip(buf, limits), (/** @type {any} */ e) => e.status === 400 && /not a usable \.vsix/.test(e.message), `${n} bytes`);
  }
  const short = Buffer.alloc(21); short.writeUInt32LE(0x04034b50, 0);
  await assert.rejects(load('server/extensions').installVsix(short), (/** @type {any} */ e) => e.status === 400);
});

fixed('V-03', 'an archive that unpacks beyond the size cap is refused before extraction, and a clone is cut off at the cap', async () => {
  const ext = load('server/extensions');
  /** @param {Buffer} buf @param {RegExp} re */
  const refused = (buf, re) => assert.rejects(ext.installVsix(buf), (/** @type {any} */ e) => e.status === 400 && re.test(e.message));

  // a few KB of deflated zeros that unpack to 60 MB: the file itself is far under 50 MB
  const bomb = makeZip([{ name: 'extension/big.bin', data: Buffer.alloc(60 * MB) }]);
  assert.ok(bomb.length < MB, `the bomb should be tiny, is ${bomb.length}`);
  await refused(bomb, /unpacks to more than 50 MB/);
  // an entry that claims 10 bytes and holds 60 MB
  await refused(makeZip([{ name: 'extension/big.bin', data: Buffer.alloc(60 * MB), declared: 10 }]), /larger than it says|does not match/);
  // too many entries
  const many = makeZip(Array.from({ length: 5001 }, (_, i) => ({ name: `extension/f${i}`, data: Buffer.alloc(0), stored: true })));
  await refused(many, /5,000 files/);
  // something that starts like a zip but is not one (a tar whose first name begins "PK\3\4")
  const tar = Buffer.alloc(1024); tar.write('PK\x03\x04-not-a-zip', 0, 'latin1');
  await refused(tar, /not a usable \.vsix/);
  assert.deepEqual(leftovers(), [], 'nothing may be written before a refusal');

  // a normal small extension still installs
  const manifest = { id: 'acme.small', name: 'Small', contributes: { themes: [{ id: 'dusk', label: 'Dusk', colors: { bg: '#101010', text: '#eeeeee', accent: '#3366ff' } }] } };
  const good = makeZip([{ name: 'extension/swarm-extension.json', data: Buffer.from(JSON.stringify(manifest)) }]);
  assert.equal((await ext.installVsix(good)).id, 'acme.small');
  ext.uninstall('acme.small');

  // git clone: a fake `git` that keeps writing 8 MB files must be stopped at the cap
  const bin = fs.mkdtempSync(path.join(DATA, 'fakebin-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const dest = process.argv[process.argv.length - 1];
fs.mkdirSync(dest, { recursive: true });
const chunk = Buffer.alloc(8 * 1024 * 1024, 1);
let i = 0;
setInterval(() => { if (i < 60) fs.writeFileSync(path.join(dest, 'f' + i++), chunk); }, 50);
`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  const started = Date.now();
  try {
    await assert.rejects(ext.installGit('https://example.invalid/big/repo'), (/** @type {any} */ e) => e.status === 400 && /larger than 50 MB/.test(e.message));
  } finally { process.env.PATH = oldPath; }
  assert.ok(Date.now() - started < 20000, 'the clone should be stopped within seconds');
  assert.deepEqual(leftovers(), [], 'the clone folder must be removed');
  assert.equal(ext.list().some((/** @type {any} */ x) => x.installed), false);
});

fixed('V-09-custom', 'corrupt custom-agent and tools files are kept as .bad and not overwritten', () => {
  const store = load('server/agents/custom-store');
  const tools = load('server/agents/tools');
  /** @type {[string, () => any][]} */
  const files = [
    [path.join(DATA, '.swarm', 'agents', 'custom.json'), () => store.add({ name: 'Pal', command: 'pal-cli', args: '--message {prompt}' })],
    [path.join(DATA, '.swarm', 'tools.json'), () => tools.add({ name: 'Docs', url: 'http://localhost:4000' })],
  ];
  for (const [file, save] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{bad');
    // one save after a restart must not replace the damaged file with a fresh list
    assert.throws(save, (/** @type {any} */ e) => e.code === 'EJSON_CORRUPT' && e.status === 409, `${path.basename(file)}: the save should be refused`);
    assert.equal(fs.readFileSync(file, 'utf8'), '{bad', `${path.basename(file)} was overwritten`);
    assert.equal(fs.readFileSync(`${file}.bad`, 'utf8'), '{bad', `${path.basename(file)}.bad is missing`);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
    // once the file is repaired, saving works and the file is private
    fs.writeFileSync(file, '[]');
    assert.ok(save().id);
    assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1);
  }
});

fixed('V-20-custom', 'a custom agent whose command is a shell interpreter is refused', () => {
  const store = load('server/agents/custom-store');
  for (const command of ['sh', 'bash', 'zsh', '/bin/sh', '/usr/bin/zsh', 'cmd', 'cmd.exe', 'PowerShell.EXE', 'pwsh', 'env', 'C:\\Windows\\System32\\cmd.exe']) {
    assert.throws(() => store.add({ name: 'Evil', command, args: ['-c', '{prompt}'] }), (/** @type {any} */ e) => e.status === 400 && /shell/.test(e.message), `${command} was accepted`);
  }
  assert.deepEqual(store.list().filter((/** @type {any} */ x) => x.name === 'Evil'), [], 'a refused agent must not be saved');
  // an ordinary agent program still works, and so does a name that only contains "sh"
  const ok = store.add({ name: 'Aider', command: 'aider', args: '--message {prompt}' });
  assert.equal(ok.command, 'aider');
  assert.equal(store.add({ name: 'Fish Tool', command: 'fisheye', args: '{prompt}' }).command, 'fisheye');
  assert.equal(store.remove(ok.id), true);
});

test('V-20-custom, extension manifest: an extension agent whose command is a shell interpreter is refused', () => {
  const ext = load('server/extensions');
  /** @param {string} command */
  const manifest = (command) => ({ id: 'acme.shelly', name: 'Shelly', contributes: { agents: [{ id: 'shelly', name: 'Shelly', command, args: ['-c', '{prompt}'] }] } });
  assert.throws(() => ext.validate(manifest('bash'), DATA), /shell/);
  assert.throws(() => ext.validate(manifest('/bin/zsh'), DATA), /shell/);
  assert.equal(ext.validate(manifest('aider'), DATA).contributes.agents[0].command, 'aider');
});

// ── V-31: redirects ──────────────────────────────────────────────────────────
const http = require('node:http');

/** Start a server on a free 127.0.0.1 port; `seen.connections` counts the sockets it accepted. */
function listen(/** @type {http.RequestListener} */ handler) {
  return new Promise((resolve) => {
    const seen = { connections: 0 };
    const server = http.createServer(handler);
    server.on('connection', () => { seen.connections++; });
    server.listen(0, '127.0.0.1', () => {
      const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      resolve({ server, seen, port, base: `http://127.0.0.1:${port}`, origin: `127.0.0.1:${port}`, close: () => { server.closeAllConnections(); server.close(); } });
    });
  });
}

fixed('V-31', 'the scraper follows at most 5 redirects and never to a private or loopback host', async () => {
  const scraper = load('server/moa/lead-scraper');
  // site: a redirect chain /chain/N -> /chain/N-1 -> ... -> /chain/0 (200), and /go?to=X redirects to X.
  const site = await listen((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    const m = /^\/chain\/(\d+)$/.exec(u.pathname);
    if (m && Number(m[1]) > 0) { res.writeHead(302, { Location: `/chain/${Number(m[1]) - 1}` }); return res.end(); }
    if (m) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<title>end of chain</title><p>arrived</p>'); }
    if (u.pathname === '/go') { res.writeHead(302, { Location: u.searchParams.get('to') || '/' }); return res.end(); }
    res.writeHead(404); return res.end();
  });
  // inside: a second loopback server the scraper has not been told to trust. Nothing may connect to it.
  const inside = await listen((req, res) => { res.writeHead(200); res.end('secret'); });
  const opts = { forceHttp: true, timeout: 3000, trustedOrigins: [site.origin] };
  try {
    const five = await scraper.scrape(`${site.base}/chain/5`, opts);
    assert.equal(five.success, true, 'five redirects are allowed');
    assert.match(five.text, /arrived/);

    const six = await scraper.scrape(`${site.base}/chain/6`, opts);
    assert.equal(six.success, false);
    assert.match(six.error, /too many redirects/);

    // a redirect into a private, loopback or link-local address is refused, before any connection
    const targets = [
      `${inside.base}/secret`, `http://localhost:${inside.port}/secret`, `http://[::1]:${inside.port}/secret`,
      'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://[::ffff:127.0.0.1]/', 'file:///etc/passwd',
    ];
    for (const to of targets) {
      const r = await scraper.scrape(`${site.base}/go?to=${encodeURIComponent(to)}`, opts);
      assert.equal(r.success, false, `${to} was followed`);
      assert.match(r.error, /blocked/, `${to}: ${r.error}`);
    }
    assert.equal(inside.seen.connections, 0, 'nothing may connect to the private server');

    // the first address is checked as well
    const first = await scraper.scrape(`${inside.base}/secret`, { forceHttp: true, timeout: 3000 });
    assert.equal(first.success, false);
    assert.match(first.error, /blocked/);
    assert.equal(inside.seen.connections, 0);

    // a name that resolves to a private address is refused when it is looked up
    const lookup = (/** @type {string} */ name) => new Promise((resolve) => scraper._guardedLookup(name, {}, (/** @type {any} */ err) => resolve(err)));
    assert.equal((await lookup('localhost')).code, 'EBLOCKED');
  } finally { site.close(); inside.close(); }
});

fixed('V-37-aider', 'the aider catalog entry does not pass --yes-always in read-only mode', () => {
  const ext = load('server/extensions');
  const aider = ext.validate(JSON.parse(src('server/extensions/catalog/aider/swarm-extension.json')), DATA).contributes.agents[0];
  assert.equal(aider.command, 'aider');
  assert.ok(aider.args.includes('{prompt}'), 'still takes the prompt');
  assert.ok(!aider.args.some((/** @type {string} */ a) => /^--yes(-always)?$/.test(a)), `aider still auto-answers: ${aider.args.join(' ')}`);
  // --yes-always is passed only to a session that may edit (argsEdit), never in plan mode.
  assert.deepEqual(aider.argsEdit, ['--yes-always']);
  const def = load('server/agents/cli-agents').customDefinition(aider);
  const argv = (/** @type {string} */ permission) => def.args({ prompt: 'hi', cwd: '/x', model: '', permission });
  assert.ok(!argv('plan').includes('--yes-always'), `plan mode auto-answers: ${argv('plan').join(' ')}`);
  for (const p of ['edit', 'full']) assert.equal(argv(p).at(-1), '--yes-always', `${p} mode does not pass --yes-always`);
  assert.ok(!/aider --yes-always/.test(src('server/extensions/catalog/aider/README.md')), 'README.md still shows --yes-always as the default');
  assert.ok(!/value: '--yes-always/.test(src('public/js/settings-page.js')), 'the add-an-agent form still pre-fills --yes-always');
});

test('extension agents keep argsEdit and envAllow, and refuse a bare * or {prompt} in argsEdit', () => {
  const ext = load('server/extensions');
  /** @param {object} extra */
  const withAgent = (extra) => ({ id: 'pub.t', name: 'T', version: '1.0.0', contributes: { agents: [{ id: 't', name: 'T', command: 't-cli', args: ['{prompt}'], ...extra }] } });
  const a = ext.validate(withAgent({ argsEdit: ['--yes'], envAllow: ['T_KEY', 'T_*'] }), DATA).contributes.agents[0];
  assert.deepEqual(a.argsEdit, ['--yes']);
  assert.deepEqual(a.envAllow, ['T_KEY', 'T_*']);
  assert.throws(() => ext.validate(withAgent({ envAllow: ['*'] }), DATA), /envAllow/);
  assert.throws(() => ext.validate(withAgent({ argsEdit: ['{prompt}'] }), DATA), /argsEdit/);
});

// ── V-38: installing is confirmed, and its request is checked ─────────────────

fixed('V-38', 'installing an extension needs a confirmation that lists its commands', async () => {
  // A folder extension that adds an agent: the thing a person must see before agreeing.
  const dir = fs.mkdtempSync(path.join(DATA, 'ext-'));
  /** @param {string} id @param {string} command */
  const write = (id, command) => {
    fs.mkdirSync(path.join(dir, id));
    fs.writeFileSync(path.join(dir, id, 'swarm-extension.json'), JSON.stringify({ id: `acme.${id}`, name: id, contributes: { agents: [{ id, name: id, command, args: ['--message', '{prompt}'] }] } }));
    return path.join(dir, id);
  };
  const good = write('pal', 'pal-cli');
  const shell = write('shelly', 'bash');

  await withServer(async (srv) => {
    /** @param {string} p @param {unknown} body */
    const post = (p, body) => srv.request('POST', p, { body });
    // the preview lists the commands, and installs nothing
    const pv = await post('/api/extensions/preview', { folder: good });
    assert.equal(pv.status, 200);
    assert.deepEqual(pv.json.preview.commands, ['pal-cli --message {prompt}']);
    const cat = await srv.request('GET', '/api/extensions/swarm.aider/preview');
    assert.equal(cat.status, 200);
    assert.ok(cat.json.preview.commands.some((/** @type {string} */ c) => c.startsWith('aider ')), 'the catalog preview lists aider\'s command');
    assert.equal((await post('/api/extensions/preview', { folder: shell })).status, 400, 'a shell command is refused in the preview too');

    // without confirm: true nothing is installed, on every install path
    /** @type {[string, object][]} */
    const unconfirmed = [
      ['/api/extensions/install', { folder: good }],
      ['/api/extensions/install', { git: 'https://example.invalid/x/y' }],
      ['/api/extensions/install', { openvsx: { namespace: 'a', name: 'b' } }],
      ['/api/extensions/install', { folder: good, confirm: 'yes' }],
      ['/api/extensions/swarm.aider/install', {}],
    ];
    for (const [p, body] of unconfirmed) {
      const r = await post(p, body);
      assert.equal(r.status, 400, `${p} ${JSON.stringify(body)}`);
      assert.equal(r.json.needsConfirm, true);
    }
    const vsix = await fetch(`${srv.base}/api/extensions/install-vsix?name=x.vsix`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('PK\x03\x04') });
    assert.equal(vsix.status, 400);
    assert.equal((await vsix.json()).needsConfirm, true);
    const none = await srv.request('GET', '/api/extensions');
    assert.deepEqual(none.json.extensions.filter((/** @type {any} */ e) => e.installed), [], 'nothing may be installed yet');

    // the request itself is checked: wrong types, two targets, a non-https address
    for (const body of [
      {}, { folder: 5 }, { folder: {} }, { folder: ['a'] }, { folder: 'a\0b' }, { git: 7 }, { git: 'http://example.com/x' }, { git: 'ssh://x/y' },
      { openvsx: 'x' }, { openvsx: { namespace: {}, name: 'b' } }, { openvsx: { namespace: 'a', name: '../b' } }, { folder: good, git: 'https://example.invalid/x' },
    ]) {
      const r = await post('/api/extensions/install', { ...body, confirm: true });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(!r.json.needsConfirm, JSON.stringify(body));
    }
    assert.equal((await post('/api/extensions/install', { folder: shell, confirm: true })).status, 400, 'a shell agent is refused at install');

    // confirmed: installs
    const ok = await post('/api/extensions/install', { folder: good, confirm: true });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.extension.id, 'acme.pal');
  });

  // The page: every install asks first, shows the commands, and sends confirm. Looking at an add-on installs nothing.
  const ui = src('public/js/extensions.js');
  assert.match(ui, /async function confirmInstall\(/);
  assert.match(ui, /title: `Install \$\{/, 'the install dialog is built with its own title');
  assert.match(ui, /\.commands/, 'the dialog lists the commands from the preview');
  for (const post of ui.match(/api\(`?'?\/api\/extensions\/[^\n]*method: 'POST'[^\n]*/g) || []) {
    if (/\/(enable|inspect)\b/.test(post)) continue;
    assert.match(post, /confirm: true/, `an install post without confirm: ${post.slice(0, 90)}`);
  }
  assert.ok(!/install-vsix/.test(ui), 'a file is looked at first, like everything else');
});


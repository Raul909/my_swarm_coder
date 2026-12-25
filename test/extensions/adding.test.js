'use strict';

// Adding an extension: what a pasted address means, skills made for other agents, and looking at
// something before it is installed. No network: `git` is a small script here, Open VSX a function.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { after, test } = require('node:test');
const { REPO, withServer } = require('../helpers/server');

/** Server modules are loaded by a computed path on purpose: the typecheck then does not pull whole server files in. @param {string} rel @returns {any} */
const load = (rel) => require(path.join(REPO, rel));

const DATA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-adding-')));
process.env.SWARM_DATA_DIR = path.join(DATA, 'data');
process.env.TMPDIR = path.join(DATA, 'tmp');   // other test files look at what is left in theirs
fs.mkdirSync(process.env.TMPDIR);
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

/** @typedef {Record<string, string | object>} Files */
/** A folder with these files; an object is written as JSON. @param {string} name @param {Files} files */
function folder(name, files) {
  const dir = path.join(DATA, name);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
/** @param {string} name @param {string} [description] */
const skill = (name, description = `Does ${name}.`) => `---\nname: ${name}\ndescription: ${description}\n---\nHow to do ${name}.\n`;
/** @param {number} status @param {RegExp} re @returns {(e: any) => boolean} */
const says = (status, re) => (e) => { assert.equal(e.status, status, e.message); assert.match(e.message, re); return true; };
const waiting = () => fs.readdirSync(path.join(DATA, 'data', '.swarm', 'extensions', 'installed')).filter((n) => n.startsWith('.'));

test('an address is understood however it is written', () => {
  const { resolve } = load('server/extensions/source');
  /** @param {string} text */
  const git = (text) => { const s = resolve(text); assert.equal(s.kind, 'git', text); return [s.url, s.branch, s.path]; };
  const repo = 'https://github.com/owner/repo';
  for (const text of [
    'owner/repo', 'https://github.com/owner/repo', 'http://github.com/owner/repo/', 'github.com/owner/repo.git', 'git@github.com:owner/repo.git', '  "owner/repo" ',
    'https://github.com/owner/repo/issues/12', `${repo}#readme`, `${repo}?tab=readme-ov-file`,
    'npx skills add owner/repo --all', '$ npx skills add https://github.com/owner/repo', '/plugin marketplace add owner/repo', 'claude plugin marketplace add owner/repo',
    `gemini extensions install ${repo}`, `git clone --depth 1 ${repo}.git`,
  ]) assert.deepEqual(git(text), [repo, '', ''], text);
  assert.deepEqual(git('owner/repo#next'), [repo, 'next', '']);
  assert.deepEqual(git('owner/repo/skills/pdf'), [repo, '', 'skills/pdf']);
  assert.deepEqual(git(`${repo}/tree/main/skills/pdf`), [repo, 'main', 'skills/pdf']);
  assert.deepEqual(git(`${repo}/blob/main/skills/pdf/SKILL.md`), [repo, 'main', 'skills/pdf']);
  assert.deepEqual(git('https://gitlab.com/group/sub/repo/-/tree/main/skills'), ['https://gitlab.com/group/sub/repo', 'main', 'skills']);

  for (const [text, id] of [
    ['https://open-vsx.org/extension/dracula-theme/theme-dracula', 'dracula-theme.theme-dracula'], ['dracula-theme.theme-dracula', 'dracula-theme.theme-dracula'],
    ['https://marketplace.visualstudio.com/items?itemName=dracula-theme.theme-dracula', 'dracula-theme.theme-dracula'], ['code --install-extension enkia.tokyo-night', 'enkia.tokyo-night'],
  ]) { const s = resolve(text); assert.equal(`${s.kind} ${s.namespace}.${s.name}`, `openvsx ${id}`, text); }
  for (const text of ['~/my-skills', '/opt/skills', 'C:\\Users\\me\\skills', '\\\\server\\share\\skills', 'file:///opt/skills']) assert.equal(resolve(text).kind, 'folder', text);

  // A sign-in in the address is used to fetch, and is not in the address that is kept and shown.
  const signed = resolve('https://me:secret@example.com/team/repo');
  assert.equal(signed.url, 'https://me:secret@example.com/team/repo');
  assert.equal(signed.from, 'https://example.com/team/repo');

  for (const [text, re] of /** @type {[any, RegExp][]} */ ([
    ['', /Give an address/], [undefined, /Give an address/], ['some words here', /not an address/], ['https://github.com/owner', /not a repository/], ['http://example.com/a/b', /https only/],
    ['ftp://example.com/a/b', /https only/], ['/plugin install tool@market', /by its name in a marketplace/], ['npm install', /does not know|no address/],
    [`${repo}/tree/--upload-pack=x/y`, /not one Swarm can fetch/], [`${repo}/tree/main/..%2f..%2fetc`, /not one Swarm can fetch/], ['https://github.com/%ff/x', /damaged/],
  ])) assert.throws(() => resolve(text), says(400, re), String(text));
});

test('skills made for Claude Code and Gemini CLI are read as extensions, and what is left out is said', () => {
  const { read } = load('server/extensions/skillpack');
  const plugin = folder('plugin', {
    '.claude-plugin/plugin.json': { name: 'paper-tools', version: '2.1.0', description: 'For paperwork.', author: { name: 'Paper Co' }, license: 'MIT', mcpServers: { db: {} } },
    'skills/fill/SKILL.md': skill('fill'), 'skills/fill/run.py': '1', 'skills/check/SKILL.md': skill('check'),
    '.agents/skills/fill/SKILL.md': skill('fill'),   // the same skill again, for another agent
    'commands/a.md': 'x', 'commands/b.md': 'x', 'agents/c.md': 'x', 'hooks/hooks.json': '{}', 'node_modules/x/SKILL.md': skill('not-this'),
  });
  const m = read(plugin, { owner: 'Paper', repo: 'Tools' });
  assert.deepEqual([m.id, m.name, m.version, m.publisher, m.license, m.convertedFrom], ['paper.tools', 'paper-tools', '2.1.0', 'Paper Co', 'MIT', 'Claude Code']);
  assert.deepEqual(m.contributes.skills.sort(), ['skills/check', 'skills/fill']);
  assert.match(m.notice, /2 commands, 1 subagent, hooks and 1 MCP server work only inside Claude Code/);

  const market = folder('market', {
    '.claude-plugin/marketplace.json': { name: 'shop', owner: { name: 'Shop' }, metadata: { description: 'Many things.', version: '3' }, plugins: [{ name: 'here', source: './here' }, { name: 'away', source: { source: 'github', repo: 'other/away' } }] },
    'here/skills/one/SKILL.md': skill('one'), 'here/commands/x.md': 'x',
  });
  const s = read(market);
  assert.deepEqual([s.id, s.version, s.contributes.skills], ['local.market', '3', ['here/skills/one']]);
  assert.match(s.notice, /1 command work.* 1 more plugin of this marketplace lives in other repositories/);

  const gemini = read(folder('gemini', { 'gemini-extension.json': { name: 'sec', version: '1.0', mcpServers: { a: {} } }, 'skills/audit/SKILL.md': skill('audit') }));
  assert.equal(gemini.convertedFrom, 'Gemini CLI');

  // A folder that is one skill takes its name and description from it; a plain collection has neither.
  const one = read(folder('one', { 'SKILL.md': skill('Haiku', 'Answers in a haiku.') }));
  assert.deepEqual([one.name, one.description, one.contributes.skills, one.convertedFrom], ['Haiku', 'Answers in a haiku.', ['.'], '']);
  assert.match(read(folder('plain', { 'a/SKILL.md': skill('a'), 'b/SKILL.md': skill('b') }), { owner: 'me', repo: 'plain' }).description, /^2 skills from me\/plain/);

  assert.equal(read(folder('nothing', { 'README.md': 'x' })), null);
  assert.throws(() => read(folder('commands-only', { '.claude-plugin/plugin.json': { name: 'c' }, 'commands/a.md': 'x' })), says(400, /has no skills: its 1 command work/));
  assert.throws(() => read(folder('list-only', { '.claude-plugin/marketplace.json': { name: 'l', plugins: [{ name: 'away', source: { repo: 'other/away' } }] } })), says(400, /live in other repositories.*other\/away \(away\)/));
});

test('what was looked at is what is installed, once; an update keeps a disabled extension disabled', async () => {
  const ext = load('server/extensions');
  const dir = folder('pack', { 'skills/a/SKILL.md': skill('a', 'First.'), 'skills/a/tool.sh': 'echo', 'README.md': '# Pack', 'src/big.txt': 'not part of a skill' });
  const { token, preview } = await ext.inspect(dir);
  assert.deepEqual([preview.id, preview.skills, preview.from, preview.source, preview.replaces], ['local.pack', 1, dir, 'folder', null]);
  assert.deepEqual(preview.skillList.map((/** @type {any} */ s) => [s.name, s.description, s.scripts]), [['a', 'First.', 1]]);
  assert.equal(ext.get('local.pack'), null, 'looking installs nothing');
  assert.equal(waiting().length, 1);

  fs.writeFileSync(path.join(dir, 'skills/a/SKILL.md'), skill('a', 'Changed after the person agreed.'));
  assert.equal(ext.installStaged(token).id, 'local.pack');
  assert.equal(ext.skills('local.pack')[0].description, 'First.');
  const at = path.join(DATA, 'data', '.swarm', 'extensions', 'installed', 'local.pack');
  assert.deepEqual(fs.readdirSync(at).sort(), ['README.md', 'skills', 'swarm-extension.json'], 'only the skills and the texts are kept');
  assert.throws(() => ext.installStaged(token), says(410, /too long ago/));
  assert.deepEqual(waiting(), []);

  const ids = ext.skills('local.pack').map((/** @type {any} */ s) => s.id);
  ext.setEnabled('local.pack', false);
  const again = await ext.inspect(dir);
  assert.deepEqual(again.preview.replaces, { version: '0.0.0', from: dir });
  assert.equal(ext.installStaged(again.token).enabled, false);
  assert.equal(ext.skills('local.pack')[0].description, 'Changed after the person agreed.');
  assert.deepEqual(ext.skills('local.pack').map((/** @type {any} */ s) => s.id), ids, 'a skill that was turned on stays on');

  // Only a few things wait, and never the oldest.
  const first = await ext.inspect(dir);
  for (let i = 0; i < 5; i++) await ext.inspect(dir);
  assert.equal(waiting().length, 5);
  assert.throws(() => ext.installStaged(first.token), says(410, /too long ago/));

  await assert.rejects(ext.inspect(folder('fake', { 'swarm-extension.json': { id: 'swarm.aider', name: 'Not Aider', contributes: { tools: [{ id: 't', url: 'https://example.com' }] } } })), says(409, /in Swarm's catalog/));
  await assert.rejects(ext.inspect(folder('empty', { 'x.txt': 'x' })), says(400, /no skills \(SKILL\.md\)/));
  await assert.rejects(ext.inspect(folder('huge', Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`s${i}/SKILL.md`, skill(`s${i}`)])))), says(400, /has 201 skills.*Add one folder/));
  await assert.rejects(ext.inspect(folder('editor', { 'package.json': { name: 'x', engines: { vscode: '*' }, contributes: { commands: [] } } })), says(400, /not a color theme/));
});

test('a zip of a folder is read like the folder', { skip: process.platform === 'win32' }, async () => {
  const ext = load('server/extensions');
  folder('zipped/my-skill', { 'SKILL.md': skill('Zipped') });
  folder('zipped/__MACOSX', { x: 'x' });
  const file = path.join(DATA, 'my-skill.zip');
  execFileSync('zip', ['-qr', file, 'my-skill', '__MACOSX'], { cwd: path.join(DATA, 'zipped') });
  const { token, preview } = await ext.inspectFile(fs.readFileSync(file), 'my-skill.zip');
  assert.deepEqual([preview.id, preview.name, preview.from], ['local.my-skill', 'Zipped', 'my-skill.zip']);
  ext.installStaged(token);
  assert.equal((await ext.inspectFile(fs.readFileSync(file))).preview.from, null, 'no name: not the path of a temporary folder');
  await assert.rejects(ext.inspectFile(Buffer.from('hello world'), 'x.zip'), says(400, /not a \.vsix or \.zip/));
});

/** Run fn with a `git` that writes down how it was called and does what `script` says. @param {string} script @param {(calls: () => string[][]) => Promise<void>} fn */
async function withGit(script, fn) {
  const bin = fs.mkdtempSync(path.join(DATA, 'bin-'));
  const log = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const put = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const dest = args[args.length - 1];
${script}
`, { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${old}`;
  try { await fn(() => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))); } finally { process.env.PATH = old; }
}

test('a repository, or one folder of it, is fetched with no more than is needed', { skip: process.platform === 'win32' }, async () => {
  const ext = load('server/extensions');
  const clone = `if (args[0] === 'clone') { put(dest, 'skills/pdf/SKILL.md', ${JSON.stringify(skill('pdf'))}); put(dest, 'skills/doc/SKILL.md', ${JSON.stringify(skill('doc'))}); fs.symlinkSync('/etc', path.join(dest, 'out')); }
if (args.includes('log')) console.log('2026-12-01');`;
  await withGit(clone, async (calls) => {
    const whole = await ext.inspect('owner/repo');
    assert.deepEqual([whole.preview.id, whole.preview.version, whole.preview.skills, whole.preview.from], ['owner.repo', '2026-12-01', 2, 'https://github.com/owner/repo']);
    assert.deepEqual(calls()[0].slice(0, -1), ['clone', '--depth', '1', '--', 'https://github.com/owner/repo']);

    const one = await ext.inspect('https://github.com/owner/repo/tree/main/skills/pdf');
    assert.deepEqual([one.preview.id, one.preview.skills, one.preview.from], ['owner.repo-pdf', 1, 'https://github.com/owner/repo/tree/main/skills/pdf']);
    const [cloned, sparse] = calls().slice(2);
    assert.deepEqual(cloned.slice(0, -1), ['clone', '--depth', '1', '--branch', 'main', '--filter=blob:none', '--sparse', '--', 'https://github.com/owner/repo']);
    assert.deepEqual(sparse.slice(2), ['sparse-checkout', 'set', 'skills/pdf']);

    await assert.rejects(ext.inspect('owner/repo/nowhere'), says(400, /no folder "nowhere"/));
    await assert.rejects(ext.inspect('owner/repo/out'), says(400, /leads out of the repository/));
  });
  for (const [said, status, re] of /** @type {[string, number, RegExp][]} */ ([
    ['fatal: could not read Username for \'https://github.com\': terminal prompts disabled', 400, /no public repository at https:\/\/github\.com\/owner\/repo\/tree\/next.*clone it yourself/],
    ['fatal: Remote branch next not found in upstream origin', 400, /no branch called "next"/],
    ['fatal: unable to access: Could not resolve host: github.com', 502, /Could not reach github\.com/],
  ])) await withGit(`console.error(${JSON.stringify(said)}); process.exit(128);`, () => assert.rejects(ext.inspect('owner/repo#next'), says(status, re)));
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('swarm-ext-git-')), [], 'no clone is left behind');
});

test('the theme search shows color themes only', async () => {
  const ext = load('server/extensions');
  const found = (/** @type {string} */ name, /** @type {string[]} */ tags) => ({ publisher: { publisherName: 'Pub' }, extensionName: name, displayName: name, shortDescription: 'x', tags, versions: [{ version: '1.2.3' }], statistics: [{ statisticName: 'install', value: 7 }] });
  const real = globalThis.fetch;
  /** @type {any} */ let sent;
  globalThis.fetch = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ o) => {
    sent = JSON.parse(o.body);
    return new Response(JSON.stringify({ results: [{ extensions: [found('icons', ['icon-theme', 'theme']), found('Dusk', ['color-theme'])] }] }));
  });
  try {
    const results = await ext.searchOpenVsx('dusk');
    assert.deepEqual(results.map((/** @type {any} */ r) => [r.id, r.version, r.downloads, r.installed]), [['pub.dusk', '1.2.3', 7, false]]);
    assert.ok(sent.filters[0].criteria.some((/** @type {any} */ c) => c.value === 'dusk'));
  } finally { globalThis.fetch = real; }
});

test('over HTTP: look, then install with the token and a confirmation; its skills are listed', async () => {
  const dir = folder('http-pack', { 'SKILL.md': skill('Over HTTP') });
  await withServer(async (srv) => {
    /** @param {string} p @param {unknown} body */
    const post = (p, body) => srv.request('POST', `/api/extensions/${p}`, { body });
    for (const body of [{}, { from: 5 }, { from: '' }, { from: 'x'.repeat(1001) }]) assert.equal((await post('inspect', body)).status, 400);
    const wrong = await post('inspect', { from: 'not an address' });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error, /Try owner\/repo/);

    const seen = await post('inspect', { from: dir });
    assert.equal(seen.status, 200, seen.text);
    const { token } = seen.json;
    assert.equal((await srv.request('GET', '/api/extensions/local.http-pack')).status, 404, 'looking installs nothing');
    const asked = await post('install', { token });
    assert.deepEqual([asked.status, asked.json.needsConfirm], [400, true]);
    assert.equal((await post('install', { token, folder: dir, confirm: true })).status, 400, 'one thing at a time');
    assert.equal((await post('install', { token: 'made-up', confirm: true })).status, 410);
    const done = await post('install', { token, confirm: true });
    assert.equal(done.status, 200, done.text);
    const got = await srv.request('GET', '/api/extensions/local.http-pack');
    assert.deepEqual(got.json.skills.map((/** @type {any} */ s) => s.name), ['Over HTTP']);
    const all = (await srv.request('GET', '/api/skills')).json.skills;
    assert.ok(all.some((/** @type {any} */ s) => s.id === got.json.skills[0].id), 'the same id as in the list of skills');

    const file = await fetch(`${srv.base}/api/extensions/inspect-file?name=x.zip`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('not a zip') });
    assert.equal(file.status, 400);
  });
});

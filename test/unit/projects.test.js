'use strict';

// Which files of a folder are read into the index, and that the index follows the folder.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-projects-')));
process.env.SWARM_DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.SWARM_DATA_DIR);

// Computed path on purpose: tsc follows literal require() calls into server/**, which is not typed yet.
/** @param {string} p @returns {any} */
const load = (p) => require(require('node:path').join(__dirname, '..', '..', p));
const embedder = load('server/vector/embedder');
// The stand-in embeddings: these tests are about files, not about meaning.
embedder._ready = true;
embedder.mode = 'mock';
const projects = load('server/projects');

after(async () => { await projects.flush(); fs.rmSync(root, { recursive: true, force: true }); });

let n = 0;
/** @param {Record<string, string | Buffer>} files */
function folder(files) {
  const dir = path.join(root, `p${++n}`);
  fs.mkdirSync(dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
/** @param {string} folderPath */
async function open(folderPath) {
  const { id } = projects.create({ name: undefined, folderPath, owner: null });
  await projects._index(id);
  return id;
}
/** @param {string} id */
const indexed = (id) => projects._store(id).documents.filter((/** @type {any} */ d) => d.metadata.source === 'codebase').map((/** @type {any} */ d) => d.metadata.file).sort();
/** @param {string} id */
const textOf = (id) => projects._store(id).documents.map((/** @type {any} */ d) => d.text).join('\n');

test('code in env/ and .github/ is read; a virtual environment and generated folders are not', async () => {
  const id = await open(folder({
    'env/config.py': 'A = 1', '.github/workflows/ci.yml': 'on: push', 'src/index.ts': 'let a',
    'myenv/pyvenv.cfg': 'home = /usr', 'myenv/lib/site.py': 'x = 1', 'node_modules/x/index.js': 'x', '.vscode/settings.json': '{}',
  }));
  assert.deepEqual(indexed(id), ['.github/workflows/ci.yml', 'env/config.py', 'src/index.ts']);
});

test('files that hold keys are never read into the index; their templates are', async () => {
  const id = await open(folder({
    '.env': 'STRIPE=topsecret', '.env.local': 'topsecret', 'prod.env': 'topsecret', 'config/credentials.json': '"topsecret"',
    'service-account-prod.json': '"topsecret"', '.env.example': 'STRIPE=your-key', 'src/secrets.js': 'export const load = 1',
  }));
  assert.deepEqual(indexed(id), ['.env.example', 'src/secrets.js']);
  assert.ok(!textOf(id).includes('topsecret'));
  assert.ok(!projects.outline(id).includes('credentials.json'));
});

test('an old index loses the text of .env files as soon as it is opened', async () => {
  const id = await open(folder({ 'a.js': 'a' }));
  await projects._store(id).addMany([{ text: 'File: .env\n\nKEY=topsecret', metadata: { source: 'codebase', file: 'sub\\.env' } }]);
  await projects.flush();
  projects.stores.delete(id);
  assert.ok(!textOf(id).includes('topsecret'));
});

test('a folder of data files does not push the code out, and the total is reported', async () => {
  /** @type {Record<string, string>} */
  const files = { 'src/deep/er/main.js': 'run()' };
  for (let i = 0; i < 900; i++) files[`data/${i}.json`] = `{"i":${i}}`;
  const id = await open(folder(files));
  const { index } = projects.get(id);
  assert.ok(indexed(id).includes('src/deep/er/main.js'));
  assert.equal(index.files, 800);
  assert.equal(index.total, 901);
});

test('opening and reading again at the same moment stores every file once', async () => {
  const { id } = projects.create({ name: undefined, folderPath: folder({ 'a.js': 'a', 'b.js': 'b' }), owner: null });
  projects.reindex(id);
  projects.reindex(id);
  assert.equal(projects.get(id).index.status, 'indexing');
  await projects._index(id);
  assert.equal(projects.get(id).index.status, 'ready');
  assert.deepEqual(indexed(id), ['a.js', 'b.js']);
});

test('the index follows the folder: changed, new, emptied and deleted files; remembered answers stay', async () => {
  const dir = folder({ 'a.js': 'old text', 'b.js': 'b', 'c.js': 'c', 'same.js': 'same' });
  const id = await open(dir);
  await projects.remember(id, 'Q: hi\nA: hello');
  fs.writeFileSync(path.join(dir, 'a.js'), 'new longer text');
  fs.writeFileSync(path.join(dir, 'b.js'), '   ');
  fs.rmSync(path.join(dir, 'c.js'));
  fs.writeFileSync(path.join(dir, 'd.js'), 'd');
  const before = projects._store(id).documents.find((/** @type {any} */ d) => d.metadata.file === 'same.js');
  await projects._index(id);
  assert.deepEqual(indexed(id), ['a.js', 'd.js', 'same.js']);
  assert.ok(textOf(id).includes('new longer text') && !textOf(id).includes('old text'));
  assert.ok(textOf(id).includes('A: hello'), 'a remembered answer was dropped');
  assert.equal(projects._store(id).documents.find((/** @type {any} */ d) => d.metadata.file === 'same.js'), before, 'an unchanged file was read again');
});

test('a folder that went away is an error and keeps its index; it recovers when it is back', async () => {
  const dir = folder({ 'a.js': 'a' });
  const id = await open(dir);
  fs.renameSync(dir, `${dir}-moved`);
  projects.reindex(id);
  await projects._index(id);
  assert.equal(projects.get(id).index.status, 'error');
  assert.match(projects.get(id).index.error, /moved, renamed or deleted/);
  assert.deepEqual(indexed(id), ['a.js']);
  fs.renameSync(`${dir}-moved`, dir);
  await projects._index(id);
  assert.equal(projects.get(id).index.status, 'ready');
  assert.equal(projects.get(id).index.error, undefined);
});

test('a UTF-16 source file is read as text', async () => {
  const id = await open(folder({ 'a.ps1': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Host café', 'utf16le')]) }));
  assert.ok(textOf(id).includes('Write-Host café'));
});

test('an index made with the stand-in embeddings is made again when the real model loads', async () => {
  const id = await open(folder({ 'a.js': 'a' }));
  assert.equal(projects.get(id).index.model, 'mock');
  const doc = projects._store(id).documents[0];
  embedder.mode = 'bge';
  try { await projects._index(id); } finally { embedder.mode = 'mock'; }
  assert.equal(projects.get(id).index.model, 'bge');
  assert.notEqual(projects._store(id).documents[0], doc);
});

test('the outline names the folder and its main files, before and after the index is ready', async () => {
  const dir = folder({ 'README.md': '# Shop', 'src/cart.js': 'x', '.env': 'K=1' });
  const { id } = projects.create({ name: undefined, folderPath: dir, owner: null });
  assert.match(projects.outline(id), /README\.md/);
  await projects._index(id);
  assert.equal(projects.outline(id), `${path.basename(dir)} (${dir})\n- Project Files: README.md, src/cart.js`);
});

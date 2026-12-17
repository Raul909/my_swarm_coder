'use strict';

// Opening folders and reading, saving and renaming their files over HTTP.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { withServer } = require('../helpers/server');

/** @typedef {import('../helpers/server').Server} Server */

/**
 * @param {Server} srv
 * @param {string} name
 * @param {Record<string, string | Buffer>} [files]
 */
function folder(srv, name, files = { 'a.txt': 'hello' }) {
  const dir = path.join(srv.home, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
/** @param {Server} srv @param {string} folderPath */
const open = (srv, folderPath) => srv.request('POST', '/api/projects', { body: { folderPath } });
/** @param {Server} srv @param {string} id */
async function ready(srv, id) {
  for (let i = 0; i < 200; i++) {
    const { project } = (await srv.request('GET', `/api/projects/${id}`)).json;
    if (!['pending', 'indexing'].includes(project.index.status)) return project;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the folder was never read');
}

test('one folder is one project, however its path is written', () => withServer(async (srv) => {
  const dir = folder(srv, 'My App (v2)');
  const link = path.join(srv.home, 'link');
  fs.symlinkSync(dir, link);
  const first = await open(srv, dir);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.project.name, 'My App (v2)');
  assert.equal(first.json.project.existing, undefined);
  for (const spelling of [dir, `${dir}/`, `"${dir}"`, '~/My App (v2)', dir.replace(/([ ()])/g, '\\$1'), `file://${encodeURI(dir)}`, link]) {
    const r = await open(srv, spelling);
    assert.equal(r.status, 200, `${spelling}: ${r.text}`);
    assert.equal(r.json.project.id, first.json.project.id, spelling);
    assert.equal(r.json.project.existing, true);
  }
  assert.equal((await srv.request('GET', '/api/projects')).json.projects.length, 1);
}));

test('a wrong path says what is wrong', () => withServer(async (srv) => {
  const dir = folder(srv, 'p');
  const cases = [['server', 'BAD_PATH'], [path.join(srv.home, 'nope'), 'NO_DIR'], [path.join(dir, 'a.txt'), 'NOT_DIR']];
  for (const [p, code] of cases) {
    const r = await open(srv, p);
    assert.equal(r.status, 400, p);
    assert.equal(r.json.code, code, p);
  }
}));

test('a folder Swarm may not read is refused with a reason', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => withServer(async (srv) => {
  const dir = folder(srv, 'locked');
  fs.chmodSync(dir, 0o000);
  try {
    const r = await open(srv, dir);
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'NO_ACCESS');
    assert.match(r.json.error, /permission/i);
  } finally { fs.chmodSync(dir, 0o755); }
}));

test('reindex answers at once and the status says when it is done', () => withServer(async (srv) => {
  const id = (await open(srv, folder(srv, 'p', { 'a.js': 'a', 'b.js': 'b' }))).json.project.id;
  const r = await srv.request('POST', `/api/projects/${id}/reindex`, { body: {} });
  assert.equal(r.json.project.index.status, 'indexing');
  const { index } = await ready(srv, id);
  assert.equal(index.status, 'ready');
  assert.equal(index.files, 2);
  assert.equal(index.total, 2);
}, { env: { NODE_OPTIONS: `--require ${path.join(__dirname, '..', 'helpers', 'mock-embedder.js')}` } }));

test('a save keeps the encoding the file has on disk', () => withServer(async (srv) => {
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('café\r\n', 'utf16le')]);
  const dir = folder(srv, 'p', { 'latin.txt': latin, 'utf16.txt': utf16 });
  const url = `/api/projects/${(await open(srv, dir)).json.project.id}/file`;
  for (const [name, bytes] of /** @type {[string, Buffer][]} */ ([['latin.txt', latin], ['utf16.txt', utf16]])) {
    const got = await srv.request('GET', `${url}?path=${name}`);
    assert.equal(got.json.content.trimEnd(), 'café', name);
    assert.equal((await srv.request('PUT', url, { body: { path: name, content: got.json.content } })).status, 200);
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes, name);
  }
}));

test('a file the editor cannot show is refused instead of opened as garbage', () => withServer(async (srv) => {
  const dir = folder(srv, 'p', { 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), 'huge.log': Buffer.alloc(6 * 1024 * 1024, 97) });
  fs.mkdirSync(path.join(dir, 'sub'));
  const url = `/api/projects/${(await open(srv, dir)).json.project.id}/file?path=`;
  assert.deepEqual([(await srv.request('GET', `${url}logo.png`)).json.code, (await srv.request('GET', `${url}huge.log`)).json.code, (await srv.request('GET', `${url}sub`)).json.code],
    ['BINARY', 'TOO_LARGE', 'IS_DIR']);
}));

test('a new name in another letter case is a rename; an existing other file is not overwritten', () => withServer(async (srv) => {
  const dir = folder(srv, 'p', { 'Readme.md': 'r', 'b.md': 'b' });
  const url = `/api/projects/${(await open(srv, dir)).json.project.id}/file`;
  const r = await srv.request('PATCH', url, { body: { path: 'Readme.md', newPath: './README.md' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.path, 'README.md');
  assert.ok(fs.readdirSync(dir).includes('README.md'));
  assert.equal((await srv.request('PATCH', url, { body: { path: 'README.md', newPath: 'b.md' } })).status, 409);
  assert.equal(fs.readFileSync(path.join(dir, 'b.md'), 'utf8'), 'b');
}));

test('a created file is answered under the path every other route uses', () => withServer(async (srv) => {
  const dir = folder(srv, 'p');
  const id = (await open(srv, dir)).json.project.id;
  const r = await srv.request('POST', `/api/projects/${id}/file`, { body: { path: './src//x.js', content: '1' } });
  assert.equal(r.json.path, 'src/x.js');
  assert.equal((await srv.request('GET', `/api/projects/${id}/find?q=${encodeURIComponent('src\\x')}`)).json.results.length, 1);
}));

test('the folder list starts at home and leaves out files and hidden folders', () => withServer(async (srv) => {
  folder(srv, 'code');
  folder(srv, '.hidden');
  fs.writeFileSync(path.join(srv.home, 'file.txt'), '');
  const r = await srv.request('GET', '/api/system/folders');
  assert.equal(r.json.currentDir, srv.home);
  assert.deepEqual(r.json.folders.filter((/** @type {any} */ f) => ['code', '.hidden', 'file.txt'].includes(f.name)).map((/** @type {any} */ f) => f.name), ['code']);
  assert.equal((await srv.request('GET', `/api/system/folders?dir=${encodeURIComponent(path.join(srv.home, 'nope'))}`)).status, 404);
}));

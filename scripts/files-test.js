#!/usr/bin/env node
'use strict';

// ─── Files ───────────────────────────────────────────────────────────────────
// The explorer's server side (server/files.js), on a throwaway folder: every folder can
// be listed however deep it is, dot folders and generated folders are listed (flagged),
// .git never is, no path leaves the project, and folder totals and file search skip
// generated folders. Run with `npm run files:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../server/files');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-files-'));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-files-out-'));
const put = (rel, text = 'x') => { const f = path.join(ROOT, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

async function main() {
  console.log('\nFiles');
  console.log('─'.repeat(70));

  put('src/app.js', 'const a = 1;\nconst b = 2;\n');
  put('src/a/b/c/d/e/f/deep.txt', 'deep');
  put('.github/workflows/ci.yml', 'on: push\n');
  put('.env', 'KEY=1\n');
  put('node_modules/lib/index.js', 'x'.repeat(5000));
  put('.git/HEAD', 'ref: refs/heads/main\n');
  put('.DS_Store', '\0\0');
  put('README.md', '# Hi\n');
  put('img.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  put('file10.txt'); put('file9.txt');
  fs.writeFileSync(path.join(OUTSIDE, 'secret.txt'), 'secret');
  try { fs.symlinkSync(OUTSIDE, path.join(ROOT, 'link-out')); } catch (e) { /* no symlinks here */ }

  // ── Listing ───────────────────────────────────────────────────────────────
  const top = files.listDir(ROOT, '');
  const names = top.entries.map((e) => e.name);
  check('dot folders and files are listed, flagged hidden', top.entries.find((e) => e.name === '.github')?.hidden === true && names.includes('.env'));
  check('generated folders are listed, flagged ignored', top.entries.find((e) => e.name === 'node_modules')?.ignored === true);
  check('.git and .DS_Store are never listed', !names.includes('.git') && !names.includes('.DS_Store'));
  check('folders come first, names in natural order', top.entries[0].type === 'directory'
    && names.indexOf('file9.txt') < names.indexOf('file10.txt'), names.join(' '));
  const app = files.listDir(ROOT, 'src').entries.find((e) => e.name === 'app.js');
  check('entries carry size, date and kind', app.size === 26 && app.mtime > 0 && app.kind === 'JavaScript' && app.path === 'src/app.js');
  check('folders carry how many items they hold', top.entries.find((e) => e.name === 'src').items === 2);
  const deep = files.listDir(ROOT, 'src/a/b/c/d/e/f');
  check('a folder seven levels down can be listed', deep.entries.length === 1 && deep.entries[0].name === 'deep.txt');

  // ── Staying inside the project ───────────────────────────────────────────
  const refused = (fn) => { try { fn(); return false; } catch (e) { return e.status === 403; } };
  check('"../" is refused', refused(() => files.listDir(ROOT, '../')));
  check('an absolute path elsewhere is refused', refused(() => files.listDir(ROOT, OUTSIDE)));
  check('a sibling folder sharing the name\'s prefix is refused', files.resolveInside(ROOT, `../${path.basename(ROOT)}-evil`) === null);
  let missing = null;
  try { files.listDir(ROOT, 'nope'); } catch (e) { missing = e; }
  check('a folder that is gone is a 404, not a crash', missing && missing.status === 404);

  // ── Details ───────────────────────────────────────────────────────────────
  const st = await files.stat(ROOT, 'src/app.js');
  check('properties: lines, text, permissions, location', st.lines === 2 && st.binary === false && /^[rwx-]{9}$/.test(st.permissions) && st.absolute === path.join(ROOT, 'src', 'app.js'));
  const png = await files.stat(ROOT, 'img.png');
  check('a binary file is recognised and gets no line count', png.binary === true && png.lines === undefined && png.kind === 'Image');
  const dir = await files.stat(ROOT, 'src');
  check('a folder\'s properties count its items', dir.type === 'directory' && dir.items === 2);
  let outside = null;
  try { await files.stat(ROOT, '../'); } catch (e) { outside = e; }
  check('properties outside the project are refused', outside && outside.status === 403);

  // ── Totals ────────────────────────────────────────────────────────────────
  const s = await files.summary(ROOT, '');
  check('totals count every file below, however deep', s.files >= 7 && s.partial === false, `${s.files} files, ${s.folders} folders, ${s.bytes} bytes`);
  check('…but not generated folders, which are named instead', s.skipped.includes('node_modules') && !s.largest.some((f) => f.path.startsWith('node_modules')));
  check('kinds, largest and newest are reported', s.kinds.some((k) => k.kind === 'JavaScript') && s.largest.length > 0 && !!s.newest);

  // ── Search ────────────────────────────────────────────────────────────────
  const f1 = await files.find(ROOT, 'deep');
  check('search finds a file seven levels down', f1.results.some((r) => r.path === 'src/a/b/c/d/e/f/deep.txt'));
  const f2 = await files.find(ROOT, 'index');
  check('search skips generated folders', !f2.results.some((r) => r.path.startsWith('node_modules')));
  const f3 = await files.find(ROOT, 'src/a/b');
  check('a query with a "/" matches the path', f3.results.some((r) => r.path === 'src/a/b'));
  const f4 = await files.find(ROOT, 'ci.yml');
  check('search looks inside dot folders', f4.results.some((r) => r.path === '.github/workflows/ci.yml'));
  check('an empty query finds nothing, quickly', (await files.find(ROOT, '  ')).results.length === 0);

  // ── Speed on a real tree ─────────────────────────────────────────────────
  const repo = path.join(__dirname, '..');
  let t = process.hrtime.bigint();
  files.listDir(repo, '');
  const listMs = Number(process.hrtime.bigint() - t) / 1e6;
  t = process.hrtime.bigint();
  const rs = await files.summary(repo, '');
  const sumMs = Number(process.hrtime.bigint() - t) / 1e6;
  check('this checkout: one folder lists, and the whole tree adds up, in good time', listMs < 200 && sumMs < 3000,
    `list ${listMs.toFixed(1)} ms, totals ${sumMs.toFixed(0)} ms for ${rs.files} files`);

  console.log('─'.repeat(70));
  console.log(`${passed} passed, ${failed} failed`);
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

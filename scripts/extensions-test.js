#!/usr/bin/env node
'use strict';

// ─── Extensions ──────────────────────────────────────────────────────────────
// The catalog, installing (catalog, folder, .vsix), what an enabled extension adds to the
// agent picker, skills and tools, and that disabling or uninstalling takes it away again;
// manifest checks; and converting VS Code color themes. Runs on a throwaway data folder,
// with no network (Open VSX and Git installs are not exercised here).
// Run with `npm run ext:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ext-'));
process.env.SWARM_DATA_DIR = DATA;
process.env.HOME = path.join(DATA, 'home');   // no real ~/.claude/skills in the skills list
fs.mkdirSync(process.env.HOME);

const ext = require('../server/extensions');
const vscode = require('../server/extensions/vscode');
const custom = require('../server/agents/custom-store');
const skills = require('../server/agents/skills');
const tools = require('../server/agents/tools');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const rejects = (fn, re) => { try { fn(); return false; } catch (e) { return e.status === 400 && (!re || re.test(e.message)); } };
const write = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

/** A .vsix is a zip; this makes one (stored, not compressed) without any tool. */
function zip(files) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text); const n = Buffer.from(name); const crc = zlib.crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, n, data); centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

async function main() {
  console.log('\nExtensions');
  console.log('─'.repeat(70));

  // ── The catalog ───────────────────────────────────────────────────────────
  const all = ext.list();
  check('every extension in the catalog is valid', all.length >= 15 && all.every((e) => !e.broken && e.builtin), `${all.length} in the catalog`);
  check('…covering themes, agents, skills and tools', ['Themes', 'Agents', 'Skills', 'Tools'].every((c) => all.some((e) => e.categories.includes(c))));
  check('nothing is installed on a first start', all.every((e) => !e.installed) && ext.themes().length === 0 && ext.agents().length === 0);
  const themesOk = all.flatMap((e) => e.contributes.themes).every((t) => /^#[0-9a-f]{6}$/.test(t.colors.bg) && /^#[0-9a-f]{6}$/.test(t.colors.accent));
  check('catalog themes have plain hex colors', themesOk);

  // ── Install, and what it adds ─────────────────────────────────────────────
  ext.installCatalog('swarm.dracula');
  ext.installCatalog('swarm.aider');
  ext.installCatalog('swarm.starter-skills');
  ext.installCatalog('swarm.storybook');
  check('an installed theme is offered, with an id the theme menu can save', ext.themes().some((t) => t.id === 'swarm.dracula.dracula' && t.source === 'Dracula'));
  const aider = custom.get('ext-aider');
  check('an installed agent joins the agent picker', !!aider && aider.command === 'aider' && aider.args.includes('{prompt}') && custom.list().some((a) => a.id === 'ext-aider'));
  check('…and runs as a custom agent would', require('../server/agents/cli-agents').customDefinition(aider).args({ prompt: 'hi', cwd: '/', model: '' }).includes('hi'));
  const sk = skills.list();
  check('installed skills are listed under the extension\'s name', ['Code review', 'Write tests', 'Explain a codebase', 'Commit message'].every((n) => sk.some((s) => s.name === n && s.source === 'Starter Skills')));
  check('…and their instructions reach the model', /Skill: Code review/.test(skills.instructions(sk.filter((s) => s.source === 'Starter Skills').map((s) => s.id))));
  const tl = await tools.list();
  check('an installed tool is listed, without a start command', tl.some((t) => t.id === 'ext-storybook' && t.url === 'http://localhost:6006/' && !t.command && t.extension === 'Storybook'));
  check('…and cannot be deleted from Settings → Tools', tools.remove('ext-storybook') === false);
  check('a user agent can still be added next to them', !!custom.add({ name: 'Mine', command: 'mine', args: '{prompt}' }) && custom.list().length === 2);

  ext.setEnabled('swarm.aider', false);
  ext.setEnabled('swarm.dracula', false);
  check('disabling takes the agent and theme away', !custom.get('ext-aider') && !ext.themes().length);
  ext.setEnabled('swarm.aider', true);
  check('enabling brings them back', !!custom.get('ext-aider'));
  ext.uninstall('swarm.starter-skills');
  check('uninstalling removes the skills, and the catalog keeps its files', !skills.list().some((s) => s.source === 'Starter Skills')
    && ext.get('swarm.starter-skills') && !ext.get('swarm.starter-skills').installed);

  // ── Manifest checks ───────────────────────────────────────────────────────
  const base = { id: 'me.thing', name: 'Thing', contributes: { themes: [{ id: 't', label: 'T', colors: { bg: '#000000', text: '#ffffff', accent: '#ff0000' } }] } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ext-m-'));
  const v = (patch) => () => ext.validate({ ...base, ...patch }, tmp);
  check('a good manifest passes', !!v({})());
  check('an id that is not publisher.name is refused', rejects(v({ id: 'Thing' })) && rejects(v({ id: '../x.y' })));
  const injected = ext.validate({ ...base, contributes: { themes: [{ id: 't', colors: { bg: '#000', text: '#fff', accent: '#f00', link: 'red; background: url(//evil)' } }] } }, tmp);
  check('colors that are not hex are dropped, so nothing can be injected into the page\'s CSS', !('link' in injected.contributes.themes[0].colors));
  check('a theme without bg, text and accent is refused', rejects(v({ contributes: { themes: [{ id: 't', colors: { bg: '#000' } }] } })));
  check('an agent command with shell symbols is refused', rejects(v({ contributes: { agents: [{ id: 'a', command: 'sh -c "rm"', args: '{prompt}' }] } }), /shell/));
  check('an agent without {prompt} in its arguments is refused', rejects(v({ contributes: { agents: [{ id: 'a', command: 'a', args: '--go' }] } }), /\{prompt\}/));
  check('a skill folder outside the extension is refused', rejects(v({ contributes: { skills: ['../../etc'] } }), /outside/));
  check('a tool address that is not http(s) is refused', rejects(v({ contributes: { tools: [{ id: 'x', url: 'javascript:alert(1)' }] } })));
  check('an extension that adds nothing is refused', rejects(v({ contributes: {} }), /adds nothing/));

  // ── From a folder ─────────────────────────────────────────────────────────
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ext-src-'));
  write(src, 'swarm-extension.json', JSON.stringify({ ...base, contributes: { ...base.contributes, skills: ['skills/hello'] } }));
  write(src, 'skills/hello/SKILL.md', '---\nname: Hello\ndescription: Say hello\n---\nSay hello.\n');
  write(src, 'README.md', '# Thing\n');
  write(src, 'node_modules/big/index.js', 'x');
  const secret = path.join(os.tmpdir(), `swarm-ext-secret-${process.pid}.txt`);
  fs.writeFileSync(secret, 'secret');
  try { fs.symlinkSync(secret, path.join(src, 'leak.txt')); } catch (e) { /* no symlinks here */ }
  const inst = ext.installFolder(src);
  const copy = path.join(DATA, '.swarm', 'extensions', 'installed', 'me.thing');
  check('a folder is copied into the data folder', inst.installed && fs.existsSync(path.join(copy, 'skills', 'hello', 'SKILL.md')) && ext.readme('me.thing').startsWith('# Thing'));
  check('…without node_modules or links that point elsewhere', !fs.existsSync(path.join(copy, 'node_modules')) && !fs.existsSync(path.join(copy, 'leak.txt')));
  fs.rmSync(src, { recursive: true, force: true });
  check('…so it keeps working after the original is deleted', skills.list().some((s) => s.name === 'Hello') && ext.themes().some((t) => t.id === 'me.thing.t'));
  check('a folder with the id of a catalog extension is refused', (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ext-dup-'));
    write(d, 'swarm-extension.json', JSON.stringify({ ...base, id: 'swarm.dracula' }));
    try { ext.installFolder(d); return false; } catch (e) { return e.status === 409; }
  })());
  check('a folder that is not an extension is refused clearly', rejects(() => ext.installFolder(process.env.HOME), /not an extension/));
  ext.uninstall('me.thing');
  check('uninstalling deletes the copy', !fs.existsSync(copy) && !ext.get('me.thing'));

  // ── VS Code color themes ──────────────────────────────────────────────────
  const vs = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ext-vs-'));
  write(vs, 'package.json', JSON.stringify({
    name: 'sunrise-theme', displayName: 'Sunrise', publisher: 'Someone', version: '2.1.0', license: 'MIT',
    repository: { url: 'git+https://github.com/someone/sunrise.git' },
    contributes: { themes: [
      { label: 'Sunrise Dark', uiTheme: 'vs-dark', path: './themes/dark.json' },
      { label: 'Sunrise Light', uiTheme: 'vs', path: './themes/light.json' },
      { label: 'Escape', uiTheme: 'vs-dark', path: '../../../etc/passwd' },
    ] },
  }));
  write(vs, 'themes/base.json', '{ "colors": { "textLink.foreground": "#4fc1ff" }, "tokenColors": [ { "scope": "string", "settings": { "foreground": "#ce9178" } } ] }');
  write(vs, 'themes/dark.json', `{
    // comments and trailing commas, as VS Code writes them
    "include": "./base.json",
    "type": "dark",
    "colors": {
      "editor.background": "#1e1e1e",
      "editor.foreground": "#d4d4d4",
      "button.background": "#3a3d4180", /* gray, translucent */
      "activityBarBadge.background": "#ff8800",
      "terminal.ansiRed": "#f44747",
    },
    "tokenColors": [
      { "scope": ["keyword.control", "storage.type"], "settings": { "foreground": "#c586c0" } },
      { "scope": "entity.name.function", "settings": { "foreground": "#dcdcaa" } },
      { "scope": "comment", "settings": { "foreground": "#6a9955", "fontStyle": "italic" } },
      { "scope": "source.js keyword", "settings": { "foreground": "#ff0000" } },
    ],
  }`);
  write(vs, 'themes/light.json', '{ "type": "dark", "colors": { "editor.background": "#fafafa", "editor.foreground": "#333333", "focusBorder": "#0066bf" } }');
  const conv = vscode.convertPackage(vs);
  const [dark, light] = conv.contributes.themes;
  check('a VS Code theme extension becomes a Swarm extension', conv.id === 'someone.sunrise-theme' && conv.name === 'Sunrise' && conv.homepage === 'https://github.com/someone/sunrise' && conv.contributes.themes.length === 2);
  check('theme files with comments, trailing commas and "include" are read', dark.syntax.string === '#ce9178' && dark.colors.link === '#4fc1ff');
  check('syntax colors come from the matching token scopes', dark.syntax.keyword === '#c586c0' && dark.syntax.function === '#dcdcaa' && dark.syntax.comment === '#6a9955');
  check('the accent is a color that stands out, not a translucent gray', dark.colors.accent === '#ff8800', dark.colors.accent);
  check('light or dark follows the actual background', dark.type === 'dark' && light.type === 'light');
  check('a theme path outside the extension is skipped', !conv.contributes.themes.some((t) => t.label === 'Escape'));
  check('a VS Code extension that is not a theme is refused with a reason', (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ext-nt-'));
    write(d, 'package.json', JSON.stringify({ name: 'linter', publisher: 'x', contributes: { commands: [] } }));
    try { vscode.convertPackage(d); return false; } catch (e) { return /not a color theme/.test(e.message); }
  })());

  // ── .vsix ─────────────────────────────────────────────────────────────────
  const files = {};
  for (const rel of ['package.json', 'themes/base.json', 'themes/dark.json', 'themes/light.json']) files[`extension/${rel}`] = fs.readFileSync(path.join(vs, rel), 'utf8');
  files['extension.vsixmanifest'] = '<PackageManifest/>';
  const vsix = await ext.installVsix(zip(files), { from: 'sunrise.vsix' });
  check('a .vsix installs, converted, with its themes offered', vsix.id === 'someone.sunrise-theme' && vsix.source === 'vsix' && ext.themes().filter((t) => t.extension === 'someone.sunrise-theme').length === 2);
  check('the converted copy keeps a Swarm manifest next to the original files',
    fs.existsSync(path.join(DATA, '.swarm', 'extensions', 'installed', 'someone.sunrise-theme', 'swarm-extension.json')));
  let notZip = null;
  try { await ext.installVsix(Buffer.from('not a zip at all')); } catch (e) { notZip = e; }
  check('a file that is not a .vsix is refused', notZip && notZip.status === 400);

  console.log('─'.repeat(70));
  console.log(`${passed} passed, ${failed} failed`);
  for (const d of [DATA, tmp, vs]) fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(secret, { force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

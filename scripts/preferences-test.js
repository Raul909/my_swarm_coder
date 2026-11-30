#!/usr/bin/env node
'use strict';

// ─── Preferences ─────────────────────────────────────────────────────────────
// Theme, text sizes, editor, terminal and explorer options (server/preferences.js). What
// matters: a value that is not in the schema never reaches the page, a partial update
// keeps the rest, and the file survives a reload. Run with `npm run prefs:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-prefs-'));
process.env.SWARM_DATA_DIR = DATA;
const prefs = require('../server/preferences');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

console.log('\nPreferences');
console.log('─'.repeat(70));

const d = prefs.read();
check('a first start gets the defaults', d.appearance.followSystem === true && d.appearance.darkTheme === 'swarm-dark' && d.editor.tabSize === 2);
check('…and every default passes its own check',
  Object.entries(prefs.SCHEMA).every(([g, fields]) => Object.entries(fields).every(([k, [def, valid]]) => valid(def) && d[g][k] === def)));

const a = prefs.update({ editor: { fontSize: 15, tabSize: 4 } });
check('a partial update changes only what it names', a.editor.fontSize === 15 && a.editor.tabSize === 4 && a.editor.lineNumbers === true && a.appearance.theme === 'swarm-dark');

const b = prefs.update({
  editor: { fontSize: 99, tabSize: 3, fontFamily: 'Comic Sans', autoSave: 'always' },
  appearance: { theme: 'x"; background: url(evil)', chatFontSize: '16', followSystem: 'yes' },
  terminal: { fontSize: -1 },
  evil: { a: 1 },
  __proto__: { polluted: true },
});
check('out-of-range, wrongly typed and unknown values are dropped',
  b.editor.fontSize === 15 && b.editor.tabSize === 4 && b.editor.fontFamily === 'system' && b.editor.autoSave === 'off'
  && b.appearance.theme === 'swarm-dark' && b.appearance.chatFontSize === 14 && b.appearance.followSystem === true
  && b.terminal.fontSize === 12.5 && !('evil' in b) && ({}).polluted === undefined);

prefs.update({ appearance: { followSystem: false, theme: 'dracula-theme.dracula' }, explorer: { showHidden: false } });
const onDisk = JSON.parse(fs.readFileSync(path.join(DATA, '.swarm', 'preferences.json'), 'utf8'));
check('a theme from an extension is a valid choice, and changes are written to the data folder',
  onDisk.appearance.theme === 'dracula-theme.dracula' && onDisk.explorer.showHidden === false && onDisk.editor.fontSize === 15);

fs.writeFileSync(path.join(DATA, '.swarm', 'preferences.json'), JSON.stringify({ editor: { tabSize: 'eight', fontSize: 13 } }));
const hand = prefs.read();
check('a hand-edited file is read through the same checks', hand.editor.tabSize === 2 && hand.editor.fontSize === 13);

fs.writeFileSync(path.join(DATA, '.swarm', 'preferences.json'), '{ not json');
check('a corrupt file falls back to the defaults', prefs.read().editor.fontSize === 12.5);

const r = prefs.reset();
check('reset goes back to the defaults', JSON.stringify(r) === JSON.stringify(prefs.defaults()));

console.log('─'.repeat(70));
console.log(`${passed} passed, ${failed} failed`);
fs.rmSync(DATA, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

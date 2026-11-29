#!/usr/bin/env node
'use strict';

// ─── Prompt compression tests ────────────────────────────────────────────────
// The property that matters most is not the ratio — it is that nothing the model needs
// changes. A compressor that saves 60% and silently reindents a Python block has made
// the app worse. Run with `npm run compression:check`.

// Throwaway data folder: these checks read and change settings, and must neither touch
// nor depend on the real ones (a user's Battery saver once made them fail, and a run
// once left the user's preset changed).
process.env.SWARM_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-test-'));
const { compress, headerFor } = require('../server/context/compressor');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const PY = '```python\ndef f(xs):\n    total = 0\n    for x in xs:\n        if x > 0:\n            total += x\n    return total\n```';
const BIG = '```js\n' + Array.from({ length: 200 }, (_, i) => `const line${i} = ${i} * 2;`).join('\n') + '\n```';

const convo = (extra = []) => [
  { role: 'system', content: 'You are a coder.\n\n\n\n\nBe careful.   ' },
  { role: 'user', content: `Here is my file:\n${BIG}` },
  { role: 'assistant', content: 'Looks fine.' },
  { role: 'user', content: `Same file again:\n${BIG}` },
  { role: 'assistant', content: 'Still fine.' },
  ...extra,
  { role: 'user', content: `Now fix this:\n${PY}` },
];

console.log('\nPrompt compression tests');
console.log('─'.repeat(70));

// ── Safety: the live turn and the system prompt keep their meaning ──────────
{
  const src = convo();
  const { messages } = compress(src, { mode: 'aggressive' });

  const lastIn = src[src.length - 1].content;
  const lastOut = messages[messages.length - 1].content;
  check('the live user turn is passed through untouched', lastOut === lastIn);
  check('indentation inside code survives', lastOut.includes('        if x > 0:'),
    'nested Python block intact');
  check('system prompt is preserved in substance',
    messages[0].content.startsWith('You are a coder.') && messages[0].content.includes('Be careful'));
  check('caller messages are never mutated', src[0].content.endsWith('   '),
    'original still has its trailing whitespace');
}

// ── lite ────────────────────────────────────────────────────────────────────
{
  const { messages, stats } = compress([
    { role: 'system', content: 'a   \nb\t\n\n\n\n\nc' },
    { role: 'user', content: 'hi' },
  ], { mode: 'lite' });
  check('trailing whitespace is stripped', !/[ \t]+\n/.test(messages[0].content));
  check('long blank runs are collapsed', !/\n{4,}/.test(messages[0].content));
  check('lite alone reports only the lite engine', stats.engines.join('+') === 'lite', stats.engines.join('+'));

  const blob = 'x'.repeat(20) + ' data:image/png;base64,' + 'A'.repeat(4000);
  const out = compress([{ role: 'system', content: blob }, { role: 'user', content: 'go' }], { mode: 'lite' });
  check('embedded base64 is elided', out.messages[0].content.includes('base64 elided'),
    `${blob.length} → ${out.messages[0].content.length} chars`);
}

// ── dedup ───────────────────────────────────────────────────────────────────
{
  const { messages, stats } = compress(convo(), { mode: 'balanced' });
  const joined = messages.map(m => m.content).join('\n');
  check('a repeated block becomes a back-reference', /identical to block:[a-z0-9]+/.test(joined));
  check('the first copy is kept whole', joined.includes('const line199 = 199 * 2;'),
    'anchor block still present in full');
  check('dedup engine is reported', stats.engines.includes('dedup'), stats.engines.join('+'));
  check('dedup actually saves', stats.savedChars > BIG.length * 0.8,
    `saved ${stats.savedChars} chars (${(stats.ratio * 100).toFixed(1)}%)`);
}

// ── rtk ─────────────────────────────────────────────────────────────────────
{
  const { messages, stats } = compress(convo(), { mode: 'aggressive' });
  const history = messages.slice(1, -1).map(m => m.content).join('\n');
  check('oversized history blocks are middle-elided', /elided from the middle/.test(history));
  check('head and tail of an elided block survive',
    history.includes('const line0 = 0 * 2;') && history.includes('const line199 = 199 * 2;'));
  check('aggressive stacks all three engines', stats.engines.join('+') === 'lite+dedup+rtk', stats.engines.join('+'));
}

// ── Modes & reporting ───────────────────────────────────────────────────────
{
  const src = convo();
  const off = compress(src, { mode: 'off' });
  check('off is a true no-op', off.messages === src && off.stats.savedChars === 0);

  const unknown = compress(src, { mode: 'not-a-mode' });
  check('an unknown mode falls back to the default', unknown.stats.mode === 'balanced', unknown.stats.mode);

  const lite = compress(src, { mode: 'lite' }).stats;
  const bal = compress(src, { mode: 'balanced' }).stats;
  const agg = compress(src, { mode: 'aggressive' }).stats;
  check('savings increase with mode strength', agg.savedChars >= bal.savedChars && bal.savedChars > lite.savedChars,
    `lite ${lite.savedChars} < balanced ${bal.savedChars} <= aggressive ${agg.savedChars}`);

  check('stats add up', bal.beforeChars - bal.savedChars === bal.afterChars,
    `${bal.beforeChars} - ${bal.savedChars} = ${bal.afterChars}`);

  const h = headerFor(bal);
  check('header reports mode, engines and ratio',
    /mode=balanced/.test(h) && /engines=/.test(h) && /ratio=/.test(h), h);
}

// ── Degenerate input ────────────────────────────────────────────────────────
{
  check('empty conversation is safe', compress([], { mode: 'aggressive' }).stats.savedChars === 0);
  const single = compress([{ role: 'user', content: PY }], { mode: 'aggressive' });
  check('a single turn is never compressed away', single.messages[0].content.includes('        if x > 0:'));
  const noStr = compress([{ role: 'system', content: null }, { role: 'user', content: 'hi' }], { mode: 'aggressive' });
  check('non-string content does not throw', noStr.messages.length === 2);
}

console.log('');
console.log(`  ${passed}/${passed + failed} checks passed`);
console.log('');
process.exit(failed === 0 ? 0 : 1);

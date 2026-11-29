#!/usr/bin/env node
'use strict';

// ─── Task-aware routing tests ────────────────────────────────────────────────
// The router should pick the model that suits the task, not just whichever provider is
// fastest: a quick question lands on a fast small model, a hard one on the strongest
// model in reach. Run with `npm run task:check`.
//
// No network and no keys: profiles are pure functions, and the model ranking is driven
// with synthetic provider scores over the curated model lists in endpoints.js.

const { profile } = require('../server/routing/task-profile');
const modelFit = require('../server/routing/model-fit');
const router = require('../server/provider-router');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const show = (p) => `${p.difficultyName} ${p.category}${p.why.length ? ` (${p.why.join('; ')})` : ''}`;

console.log('\nTask-aware routing tests');
console.log('─'.repeat(70));

// ── Profiles ───────────────────────────────────────────────────────────────
{
  const email = profile('simple', 'Write an email to my landlord asking to fix the heater.');
  check('"write an email" is writing, not code', email.category === 'writing', show(email));

  const oneLiner = profile('simple', 'Write a one-line JavaScript function that adds two numbers. Code only.');
  check('a one-liner is easy code', oneLiner.category === 'code' && oneLiner.difficulty === 0, show(oneLiner));

  const sse = profile('simple', 'Write a production-ready Express SSE endpoint with rate limiting and authentication.');
  check('a production endpoint with auth is hard code', sse.category === 'code' && sse.difficulty === 2, show(sse));

  const design = profile('simple', 'Design a system for real-time collaborative editing. What are the trade-offs between CRDTs and OT?');
  check('a system design question is planning, at least medium', design.category === 'plan' && design.difficulty >= 1, show(design));

  const proof = profile('simple', 'Prove that the square root of 2 is irrational.');
  check('a proof is reasoning, at least medium', proof.category === 'reasoning' && proof.difficulty >= 1, show(proof));

  const oauth = profile('simple', 'Write a production-ready, secure OAuth flow with refresh tokens.');
  check('an OAuth flow is code', oauth.category === 'code', show(oauth));

  const hello = profile('simple', 'hi');
  check('small talk is easy general', hello.category === 'general' && hello.difficulty === 0, show(hello));

  const spec = profile('simple', [
    'Build the checkout service:',
    '- validate the cart against inventory',
    '- apply discount codes',
    '- charge through the payment provider with retries',
    '- emit an order-created event',
    'It must be thread-safe and handle edge cases.',
  ].join('\n'));
  check('a multi-requirement spec is hard', spec.difficulty === 2, show(spec));

  const build = profile('build', 'rename this variable');
  check('build mode sets a floor of medium code', build.category === 'code' && build.difficulty >= 1, show(build));

  const img = profile('simple', [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,xx' } }]);
  check('an image requires a vision provider', img.requiredCap === 'vision', show(img));
}

// ── Model fit ──────────────────────────────────────────────────────────────
{
  check('parameter count is read from the id', modelFit.paramsB('nvidia/nemotron-3-ultra-550b-a55b') === 550
    && modelFit.paramsB('openai/gpt-oss-20b') === 20 && modelFit.paramsB('gemini-2.5-pro') === 0);

  const big = { id: 'x-coder-550b', role: 'coder', tier: 2 };
  const small = { id: 'x-mini', role: 'general', tier: 0 };
  const easy = { category: 'code', difficulty: 0 };
  const hard = { category: 'code', difficulty: 2 };
  check('an easy task prefers the small fast model',
    modelFit.score('groq', small, easy).total > modelFit.score('groq', big, easy).total,
    `small ${modelFit.score('groq', small, easy).total} vs big ${modelFit.score('groq', big, easy).total}`);
  check('a hard task prefers the strong model',
    modelFit.score('groq', big, hard).total > modelFit.score('groq', small, hard).total,
    `big ${modelFit.score('groq', big, hard).total} vs small ${modelFit.score('groq', small, hard).total}`);

  const coder = { id: 'c', role: 'coder', tier: 2 };
  const writer = { id: 'w', role: 'general', tier: 2 };
  check('a coding model wins code, a general model wins writing',
    modelFit.quality(coder, 'code') > modelFit.quality(writer, 'code')
    && modelFit.quality(writer, 'writing') > modelFit.quality(coder, 'writing'));

  check('a conversation larger than the context window is rejected',
    !modelFit.fitsContext({ ctx: 8192 }, 9000, 1000) && modelFit.fitsContext({ ctx: 131072 }, 9000, 4096));

  // Reliability still matters: a flaky provider loses to a healthy one with an equal model.
  check('reliability breaks ties between equal models',
    modelFit.score('nvidia', big, hard, 0.95).total > modelFit.score('nvidia', big, hard, 0.4).total);
}

// ── The router, model-first ────────────────────────────────────────────────
{
  // Two healthy providers with their curated models (no live listing in a test).
  const eligible = [
    { provider: 'groq', total: 0.9, eligible: true },
    { provider: 'nvidia', total: 0.85, eligible: true },
  ];
  const rank = (text) => router._rankModels(eligible, router.classifyTask('simple', text), {});

  const easyPick = rank('Write a one-line JavaScript function that adds two numbers. Code only.')[0];
  const hardPick = rank('Write a production-ready, thread-safe Express SSE endpoint with rate limiting, authentication and edge cases handled.')[0];
  check('easy and hard tasks route to different models', easyPick.model !== hardPick.model,
    `easy → ${easyPick.provider}·${easyPick.model}, hard → ${hardPick.provider}·${hardPick.model}`);
  check('the hard task gets a top-tier model', hardPick.quality >= 0.82, `quality ${hardPick.quality}`);
  check('the easy task gets a fast model', easyPick.speed >= 0.75, `speed ${easyPick.speed}`);

  const planPick = rank('Design the architecture for a multi-region payments platform and explain the trade-offs.')[0];
  check('a design question goes to a planning-capable model', planPick.quality >= 0.82,
    `${planPick.provider}·${planPick.model} quality ${planPick.quality}`);

  // A provider that is barely alive loses the hard task to a healthy one.
  const shaky = router._rankModels([
    { provider: 'groq', total: 0.15, eligible: true },
    { provider: 'nvidia', total: 0.9, eligible: true },
  ], router.classifyTask('simple', 'Write a production-ready, secure OAuth flow with refresh tokens and edge cases.'), {})[0];
  check('a struggling provider is passed over for a healthy one', shaky.provider === 'nvidia', `${shaky.provider}·${shaky.model}`);

  // The context gate removes models a long conversation would overflow.
  const huge = router._modelPool('groq', { promptTokens: 200000, maxTokens: 4096 });
  check('when nothing fits, the pool is kept rather than emptied', huge.length > 0);
}

console.log('─'.repeat(70));
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

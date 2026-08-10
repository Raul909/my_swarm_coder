#!/usr/bin/env node
'use strict';

// ─── SSE writer tests ────────────────────────────────────────────────────────
// The batching is only acceptable if it changes nothing the client sees: same events,
// same order, same time-to-first-token. Those are asserted first; the syscall reduction
// is measured after. Run with `npm run sse:check`.

const SSEWriter = require('../server/sse-writer');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

// Stand-in for an Express response that records every physical write.
function fakeRes() {
  const writes = [];
  return {
    writes,
    write(s) { writes.push(s); return true; },
    flush() {},
    end() { this.ended = true; },
    ended: false,
    on() {},
  };
}

const parseEvents = (writes) => writes.join('')
  .split('\n\n')
  .filter(b => b.startsWith('data: '))
  .map(b => JSON.parse(b.slice(6)));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('\nSSE writer tests');
  console.log('─'.repeat(70));

  // ── Nothing is lost or reordered ──────────────────────────────────────────
  {
    const res = fakeRes();
    const sse = new SSEWriter(res, { frameMs: 10 });
    sse.send({ type: 'meta', provider: 'groq' });
    for (let i = 0; i < 50; i++) sse.send({ type: 'chunk', content: `tok${i}` });
    sse.send({ type: 'done', stats: { tps: 200 } });
    sse.end();

    const events = parseEvents(res.writes);
    check('every event survives batching', events.length === 52, `${events.length} events`);
    check('order is preserved',
      events[0].type === 'meta' && events[51].type === 'done'
      && events.slice(1, 51).every((e, i) => e.content === `tok${i}`));
    check('the response is closed', res.ended);
  }

  // ── TTFT is untouched ─────────────────────────────────────────────────────
  {
    const res = fakeRes();
    const sse = new SSEWriter(res, { frameMs: 50 });
    sse.send({ type: 'meta', provider: 'groq' });
    const writesBeforeFirstToken = res.writes.length;
    sse.send({ type: 'chunk', content: 'first' });
    check('the first token is written immediately, not held for a frame',
      res.writes.length === writesBeforeFirstToken + 1,
      'time-to-first-token is unaffected by batching');

    const before = res.writes.length;
    sse.send({ type: 'chunk', content: 'second' });
    check('subsequent tokens are deferred to the frame boundary', res.writes.length === before);
    await sleep(70);
    check('the deferred frame is flushed by the timer', res.writes.length > before);
    sse.end();
  }

  // ── Control frames are never delayed ──────────────────────────────────────
  {
    const res = fakeRes();
    const sse = new SSEWriter(res, { frameMs: 1000 });
    sse.send({ type: 'chunk', content: 'a' });          // first — immediate
    sse.send({ type: 'chunk', content: 'b' });          // deferred
    const before = res.writes.length;
    sse.send({ type: 'info', message: 'Failover → nvidia' });
    check('control events flush the queue at once', res.writes.length > before,
      'a failover notice cannot wait a frame');

    const res2 = fakeRes();
    const sse2 = new SSEWriter(res2, { frameMs: 1000 });
    sse2.send({ type: 'chunk', content: 'a' });
    sse2.send({ type: 'chunk', content: 'b' });
    sse2.send({ error: 'all providers unavailable' });
    const events = parseEvents(res2.writes);
    check('errors are never left queued', events.some(e => e.error), `${events.length} events delivered`);
  }

  // ── end() must not strand queued frames ───────────────────────────────────
  {
    const res = fakeRes();
    const sse = new SSEWriter(res, { frameMs: 10000 });
    sse.send({ type: 'chunk', content: 'first' });
    sse.send({ type: 'chunk', content: 'queued-1' });
    sse.send({ type: 'chunk', content: 'queued-2' });
    sse.end();
    const events = parseEvents(res.writes);
    check('end() flushes what is still queued', events.length === 3,
      `${events.length} events, none lost to the close`);
    check('writes after end() are ignored', (sse.send({ type: 'chunk', content: 'late' }), parseEvents(res.writes).length === 3));
  }

  // ── A dead socket does not throw ──────────────────────────────────────────
  {
    const res = fakeRes();
    res.write = () => { throw new Error('EPIPE: client hung up'); };
    const sse = new SSEWriter(res, { frameMs: 10 });
    let threw = false;
    try { sse.send({ type: 'meta' }); sse.send({ type: 'chunk', content: 'x' }); sse.end(); }
    catch (e) { threw = true; }
    check('a client hanging up mid-stream does not throw', !threw);
  }

  // ── Backpressure guard ────────────────────────────────────────────────────
  {
    const res = fakeRes();
    const sse = new SSEWriter(res, { frameMs: 100000 });
    sse.send({ type: 'chunk', content: 'first' });
    const before = res.writes.length;
    const big = 'x'.repeat(4096);
    for (let i = 0; i < 40; i++) sse.send({ type: 'chunk', content: big });
    check('a large backlog flushes on size, not just on time', res.writes.length > before,
      'the 64KB ceiling bounds memory held per stream');
    sse.end();
  }

  // ── Measured reduction ────────────────────────────────────────────────────
  console.log('');
  console.log('  Measured — 2000 tokens at ~500 tok/s (Groq-class streaming)');
  console.log('  ' + '─'.repeat(60));
  {
    const TOKENS = 2000;
    const res = fakeRes();
    const sse = new SSEWriter(res, { frameMs: 16 });
    sse.send({ type: 'meta', provider: 'groq' });

    // Feed tokens at a realistic rate, letting real timers drive the frame boundaries.
    for (let i = 0; i < TOKENS; i++) {
      sse.send({ type: 'chunk', content: 'token ' });
      if (i % 8 === 7) await sleep(16);      // ~500 tokens/second
    }
    sse.send({ type: 'done', stats: {} });
    sse.end();

    const events = parseEvents(res.writes);
    const naive = events.length;             // the old path: one write per event
    const actual = res.writes.length;

    console.log(`  events delivered      : ${events.length}`);
    console.log(`  writes before (1/event): ${naive}`);
    console.log(`  writes after (batched) : ${actual}`);
    console.log(`  reduction              : ${(100 * (1 - actual / naive)).toFixed(1)}%`);
    console.log('');

    check('all tokens still arrive', events.filter(e => e.type === 'chunk').length === TOKENS);
    check('syscalls are materially reduced', actual < naive * 0.35,
      `${naive} → ${actual} writes (${(naive / actual).toFixed(1)}× fewer)`);
  }

  console.log('');
  console.log(`  ${passed}/${passed + failed} checks passed`);
  console.log('');
  return failed === 0 ? 0 : 1;
}

main().then(c => process.exit(c)).catch(e => { console.error('test crashed:', e); process.exit(1); });

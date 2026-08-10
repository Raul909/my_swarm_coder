#!/usr/bin/env node
'use strict';

// ─── Vector store tests + benchmark ──────────────────────────────────────────
// Correctness first: the packed float32 layout must return the SAME ranking as the
// reference float64 array-of-arrays implementation, or the speedup is worthless.
// Then the benchmark, because "optimized for the cache" is a claim that has to be
// measured on the machine it claims to be optimized for.
// Run with `npm run vector:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const VectorStore = require('../server/vector/store');
const embedder = require('../server/vector/embedder');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const DIM = 384;
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vecstore-')), 'v.json');

// Reference implementation: exactly what the store used to do.
function referenceSearch(rows, docs, q, topK, threshold) {
  const cosine = (a, b) => {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    const n = Math.sqrt(na) * Math.sqrt(nb);
    return n === 0 ? 0 : dot / n;
  };
  return rows.map((v, i) => ({ i, score: cosine(q, v) }))
    .sort((a, b) => b.score - a.score)
    .filter(s => s.score > threshold)
    .slice(0, topK)
    .map(s => ({ ...docs[s.i], score: Math.round(s.score * 1000) / 1000 }));
}

function randomUnit(dim, seed) {
  let x = seed;
  const v = new Array(dim);
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    x = Math.sin(x * 9301 + 49297) * 49297;
    v[i] = (x - Math.floor(x)) - 0.5;
    sum += v[i] * v[i];
  }
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < dim; i++) v[i] *= inv;
  return v;
}

// Independent random vectors in 384 dimensions are almost exactly orthogonal, so every
// similarity lands near zero and falls under the relevance floor. A corpus like that
// makes the comparison test pass vacuously (empty === empty) and flatters the benchmark,
// because the packed path skips its insertion work when nothing clears the threshold.
// Real embeddings are clustered by topic, so the fixture is too: rows are drawn around a
// small number of centroids, which puts a realistic fraction of them above the floor.
function clusteredCorpus(n, dim, centroidCount = 8, seed = 1) {
  const centroids = Array.from({ length: centroidCount }, (_, c) => randomUnit(dim, seed + c * 7919));
  const blend = (centroid, noise, w = 0.75) => {
    const v = new Array(dim);
    let sum = 0;
    for (let i = 0; i < dim; i++) { v[i] = centroid[i] * w + noise[i] * (1 - w); sum += v[i] * v[i]; }
    const inv = 1 / Math.sqrt(sum);
    for (let i = 0; i < dim; i++) v[i] *= inv;
    return v;
  };
  const rows = Array.from({ length: n }, (_, i) =>
    blend(centroids[i % centroidCount], randomUnit(dim, seed + 1000 + i)));
  return { rows, centroids, blend };
}

async function main() {
  console.log('\nVector store tests');
  console.log('─'.repeat(70));

  await embedder.init();
  console.log(`  embedder  ${embedder.mode} · ${embedder.dim}d`);
  console.log('');

  // ── Correctness against real text ─────────────────────────────────────────
  {
    const store = new VectorStore(tmp(), { maxDocs: 100 });
    const corpus = [
      'the quick brown fox jumps over the lazy dog',
      'python list comprehensions build lists from iterables',
      'javascript promises represent eventual completion of async operations',
      'rust ownership rules prevent data races at compile time',
      'how do I sort an array of objects by a key in javascript',
      'matplotlib renders charts to a headless Agg backend',
    ];
    for (const t of corpus) await store.add(t, { src: 'test' }, { save: false });

    const hits = await store.search('sorting arrays in JS', 3);
    check('search returns results', hits.length > 0, `${hits.length} hits`);
    check('most relevant document ranks first',
      /sort an array/.test(hits[0].text), `top: "${hits[0].text.slice(0, 44)}…" @ ${hits[0].score}`);
    check('scores are descending', hits.every((h, i) => i === 0 || hits[i - 1].score >= h.score),
      hits.map(h => h.score).join(' ≥ '));
    check('documents keep their metadata', hits[0].metadata && hits[0].metadata.src === 'test');
    check('topK is respected', (await store.search('anything', 2)).length <= 2);
  }

  // ── Ranking must match the reference implementation ───────────────────────
  {
    const N = 400;
    const { rows, centroids, blend } = clusteredCorpus(N, DIM);
    const docs = rows.map((_, i) => ({ id: i, text: `doc ${i}`, metadata: {}, timestamp: 0 }));

    const store = new VectorStore(tmp(), { maxDocs: N });
    store.dim = DIM;
    for (let i = 0; i < N; i++) { store._writeRow(i, rows[i]); store._count++; }
    store.documents = docs;

    const q = blend(centroids[3], randomUnit(DIM, 424242));
    const origEmbed = embedder.embed.bind(embedder);
    embedder.embed = async () => q;                       // pin the query vector
    const mine = await store.search('ignored', 5);
    embedder.embed = origEmbed;

    const threshold = embedder.mode === 'mock' ? 0.0 : 0.15;
    const ref = referenceSearch(rows, docs, q, 5, threshold);

    // Guard against the comparison passing because both sides returned nothing.
    check('the ranking fixture actually produces hits', mine.length === 5 && ref.length === 5,
      `packed ${mine.length}, reference ${ref.length}`);
    check('packed layout ranks identically to the reference',
      mine.length > 0 && mine.map(h => h.id).join(',') === ref.map(h => h.id).join(','),
      `ids ${mine.map(h => h.id).join(',')}`);
    const maxDelta = mine.length
      ? Math.max(...mine.map((h, i) => Math.abs(h.score - (ref[i]?.score ?? 0))))
      : Infinity;
    check('scores match the reference within float32 precision', maxDelta <= 0.002,
      `max delta ${maxDelta.toFixed(5)} over ${mine.length} hits`);
  }

  // ── Persistence, including the legacy format ──────────────────────────────
  {
    const file = tmp();
    const a = new VectorStore(file, { maxDocs: 50 });
    await a.add('persisted document about kubernetes operators', { k: 1 }, { save: false });
    await a.add('another about postgres vacuum tuning', { k: 2 }, { save: false });
    a.save();
    await new Promise(r => setTimeout(r, 120));

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    check('saved in the packed format', raw.format === 'f32-matrix-v1' && typeof raw.embeddings === 'string',
      `${raw.count} vectors, base64 payload`);

    const b = new VectorStore(file, { maxDocs: 50 });
    check('reloads with the same corpus', b.size === 2, `${b.size} documents`);
    const hits = await b.search('postgres vacuum', 1);
    check('reloaded index still searches correctly', hits.length === 1 && /postgres/.test(hits[0].text),
      hits[0]?.text);

    // Legacy array-of-arrays must still load.
    const legacyFile = tmp();
    fs.writeFileSync(legacyFile, JSON.stringify({
      documents: [
        { id: 0, text: 'legacy vector about docker layers', metadata: {}, timestamp: 0 },
        { id: 1, text: 'legacy vector about tls handshakes', metadata: {}, timestamp: 0 },
      ],
      embeddings: [randomUnit(DIM, 7), randomUnit(DIM, 8)],
      mode: 'bge',
    }));
    const legacy = new VectorStore(legacyFile, { maxDocs: 50 });
    check('legacy array-of-arrays index still loads', legacy.size === 2, `${legacy.stats().vectors} vectors upgraded`);
    check('upgraded index reports packed stats', legacy.stats().matrixMb >= 0 && legacy.stats().dim === DIM,
      JSON.stringify(legacy.stats()));
  }

  // ── Trimming ──────────────────────────────────────────────────────────────
  {
    const store = new VectorStore(tmp(), { maxDocs: 10 });
    for (let i = 0; i < 25; i++) await store.add(`document number ${i}`, { i }, { save: false });
    check('maxDocs is enforced', store.size === 10, `${store.size} documents retained`);
    check('trimming keeps the newest', store.documents[store.documents.length - 1].text.includes('24'),
      store.documents[store.documents.length - 1].text);
    check('vector count tracks document count', store.stats().vectors === store.size);
    const hits = await store.search('document number 24', 1);
    check('search works after trimming', hits.length === 1, hits[0]?.text);
  }

  // ── Degenerate ────────────────────────────────────────────────────────────
  {
    const empty = new VectorStore(tmp(), { maxDocs: 10 });
    check('empty store returns no hits', (await empty.search('anything', 5)).length === 0);
    const one = new VectorStore(tmp(), { maxDocs: 10 });
    await one.add('solitary', {}, { save: false });
    check('topK larger than the corpus is safe', (await one.search('solitary', 50)).length <= 1);
    one.clear();
    check('clear empties the index', one.size === 0 && one.stats().vectors === 0);
  }

  // ── Benchmark ─────────────────────────────────────────────────────────────
  console.log('');
  console.log('  Benchmark — 6000 × 384d, top-5, 200 queries');
  console.log('  ' + '─'.repeat(60));
  {
    const N = 6000, Q = 200;
    const { rows, centroids, blend } = clusteredCorpus(N, DIM);
    const docs = rows.map((_, i) => ({ id: i, text: `doc ${i}`, metadata: {}, timestamp: 0 }));
    // Queries drawn from the same centroids, so a realistic slice of the corpus clears
    // the relevance floor and BOTH paths do their full amount of work.
    const queries = Array.from({ length: Q }, (_, i) =>
      blend(centroids[i % centroids.length], randomUnit(DIM, 100000 + i)));

    const store = new VectorStore(tmp(), { maxDocs: N });
    store.dim = DIM;
    store._ensureCapacity(N);
    for (let i = 0; i < N; i++) { store._writeRow(i, rows[i]); store._count++; }
    store.documents = docs;

    const origEmbed = embedder.embed.bind(embedder);
    let qi = 0;
    embedder.embed = async () => queries[qi];

    // warm both paths
    for (qi = 0; qi < 10; qi++) { await store.search('x', 5); referenceSearch(rows, docs, queries[qi], 5, 0.15); }

    const t0 = Date.now();
    for (qi = 0; qi < Q; qi++) await store.search('x', 5);
    const packedMs = Date.now() - t0;

    const t1 = Date.now();
    for (let i = 0; i < Q; i++) referenceSearch(rows, docs, queries[i], 5, 0.15);
    const refMs = Date.now() - t1;

    embedder.embed = origEmbed;

    const packedMem = store.stats().matrixMb;
    const refMem = (N * DIM * 8) / 1048576;

    console.log(`  reference (float64 array-of-arrays, full sort) : ${refMs}ms  (${refMs / Q}ms/query, ~${refMem.toFixed(1)}MB payload)`);
    console.log(`  packed    (float32 matrix, dot, top-K insert)  : ${packedMs}ms  (${(packedMs / Q).toFixed(2)}ms/query, ${packedMem}MB)`);
    console.log(`  speedup                                        : ${(refMs / Math.max(1, packedMs)).toFixed(2)}×`);
    console.log('');

    check('packed layout is faster than the reference', packedMs < refMs,
      `${(refMs / Math.max(1, packedMs)).toFixed(2)}× on this machine`);
    check('index fits the P-cluster L2 (16MB)', packedMem < 16,
      `${packedMem}MB packed vs ~${refMem.toFixed(1)}MB unpacked`);
  }

  console.log('');
  console.log(`  ${passed}/${passed + failed} checks passed`);
  console.log('');
  return failed === 0 ? 0 : 1;
}

main().then(c => process.exit(c)).catch(err => { console.error('test crashed:', err); process.exit(1); });

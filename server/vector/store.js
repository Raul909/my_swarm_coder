const fs = require('fs');
const path = require('path');
const embedder = require('./embedder');
const logger = require('../logger');
const settings = require('../settings');
const { readJson, isCorrupt } = require('../utils/atomic-json');

// ─── File-persisted vector store ─────────────────────────────────────────────
// One instance per corpus: the global knowledge base, or a single project's codebase
// index. Cosine top-K with a mode-aware relevance floor (mock embeddings are noisy, so
// we don't filter them).
//
// Layout matters here more than it looks. The previous shape was an array of 384-element
// JS arrays — one heap object per document, holding float64s, scattered wherever the
// allocator put them. Scanning it walks a pointer chase across thousands of objects and
// reads 8 bytes for every value the model produced as a float32.
//
// This machine has a 16MB L2 shared across the performance cluster and 128-byte cache
// lines. 6000 documents in one contiguous Float32Array is 9.2MB — it fits in L2 and every
// cache line fetched carries 32 useful values. The same corpus as boxed float64 arrays is
// 18.4MB of payload plus per-array headers, and touches memory in an order the prefetcher
// cannot predict.
//
// Two further consequences of the embeddings being unit-normalized (verified: BGE and the
// mock fallback both return L2 = 1.0):
//   - cosine(a,b) reduces to a plain dot product. The general form computes ‖a‖ and ‖b‖
//     as it goes, which is three multiply-accumulates per element to recover a number we
//     already know is 1.
//   - top-K needs no sort. Bounded insertion into a K-element array beats an O(N log N)
//     sort over N throwaway {i, score} objects, and allocates nothing per document.
//
// Persistence changed shape too: serializing 2.3M numbers as JSON text is slow to write
// and slower to parse at boot. The matrix is stored as base64 of the underlying buffer.
// The old array-of-arrays format is still read, so existing indexes load and are
// upgraded on the next save.

const FORMAT = 'f32-matrix-v1';

class VectorStore {
  constructor(filePath, opts = {}) {
    this.filePath = filePath;
    this.documents = [];
    this.dim = opts.dim || embedder.dim || 384;
    this.maxDocs = opts.maxDocs || settings.get('memory.vectorMaxDocs');

    this._matrix = new Float32Array(0);   // count * dim, row-major
    this._count = 0;
    this._dirty = false;
    this._load();
  }

  get size() { return this.documents.length; }

  /**
   * Back-compat view. Nothing in the app needs this any more, but returning the matrix
   * itself would hand out a live buffer whose rows move under trimming.
   */
  get embeddings() {
    const out = [];
    for (let i = 0; i < this._count; i++) out.push(Array.from(this._row(i)));
    return out;
  }

  _row(i) {
    return this._matrix.subarray(i * this.dim, (i + 1) * this.dim);
  }

  _ensureCapacity(rows) {
    const needed = rows * this.dim;
    if (this._matrix.length >= needed) return;
    // Double rather than grow by one: reallocating 9MB per inserted document during a
    // folder index would dominate the indexing cost.
    const next = new Float32Array(Math.max(needed, Math.max(this._matrix.length * 2, 64 * this.dim)));
    next.set(this._matrix);
    this._matrix = next;
  }

  /** Copy a vector into row `i`, normalizing defensively so search can assume unit length. */
  _writeRow(i, vec) {
    this._ensureCapacity(i + 1);
    const off = i * this.dim;
    const n = Math.min(this.dim, vec.length);
    let sum = 0;
    for (let k = 0; k < n; k++) sum += vec[k] * vec[k];
    const inv = sum > 0 ? 1 / Math.sqrt(sum) : 0;
    for (let k = 0; k < n; k++) this._matrix[off + k] = vec[k] * inv;
    for (let k = n; k < this.dim; k++) this._matrix[off + k] = 0;
  }

  _load() {
    try {
      // readJson keeps a `.bad` copy of a file that does not parse and remembers the path, so
      // _flush will not overwrite it with the empty index this constructor falls back to.
      const d = readJson(this.filePath, null);
      if (!d) return;
      this.documents = d.documents || [];

      if (d.format === FORMAT && typeof d.embeddings === 'string') {
        this.dim = d.dim || this.dim;
        const buf = Buffer.from(d.embeddings, 'base64');
        // Copy into a fresh Float32Array: Buffer's byteOffset is not guaranteed to be
        // 4-byte aligned, and a misaligned view would throw.
        const floats = new Float32Array(buf.byteLength / 4);
        Buffer.from(floats.buffer).set(buf);
        this._matrix = floats;
        this._count = d.count || Math.floor(floats.length / this.dim);
      } else if (Array.isArray(d.embeddings)) {
        // Legacy array-of-arrays. Convert once; the next save writes the new format.
        const rows = d.embeddings;
        this.dim = rows[0]?.length || this.dim;
        this._matrix = new Float32Array(0);
        this._count = 0;
        this._ensureCapacity(rows.length);
        for (let i = 0; i < rows.length; i++) this._writeRow(i, rows[i]);
        this._count = rows.length;
        if (rows.length) {
          logger.info('VectorStore: upgraded legacy index to packed float32', {
            file: path.basename(this.filePath), vectors: rows.length, dim: this.dim,
          });
          this._dirty = true;
        }
      }

      // A truncated or hand-edited file can disagree with itself; trust the smaller count
      // so search never reads past what was actually written.
      this._count = Math.min(this._count, Math.floor(this._matrix.length / this.dim));
      if (this.documents.length !== this._count) {
        this._count = Math.min(this._count, this.documents.length);
        this.documents.length = this._count;
      }
    } catch (e) {
      logger.warn('VectorStore: load failed', { file: this.filePath, error: e.message });
      this.documents = [];
      this._matrix = new Float32Array(0);
      this._count = 0;
    }
  }

  // Coalesced async persistence: never block the event loop on a full-corpus rewrite.
  // Overlapping saves collapse into one in-flight write plus at most one queued re-flush
  // that captures the latest snapshot.
  save() {
    this._dirty = true;
    if (this._saving) return;
    this._flush();
  }

  _flush() {
    if (isCorrupt(this.filePath)) {
      logger.error('VectorStore: not saving, the index file is damaged (a .bad copy was kept)', { file: this.filePath });
      this._dirty = false;
      return;
    }
    this._saving = true;
    this._dirty = false;
    let payload;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const used = this._matrix.subarray(0, this._count * this.dim);
      payload = JSON.stringify({
        format: FORMAT,
        dim: this.dim,
        count: this._count,
        documents: this.documents,
        embeddings: Buffer.from(used.buffer, used.byteOffset, used.byteLength).toString('base64'),
        mode: embedder.mode,
      });
    } catch (e) {
      this._saving = false;
      logger.error('VectorStore: save failed', { file: this.filePath, error: e.message });
      return;
    }
    // Temp file in the same folder, then rename: a crash mid-write leaves the old index, never
    // half of a new one.
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const fail = (err) => {
      this._saving = false;
      fs.unlink(tmp, () => {});
      logger.error('VectorStore: save failed', { file: this.filePath, error: err.message });
    };
    fs.writeFile(tmp, payload, { mode: 0o600 }, (err) => {
      if (err) { fail(err); return; }
      fs.rename(tmp, this.filePath, (err2) => {
        if (err2) { fail(err2); return; }
        this._saving = false;
        if (this._dirty) this._flush();
      });
    });
  }

  _trim() {
    if (this._count <= this.maxDocs) return;
    const drop = this._count - this.maxDocs;
    // copyWithin is a memmove — shifting rows down beats rebuilding the array.
    this._matrix.copyWithin(0, drop * this.dim, this._count * this.dim);
    this._count = this.maxDocs;
    this.documents = this.documents.slice(-this.maxDocs);
  }

  async add(text, metadata = {}, { save = true } = {}) {
    const vec = await embedder.embed(text);
    this._writeRow(this._count, vec);
    this._count++;
    this.documents.push({ id: this.documents.length, text, metadata, timestamp: Date.now() });
    this._trim();
    if (save) this.save(); else this._dirty = true;
    return this.documents.length - 1;
  }

  // Bulk add with a single flush — used by folder indexing to avoid a write per chunk.
  async addMany(items, { save = true } = {}) {
    this._ensureCapacity(this._count + items.length);
    for (const it of items) {
      const vec = await embedder.embed(it.text);
      this._writeRow(this._count, vec);
      this._count++;
      this.documents.push({ id: this.documents.length, text: it.text, metadata: it.metadata || {}, timestamp: Date.now() });
    }
    this._trim();
    if (save) this.save(); else this._dirty = true;
    return items.length;
  }

  /** Drop every document `match` says yes to, keeping the order of the rest. Returns how many went. */
  removeWhere(match) {
    let kept = 0;
    for (let i = 0; i < this._count; i++) {
      const doc = this.documents[i];
      if (match(doc)) continue;
      if (kept !== i) {
        this._matrix.copyWithin(kept * this.dim, i * this.dim, (i + 1) * this.dim);
        this.documents[kept] = doc;
      }
      kept++;
    }
    const removed = this._count - kept;
    if (removed) {
      this._count = kept;
      this.documents.length = kept;
      this._dirty = true;
    }
    return removed;
  }

  async search(query, topK = 5) {
    if (this._count === 0) return [];
    const qv = await embedder.embed(query);
    // Hash "mock" vectors are noise: every query would return K unrelated chunks that the
    // prompt then presents as retrieved context. No embeddings model means no semantic hits.
    if (embedder.mode === 'mock') return [];

    // Normalize the query once, then every row comparison is a bare dot product.
    const q = new Float32Array(this.dim);
    let qs = 0;
    for (let k = 0; k < Math.min(this.dim, qv.length); k++) { q[k] = qv[k]; qs += qv[k] * qv[k]; }
    if (qs > 0) { const inv = 1 / Math.sqrt(qs); for (let k = 0; k < this.dim; k++) q[k] *= inv; }

    const threshold = 0.15;
    const K = Math.max(1, Math.min(topK, this._count));

    // Bounded top-K by insertion. Allocates two small arrays for the whole scan instead
    // of one object per document, and never sorts the full corpus.
    const bestIdx = new Int32Array(K).fill(-1);
    const bestScore = new Float32Array(K).fill(-Infinity);
    let worst = -Infinity;
    let filled = 0;

    const m = this._matrix;
    const dim = this.dim;

    for (let i = 0; i < this._count; i++) {
      const off = i * dim;
      // Four-way unrolled dot product. The rows are contiguous, so this streams straight
      // through the cache instead of chasing pointers between per-document arrays.
      let dot = 0;
      let k = 0;
      const limit = dim - (dim % 4);
      for (; k < limit; k += 4) {
        dot += m[off + k] * q[k]
             + m[off + k + 1] * q[k + 1]
             + m[off + k + 2] * q[k + 2]
             + m[off + k + 3] * q[k + 3];
      }
      for (; k < dim; k++) dot += m[off + k] * q[k];

      if (dot <= threshold) continue;
      if (filled === K && dot <= worst) continue;

      // Insertion into a K-element array kept in descending order. K is small (3-8), so
      // this is cheaper than any heap.
      let pos = filled < K ? filled : K - 1;
      while (pos > 0 && bestScore[pos - 1] < dot) {
        bestScore[pos] = bestScore[pos - 1];
        bestIdx[pos] = bestIdx[pos - 1];
        pos--;
      }
      bestScore[pos] = dot;
      bestIdx[pos] = i;
      if (filled < K) filled++;
      worst = bestScore[filled - 1];
    }

    const out = [];
    for (let r = 0; r < filled; r++) {
      const i = bestIdx[r];
      if (i < 0 || !this.documents[i]) continue;
      out.push({ ...this.documents[i], score: Math.round(bestScore[r] * 1000) / 1000 });
    }
    return out;
  }

  clear() {
    this.documents = [];
    this._matrix = new Float32Array(0);
    this._count = 0;
    this.save();
  }

  /** Memory actually held by the index — reported so growth is visible. */
  stats() {
    return {
      documents: this.documents.length,
      vectors: this._count,
      dim: this.dim,
      matrixMb: Number((this._matrix.byteLength / 1048576).toFixed(2)),
      capacityRows: Math.floor(this._matrix.length / this.dim),
    };
  }
}

module.exports = VectorStore;

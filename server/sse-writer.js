'use strict';

// ─── SSE frame writer ────────────────────────────────────────────────────────
// Every streamed token was going out as its own `res.write()` plus an explicit
// `res.flush()`. Groq streams well past 500 tokens/second, so that is 500+ syscalls per
// second per active stream, each carrying a payload of a few bytes. The work is all
// overhead: JSON.stringify on a tiny object, a write into the socket, a flush to defeat
// the very buffering that would have amortized it.
//
// Batching within one display frame (~16ms) collapses those into ~60 writes/second with
// no visible difference — the browser cannot paint faster than that anyway.
//
// Two rules keep it from costing anything the user can perceive:
//   - the FIRST content chunk goes out immediately, so time-to-first-token is untouched.
//     That is the number people actually feel, and it is reported in the UI.
//   - control frames (meta, errors, done, reasoning boundaries) are never batched. They
//     change what the client displays, not just what it appends.

const settings = require('./settings');
const MAX_PENDING_BYTES = 64 * 1024;

// Events the client acts on rather than appends. Holding these for a frame would delay a
// spinner, a provider badge, or an error the user is waiting on.
const IMMEDIATE_TYPES = new Set([
  'meta', 'done', 'error', 'info',
  'reasoning_start', 'reasoning_end',
]);

class SSEWriter {
  constructor(res, opts = {}) {
    this.res = res;
    // Read per-stream rather than cached at module load, so changing it in Settings
    // affects the next request instead of the next restart.
    this.frameMs = opts.frameMs != null ? opts.frameMs : settings.get('network.sseFrameMs');
    this._pending = [];
    this._pendingBytes = 0;
    this._timer = null;
    this._sawContent = false;
    this._ended = false;
    this.stats = { events: 0, writes: 0, batched: 0 };
  }

  /**
   * Queue an event. Control frames and the first content chunk go out at once; the rest
   * ride the next frame boundary.
   */
  send(obj) {
    if (this._ended) return;
    const type = obj && obj.type;
    const immediate = !type || IMMEDIATE_TYPES.has(type) || obj.error !== undefined
      || (type === 'chunk' && !this._sawContent);

    if (type === 'chunk' || type === 'reasoning_token') this._sawContent = true;

    const frame = `data: ${JSON.stringify(obj)}\n\n`;
    this.stats.events++;
    this._pending.push(frame);
    this._pendingBytes += frame.length;

    if (immediate || this._pendingBytes >= MAX_PENDING_BYTES) {
      this.flush();
      return;
    }
    if (!this._timer) {
      this._timer = setTimeout(() => this.flush(), this.frameMs);
      // Never hold the process open for a pending frame.
      if (this._timer.unref) this._timer.unref();
    }
  }

  /** Write everything queued right now. */
  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (!this._pending.length || this._ended) return;
    const payload = this._pending.length === 1 ? this._pending[0] : this._pending.join('');
    if (this._pending.length > 1) this.stats.batched += this._pending.length;
    this._pending.length = 0;
    this._pendingBytes = 0;
    this.stats.writes++;
    try {
      this.res.write(payload);
      if (this.res.flush) this.res.flush();
    } catch (e) {
      // The client hung up mid-stream; nothing useful to do but stop.
      this._ended = true;
    }
  }

  /** Flush, then close. Never let a queued frame die with the response. */
  end() {
    if (this._ended) return;
    this.flush();
    this._ended = true;
    try { this.res.end(); } catch (e) {}
  }

  get ended() { return this._ended; }
}

module.exports = SSEWriter;

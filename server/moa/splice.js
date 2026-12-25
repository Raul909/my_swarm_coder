'use strict';

// ─── Putting the agents' own text into the final answer ──────────────────────
// The aggregator used to retype everything the agents wrote. That is slow, it loses the end of
// long code (it saw 4,000 characters of each part, and a free tier writes about as many), and
// it changes code nobody asked it to change. Instead it writes a marker on a line of its
// own, [[part-1]], where a part belongs, and the part goes in word for word as the answer
// streams by.

const MARKER = /\[\[\s*(part-\d+)\s*\]\]/i;
// A line that is nothing but a marker, perhaps dressed up as a bullet, a quote or in bold.
const ONLY_MARKER = /^[\s>*_#-]*\[\[\s*(part-\d+)\s*\]\][\s*_:.]*$/i;
const FENCE = /^\s*```/;
// The start of a line that may still turn out to be one of these two.
const UNDECIDED = /^[\s>*_#-]*(\[(\[[^\]\n]{0,20}(\]{1,2}[\s*_:.]*)?)?)?$|^\s*(`{1,2}|```[^`\n]*)$/;
// The end of an unfinished line that may still become a marker, with the blanks before it.
const MAYBE_MARKER = /\s*(\[(\[[^\]\n]{0,20}\]?)?)?$/;

class PartSplicer {
  /**
   * @param {Map<string, string>} parts marker name ("part-1") → full text
   * @param {(text: string) => void} emit receives the finished text, piece by piece
   */
  constructor(parts, emit) {
    this.parts = parts;
    this.emit = emit;
    this.used = new Set();
    this.text = '';
    this._line = '';            // what has arrived of the current line and is not out yet
    this._started = false;      // the start of the current line is out
    this._skipBlanks = false;   // a part was just placed inside this line
    this._fence = null;         // an opening fence held back until its first line is known
    this._inCode = false;
    this._dropped = null;       // the opening fence that a marker replaced: its closing one goes too
  }

  push(chunk) {
    this._line += String(chunk);
    for (let i = this._line.indexOf('\n'); i >= 0; i = this._line.indexOf('\n')) {
      const line = this._line.slice(0, i + 1);
      this._line = this._line.slice(i + 1);
      this._whole(line);
    }
    if (!this._line || this._dropped !== null || (!this._started && UNDECIDED.test(this._line))) return;
    this._release();
    this._started = true;
    this._line = this._within(this._line, false);
  }

  /** The stream is over: let out whatever was waiting. Returns the whole text. */
  end() {
    if (this._line) { const line = this._line; this._line = ''; this._whole(line); }
    this._release();
    return this.text;
  }

  _out(t) { if (t) { this.text += t; this.emit(t); } }

  _release() {
    if (this._fence === null) return;
    const f = this._fence;
    this._fence = null;
    this._inCode = true;
    this._out(f);
  }

  _part(name) {
    const text = this.parts.get(name).trim();
    this.used.add(name);
    if (!this._inCode) return text;
    // Inside a code block that is already open only the code fits, not the prose around it.
    const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1].trimEnd());
    return blocks.length ? blocks.join('\n\n') : text;
  }

  _whole(line) {
    if (this._started) {
      this._started = false;
      this._within(line, true);
      this._skipBlanks = false;
      return;
    }
    const alone = ONLY_MARKER.exec(line);
    if (alone) {
      const name = alone[1].toLowerCase();
      if (!this.parts.has(name)) return;      // a part that does not exist
      if (this._fence !== null) { this._dropped = this._fence; this._fence = null; }
      this._out(`${this._part(name)}\n`);
      return;
    }
    if (this._dropped !== null) {
      if (!line.trim()) return;
      const fence = this._dropped;
      this._dropped = null;
      if (FENCE.test(line)) return;
      this._fence = fence;                    // more code follows, so it needs its fence after all
    }
    this._release();
    if (FENCE.test(line)) {
      if (this._inCode) { this._inCode = false; this._out(line); } else this._fence = line;
      return;
    }
    this._within(line, true);
    this._skipBlanks = false;
  }

  /** Text within a line: a marker there gets its part, on lines of its own. Returns what has to wait. */
  _within(text, complete) {
    let rest = text;
    for (let m = MARKER.exec(rest); m; m = MARKER.exec(rest)) {
      const before = this._blanks(rest.slice(0, m.index));
      rest = rest.slice(m.index + m[0].length);
      const name = m[1].toLowerCase();
      if (!this.parts.has(name)) { this._out(before); continue; }
      this._out(before.trimEnd());
      this._out(`${this.text.endsWith('\n\n') || !this.text ? '' : '\n\n'}${this._part(name)}\n\n`);
      this._skipBlanks = true;
    }
    const wait = complete ? '' : MAYBE_MARKER.exec(rest)[0];
    this._out(this._blanks(rest.slice(0, rest.length - wait.length)));
    return wait;
  }

  _blanks(t) {
    if (!this._skipBlanks) return t;
    const out = t.trimStart();
    if (out) this._skipBlanks = false;
    return out;
  }
}

module.exports = { PartSplicer };

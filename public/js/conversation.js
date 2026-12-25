// ─── The conversation on screen ──────────────────────────────────────────────
// Opens a conversation, sends to it and reads the turn that runs in it. A turn belongs to the
// server, not to the page: leaving it does not stop it, opening its conversation again joins it,
// and after a lost connection (a phone that slept, a restarted server) the page comes back to it.
// The computer's page (js/chat.js) and the phone's (mobile/mobile.js) both work through this.

import { api, stream } from './api.js';
import { stickToBottom } from './ui.js';
import { turnView } from './turns.js';

const url = (id, what = '') => `/api/agents/sessions/${id}${what}`;
const SILENCE_MS = 45000;   // the server says something at least every 15 s

/** Wait, but no longer than until someone looks at the page again. */
const pause = (ms) => new Promise((resolve) => {
  const go = () => { clearTimeout(timer); document.removeEventListener('visibilitychange', go); resolve(undefined); };
  const timer = setTimeout(go, ms);
  document.addEventListener('visibilitychange', go);
});

/** What a new conversation is called: the start of its first message. */
export function titleOf(text) {
  const line = text.replace(/\s+/g, ' ');
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/**
 * The API key in a message as { key, provider, name }, or null. Pages ask before they send: with a
 * key in it the message goes nowhere and nothing of it is stored. If this check fails the send does
 * too, and the server looks again.
 */
export async function pastedKey(text) {
  if (!/[\w-]{20}/.test(text)) return null;
  const d = await api('/api/keys/detect', { method: 'POST', body: { text } }).catch(() => ({}));
  return d.found ? d : null;
}

export class Conversation {
  /**
   * `page` is what the page around it provides:
   *   turns           options for turnView: who, account, on
   *   empty()         what stands in a conversation before its first message
   *   shown(events)   another conversation is on screen, with this transcript
   *   changed()       it started or stopped working, or its details changed
   *   event(ev)       something the running turn said, after it was drawn
   *   over(result)    a turn ended on screen: { agent, end, stopped, error }
   */
  constructor(host, page) {
    this.host = host;
    this.page = page;
    this.pin = stickToBottom(host);
    this.session = null;    // null until the first message
    this.blank = null;      // what stands here until then
    this.sending = false;   // from Enter until the turn starts
    this.live = null;       // the turn being read
    this.lost = false;      // its connection dropped, and it is being joined again
    this.opened = 0;
  }

  get busy() { return this.sending || !!this.live; }

  /** Show a conversation, or with null an empty page that becomes one with its first message. */
  async open(id = null) {
    const me = ++this.opened;
    const d = id ? await api(url(id)) : { session: null };
    if (me === this.opened) this.show(d);
  }

  show({ session, transcript = [] }) {
    if (this.live) this.live.abort();
    this.live = null;
    this.lost = false;
    this.session = session;
    const now = session && session.running ? session.running.turn : null;
    const said = transcript.filter((ev) => now === null || ev.turn !== now);   // the running turn comes again, live
    this.host.replaceChildren();
    this.blank = null;
    this.view = turnView(this.host, { ...this.page.turns, cwd: session && session.cwd, follow: () => this.pin.follow() });
    for (const ev of said) this.view.add(ev, { replay: true });
    if (!said.length && now === null) { this.blank = this.page.empty(); this.host.append(this.blank); }
    this.pin.force();
    this.page.shown(said);
    if (now !== null) this.read(null);
  }

  /**
   * Send a message. `choice` is who answers and how: agent, model, permission, skills, fast.
   * `create` makes the conversation when there is none yet. Resolves when the turn is over, or
   * when the page went to another conversation. Rejects when the message was not taken.
   */
  async send(prompt, choice, create) {
    this.sending = true;
    this.page.changed();
    let turn;
    try {
      if (!this.session) this.show({ session: await create() });
      turn = this.read({ prompt, ...choice });
    } finally {
      this.sending = false;
      this.page.changed();
    }
    return turn;
  }

  /** What an empty conversation shows depends on the folder, the keys and who answers: draw it again. */
  repaint() {
    if (!this.blank) return;
    const blank = this.page.empty();
    this.blank.replaceWith(blank);
    this.blank = blank;
  }

  stop() { return this.live ? api(url(this.session.id, '/stop'), { method: 'POST', body: {} }) : null; }

  async patch(changes) {
    this.session = (await api(url(this.session.id), { method: 'PATCH', body: changes })).session;
    this.page.changed();
  }

  /** Read a turn onto the page: the one `body` starts, or the one that is running. */
  async read(body) {
    const { id, running } = this.session;
    const me = this.live = new AbortController();
    const agent = body ? body.agent : running.agent;
    let begun = false;
    let end = null;         // its numbers
    let last = null;        // the frame after which nothing comes
    let failure = null;
    let silence;
    const heard = () => { clearTimeout(silence); silence = setTimeout(() => me.abort(), SILENCE_MS); };
    this.page.changed();
    heard();
    try {
      await stream(url(id, body ? '/messages' : '/events'), body, (ev) => {
        if (this.live !== me) return;
        heard();
        if (ev.type === 'turn_done' || ev.type === 'idle' || (ev.type === 'agent_error' && ev.status)) last = ev;
        if (ev.type === 'turn_end') end = ev;
        if (!begun) {
          if (ev.type !== 'user_prompt' && ev.type !== 'handoff') return;
          begun = true;
          this.session.turns = ev.turn;
          if (this.blank) { this.blank.remove(); this.blank = null; }
          this.pin.force();
        }
        this.view.add(ev);
        this.page.event(ev);
        this.pin.follow();
      }, { signal: me.signal });
    } catch (e) { failure = e; }
    clearTimeout(silence);
    if (this.live !== me) return;

    if (!last && !(failure && failure.status)) {
      this.comeBack(id, me);
      if (body && !begun) throw new Error('Swarm could not be reached, so the message was not sent.');
      return;
    }
    this.live = null;
    if (last && last.type === 'idle') { await this.open(id); return; }   // it ended before we joined
    if (last && last.session) this.session = last.session;
    this.view.settle();
    this.page.changed();
    if (!begun) {
      if (body) throw Object.assign(new Error((last || failure).message), { status: (last || failure).status });
      return;
    }
    this.page.over({ agent, end, stopped: !!last.stopped, error: last.error || (last.type === 'agent_error' ? last.message : null) });
  }

  /** The connection dropped. The turn may still be running: ask until the server answers, then draw what it knows. */
  async comeBack(id, me) {
    this.lost = true;
    this.page.changed();
    for (let wait = 400; this.live === me; wait = Math.min(wait * 2, 8000)) {
      await pause(wait);
      const d = await api(url(id)).catch((e) => (e.status && e.status < 500 ? { session: null } : null));
      if (this.live !== me || !d) continue;
      this.show(d);
      const end = (d.transcript || []).findLast((ev) => ev.type === 'turn_end');
      if (!this.live && end) this.page.over({ agent: end.agent, end, stopped: false, error: null });
    }
  }
}

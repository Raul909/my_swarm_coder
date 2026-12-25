// ─── Drawing a conversation ──────────────────────────────────────────────────
// Turns the events of a conversation (docs/api.md) into messages, tool cards and the card of a
// Multi-agent run. There is one way to draw them: what happens now and the transcript after a
// reload look the same, on the computer and on a phone (js/conversation.js).

import { h, icon, renderMarkdown, decorateCode, fmtNum, fmtInt, fmtMs, fmtUsd, plural } from './ui.js';
import { runCard } from './run.js';

const TOOL_ICONS = { read: 'file', write: 'file-plus', edit: 'pencil', multiedit: 'pencil', bash: 'terminal', glob: 'search', grep: 'search', list: 'files', webfetch: 'globe', websearch: 'globe', task: 'bot', agent: 'bot', todowrite: 'list', notebookedit: 'pencil' };
const TOOL_STATES = { run: ['refresh', 'spin'], ok: ['check', ''], err: ['x', ''], stopped: ['stop', ''] };

/** A path inside the conversation's folder, without the folder. */
const inside = (cwd, p) => (cwd && p && [`${cwd}/`, `${cwd}\\`].some((d) => String(p).startsWith(d)) ? String(p).slice(cwd.length + 1) : p);

function toolSummary(cwd, name, input = {}, title = '') {
  const file = input.file_path || input.filePath || input.path || input.notebook_path;
  switch (name) {
    case 'read': case 'edit': case 'multiedit': case 'notebookedit': return inside(cwd, file || title || '');
    case 'write': return `${inside(cwd, file || '')} · ${plural(String(input.content || '').split('\n').length, 'line')}`;
    case 'bash': return input.description ? `${input.command} (${input.description})` : (input.command || title);
    case 'glob': return `${input.pattern || ''}${input.path ? ` in ${inside(cwd, input.path)}` : ''}`;
    case 'grep': return `${input.pattern || ''}${input.glob ? ` (${input.glob})` : ''}${input.path ? ` in ${inside(cwd, input.path)}` : ''}`;
    case 'webfetch': return input.url || title;
    case 'websearch': return input.query || title;
    case 'task': case 'agent': return input.description || input.subagent_type || title;
    case 'todowrite': return plural((input.todos || []).length, 'item');
    default: return title || JSON.stringify(input).slice(0, 140);
  }
}

function toolBody(name, input = {}) {
  if (name === 'edit' || name === 'multiedit') {
    const pre = h('pre', { class: 'diff' });
    for (const e of name === 'multiedit' ? input.edits || [] : [input]) {
      for (const l of String(e.old_string ?? e.oldString ?? '').split('\n')) pre.append(h('span', { class: 'del' }, `- ${l}\n`));
      for (const l of String(e.new_string ?? e.newString ?? '').split('\n')) pre.append(h('span', { class: 'add' }, `+ ${l}\n`));
    }
    return pre;
  }
  if (name === 'write') return h('pre', {}, String(input.content || '').slice(0, 4000));
  if (name === 'bash') return h('pre', {}, `$ ${input.command || ''}`);
  if (name === 'todowrite') return h('pre', {}, (input.todos || []).map((t) => `${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '›' : '○'} ${t.content}`).join('\n'));
  return h('pre', {}, JSON.stringify(input, null, 2).slice(0, 4000));
}

const badge = (kind, ic, text, title) => h('span', { class: `badge ${kind}`, title }, icon(ic, 'sm'), text);

/** What an answer took: tokens, time, cost. Null when there is nothing to say. */
function numbers(end) {
  const u = end.usage || {};
  const parts = [
    end.cached ? badge('accent', 'zap', 'from cache', 'The same question was answered before, so nothing was spent') : null,
    end.partial ? badge('warn', 'alert', 'partial: the provider stopped mid-answer') : null,
    u.inputTokens || u.outputTokens ? h('span', { title: u.exact ? 'Tokens, as reported by whoever answered' : 'Tokens, estimated (≈ characters ÷ 4): no count was reported' },
      `${u.exact ? '' : '≈'}${fmtNum(u.inputTokens || 0)} in · ${fmtNum(u.outputTokens || 0)} out`) : null,
    u.cachedTokens ? h('span', { title: 'Of the tokens in, read from the provider\'s cache' }, `${fmtNum(u.cachedTokens)} cached`) : null,
    u.reasoningTokens ? h('span', { title: 'Reasoning tokens (included in out)' }, `${fmtNum(u.reasoningTokens)} thinking`) : null,
    end.ttftMs ? h('span', { title: 'Time to first token' }, `${fmtMs(end.ttftMs)} first token`) : null,
    end.tps ? h('span', { title: 'Generation speed' }, `${fmtInt(end.tps)} tok/s`) : null,
    end.ms ? h('span', { title: 'From your message to the end of the answer' }, fmtMs(end.ms)) : null,
    u.costUsd ? h('span', { title: 'Cost, as reported by whoever answered' }, fmtUsd(u.costUsd)) : null,
    end.savedTokens ? h('span', { title: 'Tokens removed by lossless prompt compression' }, `${fmtNum(end.savedTokens)} saved`) : null,
    end.failovers ? badge('warn', 'repeat', plural(end.failovers, 'failover'), 'Providers or models that failed before this one answered') : null,
  ].filter(Boolean);
  return parts.length ? h('div', { class: 'msg-meta' }, parts.flatMap((p, i) => (i ? [h('span', { class: 'sep' }, '·'), p] : [p]))) : null;
}

/**
 * Draws events into `host`, one after the other: `add(ev)` for what happens now, with
 * `{ replay: true }` for the transcript, `settle()` when no more will come.
 *   who(id)        { name, icon } of an agent
 *   account(dir)   the name of a Claude account
 *   follow()       called when the page grew
 *   on             what buttons do: retry(prompt), addKey(), openKeys(), preview(html),
 *                  continueOn(account folder), addAccount(). One left out has no button.
 */
export function turnView(host, { cwd = '', who, account = (dir) => dir, follow = () => {}, on = {} }) {
  let turn = { tools: new Map() };   // { prompt, at, route, run, tools, speaker, last, failed }
  let answer = null;                 // the message being written: { el, body, text, thought }
  let live = false;
  let frame = 0;
  const dots = h('div', { class: 'column', role: 'status', 'aria-label': 'Working' }, h('span', { class: 'typing' }, h('i'), h('i'), h('i')));

  const button = (label, ic, act, ...args) => (act ? h('button', { class: 'btn sm', onclick: () => act(...args) }, ic ? icon(ic, 'sm') : null, label) : null);
  function note(kind, ic, text, ...actions) {
    const el = h('div', { class: `notice ${kind} column` }, icon(ic), h('div', { class: 'grow' }, text), actions);
    host.append(el);
    return el;
  }

  /** Who is speaking, once per turn. */
  function heading(ev) {
    if (turn.speaker === ev.agent) return null;
    turn.speaker = ev.agent;
    const by = who(ev.agent);
    return h('div', { class: 'msg-head' }, icon(by.icon, 'sm'), h('span', { class: 'who' }, ev.agentName || by.name), h('span', { class: 'route' }, turn.route || ''));
  }

  /** A card between the messages: a tool in use, or a Multi-agent run. */
  function insert(ev, el) {
    close();
    const head = heading(ev);
    if (head) host.append(h('div', { class: 'column' }, head));
    host.append(el);
  }

  function open(ev) {
    if (!answer) {
      const head = heading(ev);
      const body = h('div', { class: 'body' });
      answer = { el: h('div', { class: 'msg assistant column' }, head, body), body, text: '', thought: null };
      host.append(answer.el);
    }
    return answer;
  }

  /** The message being written is complete. */
  function close() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!answer) return;
    const { el, body, text, thought } = answer;
    answer = null;
    if (!text && !thought) { el.remove(); turn.speaker = null; return; }
    body.replaceChildren(renderMarkdown(text));
    decorateCode(body);
    const html = /```html\s*\n([\s\S]*?)```/.exec(text);
    if (on.preview && html && html[1].includes('<') && html[1].length > 60) {
      body.append(h('div', { class: 'msg-meta' }, button('Open live preview', 'eye', on.preview, html[1].trim())));
    }
    turn.last = el;
  }

  function write(ev) {
    const a = open(ev);
    if (a.thought && !a.text) { a.thought.open = false; a.thought.querySelector('summary span').textContent = 'What it thought first'; }
    a.text += ev.text;
    turn.failed = null;
    if (turn.run) turn.run.tuck();
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (answer) answer.body.replaceChildren(renderMarkdown(answer.text)); follow(); });
  }

  function mark(tool, state) {
    tool.running = state === 'run';
    tool.state.className = `state ${state}`;
    tool.state.replaceChildren(icon(...TOOL_STATES[state]));
  }

  const draw = {
    context(ev) {
      host.append(h('details', { class: 'thinking column' }, h('summary', {}, icon('history', 'sm'), 'Continues an earlier conversation'), h('div', { class: 'content' }, ev.text || '')));
    },
    handoff(ev) {
      close();
      note('handoff', 'repeat', `${who(ev.from).name} → ${who(ev.to).name}.${ev.carried ? ' The conversation so far was passed along.' : ''}`);
    },
    user_prompt(ev, replay) {
      close();
      turn = { tools: new Map(), prompt: ev.text, at: ev.at };
      live = !replay;
      host.append(h('div', { class: 'msg user column' }, h('div', { class: 'bubble' }, ev.text)));
    },
    route(ev) {
      turn.route = ev.cached ? 'cache' : `${ev.provider} · ${ev.model}`;
      // Said again after a failover: the heading follows.
      open(ev).el.querySelector('.route')?.replaceChildren(turn.route);
    },
    thinking(ev) {
      if (ev.agent !== 'auto') return;   // an agent's steps say what it is doing
      const a = open(ev);
      if (!a.thought) {
        a.thought = h('details', { class: 'thinking', open: true }, h('summary', {}, icon('brain', 'sm'), h('span', {}, 'Thinking…')), h('div', { class: 'content' }));
        a.body.before(a.thought);
      }
      a.thought.querySelector('.content').append(ev.text);
    },
    text: write,
    assistant_text(ev) {
      if (ev.provider) turn.route = `${ev.provider} · ${ev.model}`;
      write(ev);
      close();
      if (ev.partial) turn.last.append(numbers(ev));
    },
    restart() { if (answer) { answer.text = ''; answer.body.replaceChildren(); } },
    info(ev) { note('warn', 'repeat', ev.message); },
    run(ev) {
      const card = runCard({ replay: true });
      card.finish(ev.run);
      insert(ev, card.el);
    },
    tool_use(ev, replay) {
      const name = String(ev.name || '').toLowerCase();
      const state = h('span', {});
      const el = h('details', { class: 'tool column' },
        h('summary', {}, icon(TOOL_ICONS[name] || 'wrench', 'sm'), h('span', { class: 'name' }, ev.name), h('span', { class: 'arg' }, toolSummary(cwd, name, ev.input, ev.title)), state),
        toolBody(name, ev.input));
      insert(ev, el);
      const tool = { el, state, running: false };
      turn.tools.set(ev.id, tool);
      mark(tool, replay ? 'ok' : 'run');
    },
    tool_result(ev) {
      const tool = turn.tools.get(ev.id);
      if (!tool) return;
      mark(tool, ev.isError ? 'err' : 'ok');
      if (ev.text) tool.el.append(h('pre', {}, ev.text.length > 6000 ? `${ev.text.slice(0, 6000)}\n… (${fmtInt(ev.text.length - 6000)} more characters)` : ev.text));
      if (ev.isError) tool.el.open = true;
    },
    account_switch(ev) { note('info', 'repeat', `Claude Code moved to ${account(ev.to)}${ev.carried ? ', with the conversation' : ''}.`); },
    limit(ev) {
      const others = ev.alternatives || [];
      note('warn', 'alert', `${account(ev.account)} reached its usage limit.${others.length ? '' : ' Add another Claude account to keep going, or pick another agent.'}`,
        others.length ? others.slice(0, 2).map((a) => button(`Continue on ${a.label}`, null, on.continueOn, a.dir)) : button('Add account', null, on.addAccount));
    },
    error(ev) {
      close();
      const fix = { NO_PROVIDER: ['Add API key', on.addKey], KEYS_STOPPED: ['Open API keys', on.openKeys], COOLING: ['Open API keys', on.openKeys] }[ev.code];
      turn.failed = note('crit', 'alert', ev.message || 'The agent reported an error.', fix ? button(fix[0], 'key', fix[1]) : null);
    },
    stopped() { close(); note('', 'stop', 'Stopped.'); },
    turn_end(ev) {
      close();
      const line = numbers(ev);
      if (!line) return;
      if (turn.last && turn.last === (dots.parentNode ? dots.previousElementSibling : host.lastElementChild)) turn.last.append(line);
      else { line.classList.add('column', 'turn-end'); host.append(line); }
    },
  };
  draw.agent_error = draw.error;

  /** Something is going on and nothing on the page shows it: the dots do. */
  function paintDots() {
    const shown = (answer && answer.text) || (turn.run && !turn.run.over) || [...turn.tools.values()].some((t) => t.running);
    if (!live || shown) dots.remove();
    else if (host.lastElementChild !== dots) host.append(dots);
  }

  return {
    add(ev, { replay = false } = {}) {
      if (ev.type.startsWith('moa_')) {
        if (!turn.run) { turn.run = runCard({ startedAt: turn.at }); insert(ev, turn.run.el); }
        turn.run.handle(ev);
      } else if (draw[ev.type]) draw[ev.type](ev, replay);
      if (replay) close();
      paintDots();
    },
    settle() {
      close();
      for (const tool of turn.tools.values()) if (tool.running) mark(tool, 'stopped');
      if (turn.run && !turn.run.over) turn.run.finish();
      if (live && turn.failed) turn.failed.append(button('Try again', 'refresh', on.retry, turn.prompt) || '');
      live = false;
      paintDots();
    },
  };
}

// ─── A Multi-agent run ───────────────────────────────────────────────────────
// One card for the whole run: the parts the work was split into, who does each and how far
// it is, what the review said, and each part's own work to open. It is drawn from the live
// frames (moa_*, docs/api.md) while the run goes on, and from the stored record after a reload.

import { h, icon, renderMarkdown, decorateCode, fmtMs, plural } from './ui.js';

const ROLES = { research: 'Research', coding: 'Coding', math: 'Math and logic', writing: 'Writing' };
const STATES = {
  waiting: ['clock', 'Waiting'], running: ['refresh', 'Working'], done: ['check', 'Done'],
  failed: ['x', 'Failed'], stopped: ['stop', 'Stopped'],
};
const VERDICTS = {
  approved: ['good', 'reviewed'], changes_requested: ['warn', 'remarks'], rejected: ['crit', 'rejected'], revised: ['accent', 'corrected'],
};

/** A card for one run. `replay` starts it closed: the run is over, the answer below is what matters. */
export function runCard({ replay = false, startedAt = Date.now() } = {}) {
  const began = Math.min(startedAt, Date.now());   // the computer's clock may be ahead of a phone's
  const parts = new Map();   // task id → { id, agent, description, status, model, provider, ms, verdict, summary, issues, output, error, now, row }
  let stage = 'Planning the work';
  let over = replay;
  let total = 0;
  let stopped = false;
  let tucked = false;
  let frame = 0;

  const list = h('div', { class: 'run-parts' });
  const foot = h('div', { class: 'run-foot', hidden: true });
  const head = h('summary', {});
  const el = h('details', { class: 'run column', open: !replay || undefined }, head, foot, list);
  const clock = replay ? 0 : setInterval(() => { if (over || !el.isConnected) clearInterval(clock); else paintHead(); }, 1000);

  function paintHead() {
    const all = [...parts.values()];
    const done = all.filter((p) => p.status === 'done').length;
    const failed = all.filter((p) => p.status === 'failed').length;
    const working = all.some((p) => p.status === 'running' || p.status === 'waiting');
    const text = !over ? (working && all.length > 1 ? `${done} of ${all.length} parts done` : stage)
      : [stopped ? 'Stopped' : null, all.length ? (stopped || failed ? `${done} of ${plural(all.length, 'part')} done` : plural(all.length, 'part')) : null,
        all.some((p) => p.verdict) ? 'reviewed' : null].filter(Boolean).join(' · ') || stage;
    head.replaceChildren(
      icon(over ? 'layers' : 'refresh', over ? 'sm' : 'sm spin'), h('span', { class: 't' }, text),
      h('span', { class: 'm' }, over ? (total ? fmtMs(total) : '') : `${Math.round((Date.now() - began) / 1000)} s`));
  }

  function paintRow(p) {
    const [ic, label] = STATES[p.status];
    const v = VERDICTS[p.verdict];
    const facts = [ROLES[p.agent] || p.agent, p.now || p.model, p.ms ? fmtMs(p.ms) : null].filter(Boolean).join(' · ');
    p.row.querySelector('summary').replaceChildren(
      h('span', { class: `state ${p.status}`, title: label, role: 'img', 'aria-label': label }, icon(ic, p.status === 'running' ? 'sm spin' : 'sm')),
      h('span', { class: 't', title: p.description }, p.description),
      v ? h('span', { class: `badge ${v[0]}`, title: p.summary || '' }, v[1]) : '',
      p.truncated ? h('span', { class: 'badge warn', title: 'Stopped at the length limit of the model' }, 'cut off') : '',
      h('span', { class: 'm', title: p.provider ? `${p.provider} · ${p.model}` : '' }, facts));
    paintWork(p);
  }

  /** What a part has written, only while it is open to read. */
  function paintWork(p) {
    if (!p.row.open) return;
    const remarks = (p.issues || []).filter(Boolean);
    const work = h('div', { class: 'body' }, p.output ? renderMarkdown(p.output) : null);
    if (p.status !== 'running') decorateCode(work);
    p.row.querySelector('.work').replaceChildren(...[
      p.error ? h('p', { class: 'hint crit' }, p.error) : null,
      p.summary && p.verdict !== 'approved' ? h('p', { class: 'hint' }, `Review: ${p.summary}`) : null,
      remarks.length ? h('ul', { class: 'hint' }, remarks.map((r) => h('li', {}, r))) : null,
      p.output ? work : h('p', { class: 'hint' }, p.status === 'done' ? 'The answer below is this part\'s work.' : p.error ? '' : 'Nothing written yet.'),
    ].filter(Boolean));
  }

  function setParts(tasks) {
    for (const t of tasks || []) {
      let p = parts.get(t.id);
      if (!p) {
        const row = h('details', { class: 'run-part' }, h('summary', {}), h('div', { class: 'work' }));
        p = { status: 'waiting', output: '', row };
        row.addEventListener('toggle', () => paintWork(p));
        list.append(row);
        parts.set(t.id, p);
      }
      // The record leaves out what is the answer itself; keep what was seen live.
      Object.assign(p, Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)));
      paintRow(p);
    }
  }

  function footLine(ic, text, title = '') {
    foot.hidden = false;
    foot.append(h('div', { title }, icon(ic, 'sm'), h('span', {}, text)));
  }
  function setSources(sources) {
    const names = [...new Set((sources || []).filter((s) => s.scope === 'code').map((s) => s.label))];
    if (names.length) footLine('files', `Read ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`, names.join('\n'));
  }

  const change = (id, fields) => { const p = parts.get(id); if (p) { Object.assign(p, fields); paintRow(p); } };
  const on = {
    moa_status(ev) {
      if (!ev.taskId) { stage = ev.message; return; }
      // Without a model it is news about a part at work, such as the pages it reads.
      change(ev.taskId, ev.model ? { status: 'running', provider: ev.provider, model: ev.model, now: ev.revision ? 'correcting' : '', ...(ev.revision ? { output: '' } : {}) } : { now: ev.message });
    },
    moa_plan(ev) { setParts(ev.tasks); if (ev.thinking) footLine('list', ev.thinking); },
    moa_knowledge(ev) { setSources(ev.sources); },
    moa_chunk(ev) {
      const p = parts.get(ev.taskId);
      if (!p) return;
      p.output += ev.content;
      if (!frame && p.row.open) frame = requestAnimationFrame(() => { frame = 0; paintWork(p); });
    },
    moa_task_restart(ev) { change(ev.taskId, { output: '' }); },
    moa_task_done(ev) { change(ev.taskId, { status: 'done', now: '', ms: ev.ms, provider: ev.provider, model: ev.model, truncated: ev.truncated, ...(ev.revised ? { verdict: 'revised' } : {}) }); },
    moa_task_failed(ev) { change(ev.taskId, { status: ev.stopped ? 'stopped' : 'failed', now: '', error: ev.error }); },
    moa_critic_review(ev) { change(ev.taskId, { verdict: ev.verdict, summary: ev.summary, issues: ev.issues }); },
    moa_notice(ev) { footLine(ev.level === 'warn' ? 'alert' : 'info', ev.message); },
    moa_run(ev) { finish(ev.run); },
  };

  /** The run is over: what the record says is final. A run that ended with an error has none. */
  function finish(run) {
    over = true;
    clearInterval(clock);
    if (run) {
      total = run.ms || 0;
      stopped = !!run.stopped;
      setParts(run.tasks);
      if (replay) { if (run.thinking) footLine('list', run.thinking); setSources(run.sources); }
    }
    for (const p of parts.values()) if (p.status === 'running' || p.status === 'waiting') { p.status = 'stopped'; p.now = ''; paintRow(p); }
    paintHead();
  }

  paintHead();
  return {
    el, finish,
    get over() { return over; },
    /** The answer begins: the card makes room for it, once, and not while a part is open to read. */
    tuck() {
      if (!tucked && ![...parts.values()].some((p) => p.row.open)) el.open = false;
      tucked = true;
    },
    handle(ev) { if (on[ev.type]) { on[ev.type](ev); paintHead(); } },
  };
}

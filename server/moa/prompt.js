'use strict';

// ─── What an agent is told ───────────────────────────────────────────────────
// Every agent needs some of the same material: the conversation, what other agents
// produced, matching code from the project, saved conventions. There is rarely room for all
// of it: a request on Groq's free tier holds about 14,000 characters. These helpers share
// the room out by importance, keep both the start and the end of a text that has to be
// shortened (a module's imports and its exports), and mark every cut, so that no agent takes
// a shortened text for a broken one.
//
// Pure functions, no I/O.

const TURNS = 8;               // how many messages of the conversation are worth sending
const TURN_CHARS = 4000;       // how much of one long message

/** Shorten a text to about `max` characters, keeping its start and its end. `head` is the part kept from the start. */
function fit(text, max, head = 0.7) {
  const s = String(text || '');
  if (s.length <= max) return s;
  const keep = Math.max(0, max - 80);          // room for the note
  let from = Math.floor(keep * head);
  let to = s.length - (keep - from);
  // Cut at a line end when there is one close by.
  const before = s.lastIndexOf('\n', from);
  if (before > from * 0.7) from = before;
  const after = s.indexOf('\n', to);
  if (after !== -1 && after - to < (s.length - to) * 0.3) to = after + 1;
  return `${s.slice(0, from)}\n[... ${(to - from).toLocaleString('en-US')} characters left out here to fit the request ...]\n${s.slice(to)}`;
}

/**
 * Shorten several texts so that together they fit `room`. What a short text does not need
 * goes to the others; `weight` says how much a text matters when there is not enough for all.
 * @param {number} room
 * @param {{ text: string, weight?: number, head?: number }[]} items
 * @returns {string[]}
 */
function share(room, items) {
  const size = items.map(() => 0);
  let open = items.map((_, i) => i).filter((i) => items[i].text);
  let left = Math.max(0, room);
  while (open.length) {
    const total = open.reduce((n, i) => n + (items[i].weight || 1), 0);
    const part = (i) => (left * (items[i].weight || 1)) / total;
    const small = open.filter((i) => items[i].text.length <= part(i));
    if (!small.length) { for (const i of open) size[i] = Math.floor(part(i)); break; }
    for (const i of small) size[i] = items[i].text.length;
    left -= small.reduce((n, i) => n + size[i], 0);
    open = open.filter((i) => !small.includes(i));
  }
  return items.map((it, i) => fit(it.text, size[i], it.head));
}

/** The latest messages of a conversation that an agent can use. */
function recentTurns(history) {
  return (Array.isArray(history) ? history : [])
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && String(h.content || '').trim())
    .slice(-TURNS)
    .map((h) => ({ role: h.role, content: fit(String(h.content), TURN_CHARS) }));
}

/** The same, as plain text. */
function conversation(history) {
  return recentTurns(history).map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`).join('\n\n');
}

/** Titled sections that together fit `room`. Empty ones are left out. */
function sections(room, items) {
  const used = items.filter((it) => String(it.text || '').trim());
  const texts = share(room - used.reduce((n, it) => n + it.title.length + 6, 0), used);
  return used.map((it, i) => `[${it.title}]\n${texts[i]}`).join('\n\n');
}

/**
 * What a specialist is given: the background first and its job last, where a model weighs it
 * most. `context` is what the orchestrator collected for the task.
 */
function brief(room, { query, task, context = {} }) {
  const { revise } = context;
  const job = [
    `[THE USER'S REQUEST]\n${fit(query, room * 0.5)}`,
    task && task !== String(query).trim() ? `[YOUR TASK]\n${fit(task, room * 0.2)}` : '',
    revise ? `Write the corrected version of your result in full. The reviewer found:\n${revise.issues}` : '',
  ].filter(Boolean).join('\n\n');
  const background = sections(room - job.length - 4, [
    { title: 'CONVERSATION SO FAR', text: conversation(context.history), weight: 2, head: 0.3 },
    { title: 'MEMORY AND CONVENTIONS', text: context.memory, weight: 1 },
    { title: 'FROM THE PROJECT AND EARLIER WORK', text: context.retrieved, weight: 2 },
    { title: 'FOUND ON THE WEB', text: context.found, weight: 5 },
    { title: 'SKILLS TO FOLLOW', text: context.skills, weight: 3 },
    ...(context.upstream || []).map((u) => ({ title: `RESULT OF ${u.taskId} (${u.agent}): ${u.description}`, text: u.result, weight: 6 })),
    { title: 'YOUR FIRST VERSION', text: revise && revise.previous, weight: 8 },
  ]);
  return [background, job].filter(Boolean).join('\n\n');
}

module.exports = { fit, share, sections, conversation, recentTurns, brief };

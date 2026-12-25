// ─── The choices under the message box ───────────────────────────────────────
// Who can answer, with which model and with what rights, as options for a <select>. The computer's
// page (js/agents.js) and the phone's (mobile/mobile.js) offer the same ones in the same words.

import { h, icon, confirmDialog } from './ui.js';

/** Swarm's own two answerers. Every other id is a coding agent. */
export const MODEL_CHOICES = {
  auto: { name: 'Auto', icon: 'zap', hint: 'Swarm chooses an AI model for each message. Right for most questions.' },
  moa: { name: 'Multi-agent', icon: 'layers', hint: 'Several models work on one request: one plans, others do the parts, one checks. Slower, for bigger tasks.' },
};
export const isAgent = (id) => !!id && !MODEL_CHOICES[id];

/** For Auto and Multi-agent: the best model for each task, or one model for all of them. */
export function modelOptions(providers) {
  const groups = (providers || []).filter((p) => !p.agent && p.models.length).map((p) => h('optgroup', { label: `${p.name}${p.usable ? '' : ' (cooling down)'}` },
    p.models.map((m) => h('option', { value: m.value, disabled: m.locked || undefined }, `${m.id}${m.locked ? ' (unavailable)' : ''}`))));
  return [h('option', { value: 'auto' }, 'Best model for the task'), ...groups];
}

/** The models of a coding agent. Until it has said which ones it has, the one in use is all there is to list. */
export function agentModelOptions(agent, inUse) {
  const models = agent.models && agent.models.length ? agent.models : [inUse];
  return [h('option', { value: '' }, agent.defaultModel ? `Default (${agent.defaultModel})` : 'Default model'),
    ...models.filter((m) => m && m !== 'default').map((m) => h('option', { value: m }, m))];
}

export const permissionOptions = () => [['plan', 'Plan only'], ['edit', 'Edit files'], ['full', 'Full access']].map(([value, label]) => h('option', { value }, label));

/** Fill a list and choose `value` in it, or `fallback` when it is not there or cannot be used. */
export function fillSelect(select, options, value, fallback) {
  select.replaceChildren(...options);
  select.value = [...select.options].some((o) => o.value === value && !o.disabled) ? value : fallback;
}

/**
 * Example requests to start from, as buttons that call `use(text)`: whole sentences that show what a
 * good one looks like, and only ones that can work now.
 */
export function examples(inFolder, use) {
  const prompts = inFolder ? [
    'What does this project do? Explain it in plain words.',
    'Explain how this project is structured and where to start reading.',
    'Find likely bugs in this project and show me how to fix the worst one.',
  ] : [
    'Explain what an API is, in plain words, with a small example.',
    'Write a Python script that renames the photos in a folder by the date they were taken.',
    'I get this error. What does it mean, and how do I fix it?\n\n(paste the error here)',
  ];
  return h('div', { class: 'prompt-list' },
    prompts.map((p) => h('button', { class: 'btn ghost prompt', onclick: () => use(p) }, icon('chat', 'sm'), p.split('\n')[0])));
}

export const confirmFullAccess = () => confirmDialog('Give the agent full access?', 'Every tool, including shell commands, runs without asking. Use this only in a folder you are happy to have changed.', { confirm: 'Allow everything', danger: true });

'use strict';

// ─── Model fit ───────────────────────────────────────────────────────────────
// How well one model suits one task, combined with how reliable its provider is right
// now. This is what makes routing model-first: the router used to choose a provider by
// health and latency, then take whichever model on it matched the role, so a hard design
// question went to the fastest provider's general model while a far stronger model sat
// unused on the next provider.
//
// The ranking, and why it is shaped this way:
//   quality      the model's tier (0–2 in endpoints.js) adjusted by how well its role
//                covers the task's category, plus a small bonus for parameter count
//                when the id states it (550b over 120b at the same tier).
//   bar          the quality the task needs: higher for harder tasks. Below the bar a
//                model is penalised hard but stays selectable, so a request never
//                fails just because only small models are up.
//   speed        smaller tiers and faster providers answer sooner.
//   reliability  the routing engine's composite score for the provider (health,
//                observed success and latency, quota, rate headroom, circuit state).
//
// Easy tasks weight speed, since any model that clears the bar will do. Hard tasks
// weight quality, since every bit of quality above the bar counts. Reliability always
// counts.

const catalog = require('./catalog');

const TIER_QUALITY = [0.5, 0.7, 0.88];

// How well a model of each catalog role covers each task category.
const AFFINITY = {
  coder:        { code: 1.0,  reasoning: 0.85, plan: 0.8,  writing: 0.75, general: 0.85 },
  reasoning:    { code: 0.85, reasoning: 1.0,  plan: 0.9,  writing: 0.75, general: 0.85 },
  orchestrator: { code: 0.9,  reasoning: 0.95, plan: 1.0,  writing: 0.95, general: 0.95 },
  general:      { code: 0.8,  reasoning: 0.8,  plan: 0.8,  writing: 1.0,  general: 1.0 },
};

const BAR = [0.4, 0.65, 0.82];               // quality needed: easy · medium · hard
const HEADROOM_VALUE = [0.1, 0.6, 1];         // how much quality above the bar is worth
const WEIGHTS = [                              // [quality, speed, reliability]
  [0.35, 0.40, 0.25],
  [0.50, 0.20, 0.30],
  [0.65, 0.05, 0.30],
];
const TIER_SPEED = [1, 0.75, 0.5];
const PROVIDER_SPEED = { fastest: 1, fast: 0.85, varies: 0.7, slow: 0.5 };

const clamp01 = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);

/** Parameter count in billions from an id like "nemotron-3-ultra-550b-a55b" (the active-parameter "a55b" is skipped). */
function paramsB(id) {
  const m = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/i.exec(String(id || ''));
  return m ? parseFloat(m[1]) : 0;
}

function quality(model, category) {
  const tier = Math.max(0, Math.min(2, Number.isFinite(model.tier) ? model.tier : 1));
  const aff = (AFFINITY[model.role] || AFFINITY.general)[category] ?? 0.85;
  const p = paramsB(model.id);
  const sizeBonus = p > 0 ? clamp01((Math.log10(p) - 1.5) / 2) * 0.06 : 0;
  return clamp01(TIER_QUALITY[tier] * aff + sizeBonus);
}

function speed(provider, model) {
  const tier = Math.max(0, Math.min(2, Number.isFinite(model.tier) ? model.tier : 1));
  const ps = PROVIDER_SPEED[catalog.describe(provider).speed] ?? 0.7;
  return TIER_SPEED[tier] * ps;
}

/** False when the conversation will not fit the model's context window. */
function fitsContext(model, promptTokens = 0, maxTokens = 0) {
  if (!model.ctx || !promptTokens) return true;
  return promptTokens * 1.1 + maxTokens <= model.ctx;
}

/**
 * Score a model for a task.
 *   provider     provider name
 *   model        { id, role, tier, ctx? } from the model catalog
 *   task         profile from task-profile.js (category, difficulty)
 *   reliability  the engine's composite score for the provider, 0..1
 */
function score(provider, model, task, reliability = 1) {
  const d = Math.max(0, Math.min(2, task.difficulty ?? task.tier ?? 1));
  const category = AFFINITY.general[task.category] !== undefined ? task.category : 'general';
  const q = quality(model, category);
  const bar = BAR[d];
  const qTerm = q < bar
    ? 0.6 * (q / bar)
    : 0.6 + 0.4 * clamp01((q - bar) / 0.2) * HEADROOM_VALUE[d];
  const s = speed(provider, model);
  const [wq, ws, wr] = WEIGHTS[d];
  const total = wq * qTerm + ws * s + wr * clamp01(reliability);
  return {
    total: Number(total.toFixed(4)),
    quality: Number(q.toFixed(3)),
    bar,
    meetsBar: q >= bar,
    speed: Number(s.toFixed(3)),
    reliability: Number(clamp01(reliability).toFixed(3)),
  };
}

/** One line for the decision log: why this model won. */
function rationale(task, provider, modelId, fit) {
  const level = ['easy', 'medium', 'hard'][Math.max(0, Math.min(2, task.difficulty ?? 1))];
  const verdict = fit.meetsBar
    ? (task.difficulty >= 2 ? 'strongest fit in reach' : 'clears the bar fastest')
    : 'best available, below the ideal bar';
  return `${level} ${task.category || 'general'} task → ${provider} · ${modelId} (${verdict}; quality ${fit.quality} vs ${fit.bar})`;
}

module.exports = { score, quality, speed, fitsContext, paramsB, rationale, BAR, WEIGHTS };

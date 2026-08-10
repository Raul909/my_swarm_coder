'use strict';

// ─── Provider cost & capability catalog ──────────────────────────────────────
// OmniRoute routes on real $/token. This deployment runs almost entirely on free
// tiers, free NIM credits and a Claude subscription, so quoting dollar figures here
// would be inventing precision we do not have — and a wrong price silently steers
// every cost-optimized decision.
//
// Instead the catalog carries an ordinal cost tier, which is what the router actually
// needs to break ties, plus the two facts that genuinely change routing:
//
//   free      the request costs nothing marginal, so prefer it when quality allows
//   flatRate  a subscription or prepaid credit pool (Claude Code, NIM credits). The
//             marginal cost is zero but the *quota* is finite, so these read as free
//             to the cost strategy while still being quota-managed — OmniRoute calls
//             this flat-rate honesty.
//
// Real prices can be supplied without touching code by setting ROUTING_PRICES to a
// JSON object of { provider: { costPer1kUsd, tier } }; anything provided there wins.

const logger = require('../logger');

const TIERS = { free: 0, cheap: 1, standard: 2, premium: 3 };

const CATALOG = {
  groq:       { tier: 'free',     free: true,  flatRate: false, speed: 'fastest', note: 'LPU free tier' },
  gemini:     { tier: 'free',     free: true,  flatRate: false, speed: 'fast',    note: 'AI Studio free tier' },
  hf:         { tier: 'free',     free: true,  flatRate: false, speed: 'slow',    note: 'serverless inference' },
  ollama:     { tier: 'free',     free: true,  flatRate: false, speed: 'varies',  note: 'local — costs memory and heat, not money' },
  nvidia:     { tier: 'cheap',    free: false, flatRate: true,  speed: 'fast',    note: 'NIM free credit pool' },
  claude:     { tier: 'cheap',    free: false, flatRate: true,  speed: 'slow',    note: 'Claude Code subscription (subprocess)' },
  moonshot:   { tier: 'standard', free: false, flatRate: false, speed: 'fast',    note: 'Kimi paid API' },
  cohere:     { tier: 'standard', free: false, flatRate: false, speed: 'fast',    note: 'Command paid API' },
  openrouter: { tier: 'premium',  free: false, flatRate: false, speed: 'varies',  note: 'metered passthrough, per-model pricing' },
  higgsfield: { tier: 'standard', free: false, flatRate: false, speed: 'fast',    note: 'Higgsfield AI API' },
  deepseek:   { tier: 'cheap',    free: false, flatRate: false, speed: 'fast',    note: 'DeepSeek API' },
  anthropic:  { tier: 'premium',  free: false, flatRate: false, speed: 'fast',    note: 'Anthropic direct API' },
  openai:     { tier: 'premium',  free: false, flatRate: false, speed: 'fast',    note: 'OpenAI direct API' },
  together:   { tier: 'cheap',    free: false, flatRate: false, speed: 'fast',    note: 'Together AI' },
  fireworks:  { tier: 'cheap',    free: false, flatRate: false, speed: 'fastest', note: 'Fireworks AI' },
  mistral:    { tier: 'standard', free: false, flatRate: false, speed: 'fast',    note: 'Mistral AI' },
  xai:        { tier: 'standard', free: false, flatRate: false, speed: 'fast',    note: 'X.AI (Grok)' },
  perplexity: { tier: 'standard', free: false, flatRate: false, speed: 'fast',    note: 'Perplexity API' },
};

let OVERRIDES = {};
try {
  if (process.env.ROUTING_PRICES) OVERRIDES = JSON.parse(process.env.ROUTING_PRICES);
} catch (err) {
  logger.warn('ROUTING_PRICES is not valid JSON — ignoring', { error: err.message });
}

function entry(provider) {
  return { ...(CATALOG[provider] || { tier: 'standard', free: false, flatRate: false }), ...(OVERRIDES[provider] || {}) };
}

/** Ordinal cost tier, 0 (free) … 3 (premium). */
function costTier(provider) {
  const e = entry(provider);
  if (typeof e.costPer1kUsd === 'number') {
    // A real price was supplied — map it onto the same ordinal scale so both kinds of
    // entry can be compared by one scorer.
    if (e.costPer1kUsd <= 0) return TIERS.free;
    if (e.costPer1kUsd < 0.0005) return TIERS.cheap;
    if (e.costPer1kUsd < 0.005) return TIERS.standard;
    return TIERS.premium;
  }
  return TIERS[e.tier] ?? TIERS.standard;
}

/** 1 for free, falling to 0 for premium — the cost factor fed to the scorer. */
function costScore(provider) {
  return 1 - (costTier(provider) / TIERS.premium);
}

/** Does a request against this provider cost real marginal money? */
function isEffectivelyFree(provider) {
  const e = entry(provider);
  return !!(e.free || e.flatRate);
}

function describe(provider) {
  const e = entry(provider);
  return {
    provider,
    tier: e.tier,
    costTier: costTier(provider),
    costScore: Number(costScore(provider).toFixed(3)),
    free: !!e.free,
    flatRate: !!e.flatRate,
    effectivelyFree: isEffectivelyFree(provider),
    costPer1kUsd: typeof e.costPer1kUsd === 'number' ? e.costPer1kUsd : null,
    speed: e.speed || null,
    note: e.note || null,
  };
}

function all() {
  // Include any provider the registry knows about, even if not in the static catalog.
  const providerRegistry = require('../providers/provider-registry');
  const known = new Set([...Object.keys(CATALOG), ...providerRegistry.activeProviders()]);
  return [...known].map(describe);
}

module.exports = { TIERS, costTier, costScore, isEffectivelyFree, describe, all, entry };

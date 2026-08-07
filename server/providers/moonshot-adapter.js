'use strict';

// ─── Moonshot / Kimi Adapter ────────────────────────────────────────────────
// OpenAI-compatible HTTP adapter for Moonshot AI (Kimi).
// Base URL: https://api.moonshot.ai/v1  (global)
// Models: kimi-k3, kimi-k2.6, moonshot-v1-8k, moonshot-v1-32k
//
// Key differences from standard OpenAI:
//   - Temperature range is [0, 1] (not [0, 2]) — we clamp
//   - kimi-k3 supports `reasoning_effort` field ("low"/"medium"/"high"/"max")
//   - Response is streamed via standard SSE (data: {...}\n\n)

const MOONSHOT_CONFIG = {
  hostname: 'api.moonshot.ai',
  port: 443,
  path: '/v1/chat/completions',
  timeout: 45000,
  defaultModel: 'kimi-k3',
  models: {
    'kimi-k3':            { role: 'coder',       tier: 2 },
    'kimi-k2.6':          { role: 'general',     tier: 1 },
    'moonshot-v1-8k':     { role: 'general',     tier: 0 },
    'moonshot-v1-32k':    { role: 'orchestrator', tier: 1 },
    'moonshot-v1-128k':   { role: 'orchestrator', tier: 2 },
  },
  // Kimi free tier limits (approximate)
  inputChars: 28000,
  maxTokens: 4096,
};

/**
 * Get the provider config for Moonshot.
 * Used by llm-call.js PROVIDER_CONFIG and provider-router.js.
 */
function getConfig() {
  return {
    hostname: MOONSHOT_CONFIG.hostname,
    port: MOONSHOT_CONFIG.port,
    path: MOONSHOT_CONFIG.path,
    timeout: MOONSHOT_CONFIG.timeout,
    model: MOONSHOT_CONFIG.defaultModel,
  };
}

function getModels() {
  return MOONSHOT_CONFIG.models;
}

/**
 * Clamp temperature for Moonshot — their API enforces [0, 1].
 */
function clampTemperature(temp) {
  return Math.max(0, Math.min(1, temp));
}

/**
 * Build the request body for Moonshot, handling their specific features.
 */
function buildRequestBody(model, messages, temperature, maxTokens, stream = true) {
  const body = {
    model: model || MOONSHOT_CONFIG.defaultModel,
    messages,
    temperature: clampTemperature(temperature),
    max_tokens: Math.min(maxTokens, MOONSHOT_CONFIG.maxTokens),
    stream,
  };

  // kimi-k3 supports reasoning effort
  if (model === 'kimi-k3') {
    body.reasoning_effort = 'medium';
  }

  return body;
}

/**
 * Health check — GET /v1/models
 */
function healthConfig() {
  return {
    hostname: MOONSHOT_CONFIG.hostname,
    path: '/v1/models',
  };
}

module.exports = {
  getConfig,
  getModels,
  clampTemperature,
  buildRequestBody,
  healthConfig,
  MOONSHOT_CONFIG,
};

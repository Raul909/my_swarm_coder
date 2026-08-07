'use strict';

// ─── Cohere Command Adapter ─────────────────────────────────────────────────
// OpenAI-compatible HTTP adapter for Cohere Command models.
// Cohere's v2 Chat API follows the OpenAI messages format natively.
// Base URL: https://api.cohere.com/v2/chat  (for chat completions)
// Also compatible at: https://api.cohere.com/compatibility/v1/chat/completions
//
// Models: command-r-plus, command-r, command-a-03-2025
//
// Note: Cohere uses Bearer token auth but the header is "Authorization: Bearer <key>"
// same as OpenAI, so it works with the existing streamLLM / llm-call infra.
// For the compatibility endpoint, no special handling is needed.

const COHERE_CONFIG = {
  // Use the OpenAI-compatible endpoint for seamless integration
  hostname: 'api.cohere.com',
  port: 443,
  path: '/compatibility/v1/chat/completions',
  timeout: 45000,
  defaultModel: 'command-r-plus',
  models: {
    'command-a-03-2025':  { role: 'coder',       tier: 2 },
    'command-r-plus':     { role: 'orchestrator', tier: 2 },
    'command-r':          { role: 'general',      tier: 1 },
    'command-r7b-12-2024': { role: 'general',     tier: 0 },
  },
  // Cohere free tier: 20 requests/min, 1000 requests/month
  inputChars: 24000,
  maxTokens: 4096,
};

function getConfig() {
  return {
    hostname: COHERE_CONFIG.hostname,
    port: COHERE_CONFIG.port,
    path: COHERE_CONFIG.path,
    timeout: COHERE_CONFIG.timeout,
    model: COHERE_CONFIG.defaultModel,
  };
}

function getModels() {
  return COHERE_CONFIG.models;
}

/**
 * Build request body for Cohere's OpenAI-compatible endpoint.
 */
function buildRequestBody(model, messages, temperature, maxTokens, stream = true) {
  return {
    model: model || COHERE_CONFIG.defaultModel,
    messages,
    temperature: Math.max(0, Math.min(2, temperature)),
    max_tokens: Math.min(maxTokens, COHERE_CONFIG.maxTokens),
    stream,
  };
}

/**
 * Health check config.
 */
function healthConfig() {
  return {
    hostname: COHERE_CONFIG.hostname,
    path: '/v2/models',
  };
}

module.exports = {
  getConfig,
  getModels,
  buildRequestBody,
  healthConfig,
  COHERE_CONFIG,
};

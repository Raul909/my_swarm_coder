'use strict';

// ─── Provider wire table ─────────────────────────────────────────────────────
// One place that knows how to reach each provider. This used to be spread across three
// copies (streamLLM's if/else ladder, llm-call's PROVIDER_CONFIG and the router's
// PROVIDERS map) that had drifted apart — and streamLLM sent any provider it did not
// recognise to openrouter.ai, Authorization header and all. A provider that is not in
// this table cannot be called, full stop.
//
// `models` is the curated preference list, best first within each role. It is a
// starting point, not the truth: server/providers/model-catalog.js intersects it with
// each provider's live /models listing, and the per-model lockout retires anything that
// answers 404/410. (Every NVIDIA model this file used to name reached end-of-life on
// 2026-08-26, and Groq's llama-3.x ids stopped existing — measured 2026-10-03.)
//
// `usage: true` means the provider honours stream_options.include_usage, so streamed
// responses carry exact token counts instead of a chars/4 estimate. Verified for NVIDIA
// and Groq; for the rest, a 400 that names stream_options switches it off at runtime.

const ENDPOINTS = {
  groq: {
    name: 'Groq',
    host: 'api.groq.com', path: '/openai/v1/chat/completions', modelsPath: '/openai/v1/models',
    usage: true, stripPrefix: 'groq/', keyUrl: 'https://console.groq.com/keys',
    models: [
      { id: 'openai/gpt-oss-120b', role: 'coder', tier: 2, ctx: 131072 },
      { id: 'qwen/qwen3.8-27b', role: 'reasoning', tier: 1, ctx: 131072 },
      { id: 'openai/gpt-oss-20b', role: 'general', tier: 0, ctx: 131072 },
    ],
  },
  nvidia: {
    name: 'NVIDIA NIM',
    host: 'integrate.api.nvidia.com', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, keyUrl: 'https://build.nvidia.com',
    models: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', role: 'coder', tier: 2, ctx: 131072 },
      { id: 'deepseek-ai/deepseek-v4.1-flash', role: 'coder', tier: 1, ctx: 131072 },
      { id: 'moonshotai/kimi-k3', role: 'orchestrator', tier: 2, ctx: 131072 },
      { id: 'z-ai/glm-5.3', role: 'orchestrator', tier: 2, ctx: 131072 },
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', role: 'reasoning', tier: 1, ctx: 131072 },
      { id: 'z-ai/glm-5.3-flash', role: 'general', tier: 0, ctx: 131072 },
      { id: 'openai/gpt-oss-20b', role: 'general', tier: 0, ctx: 131072 },
    ],
  },
  gemini: {
    name: 'Google Gemini',
    host: 'generativelanguage.googleapis.com', path: '/v1beta/openai/chat/completions',
    modelsPath: '/v1beta/openai/models', usage: true, keyUrl: 'https://aistudio.google.com/apikey',
    models: [
      { id: 'gemini-2.5-pro', role: 'orchestrator', tier: 2, ctx: 1048576 },
      { id: 'gemini-2.5-flash', role: 'coder', tier: 1, ctx: 1048576 },
      { id: 'gemini-2.5-flash-lite', role: 'general', tier: 0, ctx: 1048576 },
    ],
  },
  openrouter: {
    name: 'OpenRouter',
    host: 'openrouter.ai', path: '/api/v1/chat/completions', modelsPath: '/api/v1/models',
    // The model listing is public (a made-up key gets 200), so key checks use the key-info endpoint.
    keyPath: '/api/v1/auth/key',
    usage: true, keyUrl: 'https://openrouter.ai/keys',
    headers: { 'HTTP-Referer': 'http://localhost:3000', 'X-Title': 'Swarm IDE' },
    models: [
      { id: 'openrouter/auto', role: 'general', tier: 1 },
    ],
  },
  hf: {
    name: 'Hugging Face',
    host: 'router.huggingface.co', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, keyUrl: 'https://huggingface.co/settings/tokens',
    models: [
      { id: 'Qwen/Qwen2.5-Coder-32B-Instruct', role: 'coder', tier: 1 },
      { id: 'meta-llama/Llama-3.3-70B-Instruct', role: 'orchestrator', tier: 2 },
    ],
  },
  moonshot: {
    name: 'Moonshot Kimi',
    host: 'api.moonshot.ai', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, stripPrefix: 'moonshot/', maxTemperature: 1, keyUrl: 'https://platform.moonshot.ai',
    models: [
      { id: 'kimi-k3', role: 'coder', tier: 2 },
      { id: 'kimi-k2.6', role: 'general', tier: 1 },
    ],
  },
  cohere: {
    name: 'Cohere',
    host: 'api.cohere.com', path: '/compatibility/v1/chat/completions', healthPath: '/v2/models',
    usage: true, keyUrl: 'https://dashboard.cohere.com/api-keys',
    models: [
      { id: 'command-a-03-2025', role: 'coder', tier: 2 },
      { id: 'command-r-plus', role: 'orchestrator', tier: 2 },
    ],
  },
  openai: {
    name: 'OpenAI',
    host: 'api.openai.com', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, keyUrl: 'https://platform.openai.com/api-keys',
    models: [
      { id: 'gpt-5-mini', role: 'coder', tier: 1 },
      { id: 'gpt-4.1-mini', role: 'general', tier: 0 },
    ],
  },
  deepseek: {
    name: 'DeepSeek',
    host: 'api.deepseek.com', path: '/chat/completions', modelsPath: '/models',
    usage: true, keyUrl: 'https://platform.deepseek.com/api_keys',
    models: [
      { id: 'deepseek-chat', role: 'coder', tier: 1 },
      { id: 'deepseek-reasoner', role: 'reasoning', tier: 2 },
    ],
  },
  mistral: {
    name: 'Mistral',
    host: 'api.mistral.ai', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, keyUrl: 'https://console.mistral.ai/api-keys',
    models: [
      { id: 'codestral-latest', role: 'coder', tier: 1 },
      { id: 'mistral-large-latest', role: 'orchestrator', tier: 2 },
      { id: 'mistral-small-latest', role: 'general', tier: 0 },
    ],
  },
  together: {
    name: 'Together AI',
    host: 'api.together.xyz', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, keyUrl: 'https://api.together.ai/settings/api-keys',
    models: [],
  },
  fireworks: {
    name: 'Fireworks AI',
    host: 'api.fireworks.ai', path: '/inference/v1/chat/completions', modelsPath: '/inference/v1/models',
    usage: true, keyUrl: 'https://fireworks.ai/account/api-keys',
    models: [],
  },
  xai: {
    name: 'xAI',
    host: 'api.x.ai', path: '/v1/chat/completions', modelsPath: '/v1/models',
    usage: true, keyUrl: 'https://console.x.ai',
    models: [],
  },
  perplexity: {
    name: 'Perplexity',
    host: 'api.perplexity.ai', path: '/chat/completions',
    usage: false, keyUrl: 'https://www.perplexity.ai/settings/api',
    models: [{ id: 'sonar', role: 'general', tier: 1 }],
  },
  ollama: {
    name: 'Ollama (local)',
    host: '127.0.0.1', port: 11434, protocol: 'http', path: '/v1/chat/completions',
    auth: 'none', usage: true, stripPrefix: 'ollama/', local: true,
    models: [],   // filled from /api/tags — only what is actually installed
  },
  claude: {
    name: 'Claude Code',
    subprocess: true, keyUrl: 'https://claude.com/claude-code',
    // Aliases resolve to the newest model of each family inside Claude Code itself, so
    // nothing here goes stale the way pinned dated ids did.
    models: [
      { id: 'sonnet', role: 'coder', tier: 2 },
      { id: 'opus', role: 'orchestrator', tier: 2 },
      { id: 'haiku', role: 'general', tier: 1 },
    ],
    // An agent, not a chat endpoint: seconds of process start-up per call and a finite
    // subscription. Reachable when explicitly chosen; never picked by auto-routing.
    autoRoute: false,
  },
};

// How each provider's keys are named on disk. Detection and persistence share this table
// so a key added from the UI is found again on the next start — previously an HF key was
// written as HF_API_KEY_n, which the HF_TOKEN detection pattern never matched.
const KEY_VARS = {
  groq: { rx: /^GROQ_API_KEY(?:_(\d+))?$/, write: 'GROQ_API_KEY' },
  gemini: { rx: /^(?:GEMINI|GOOGLE|ANTIGRAVITY)_API_KEY(?:_(\d+))?$/, write: 'GEMINI_API_KEY' },
  hf: { rx: /^(?:HF_TOKEN|HUGGINGFACE_API_KEY|HUGGINGFACEHUB_API_TOKEN)(?:_(\d+))?$/, write: 'HF_TOKEN' },
  moonshot: { rx: /^MOONSHOT_API_KEY(?:_(\d+))?$/, write: 'MOONSHOT_API_KEY' },
  cohere: { rx: /^COHERE_API_KEY(?:_(\d+))?$/, write: 'COHERE_API_KEY' },
  openrouter: { rx: /^OPENROUTER_(?:API_)?KEY(?:_(\d+))?$/, write: 'OPENROUTER_API_KEY' },
  nvidia: { rx: /^NIM_KEY_(\d+)$/, write: 'NIM_KEY' },
  openai: { rx: /^OPENAI_API_KEY(?:_(\d+))?$/, write: 'OPENAI_API_KEY' },
  deepseek: { rx: /^DEEPSEEK_API_KEY(?:_(\d+))?$/, write: 'DEEPSEEK_API_KEY' },
  mistral: { rx: /^MISTRAL_API_KEY(?:_(\d+))?$/, write: 'MISTRAL_API_KEY' },
  together: { rx: /^TOGETHER_API_KEY(?:_(\d+))?$/, write: 'TOGETHER_API_KEY' },
  fireworks: { rx: /^FIREWORKS_API_KEY(?:_(\d+))?$/, write: 'FIREWORKS_API_KEY' },
  xai: { rx: /^XAI_API_KEY(?:_(\d+))?$/, write: 'XAI_API_KEY' },
  perplexity: { rx: /^PERPLEXITY_API_KEY(?:_(\d+))?$/, write: 'PERPLEXITY_API_KEY' },
  claude: { rx: /^CLAUDE_CONFIG(?:_(\d+))?$/, write: null },
};

// Model ids a /models listing returns that are not chat models.
const NON_CHAT = /embed|whisper|tts|speech|guard|safety|safeguard|reward|rerank|parse|retriever|moderation|orpheus|transcrib|realtime|audio|image|dall-e|vision-embed|search-preview|davinci|babbage|-instruct-v0\.1$|diffusion/i;

function get(provider) { return ENDPOINTS[provider] || null; }
function has(provider) { return Object.prototype.hasOwnProperty.call(ENDPOINTS, provider); }
function list() { return Object.keys(ENDPOINTS); }

/** The model id the upstream API expects (UI ids may carry a provider prefix). */
function wireModel(provider, model) {
  const ep = ENDPOINTS[provider];
  let m = String(model || '');
  if (ep && ep.stripPrefix && m.startsWith(ep.stripPrefix)) m = m.slice(ep.stripPrefix.length);
  return m;
}

module.exports = { ENDPOINTS, KEY_VARS, NON_CHAT, get, has, list, wireModel };

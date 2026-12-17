'use strict';

// ─── An API key pasted into a message ────────────────────────────────────────
// People paste a new key into the chat box. It then went to a model provider and stayed in the
// conversation. Every route that takes a message refuses one that holds a key and says where
// the key belongs, so the browser, the phone and the agents are all covered.

// provider: the Settings box the key belongs in, or null when the format does not say which.
const FORMATS = [
  { provider: 'groq', name: 'Groq', rx: /gsk_[A-Za-z0-9]{20,}/ },
  { provider: 'gemini', name: 'Gemini', rx: /AIza[\w-]{30,}/ },
  { provider: 'nvidia', name: 'NVIDIA', rx: /nvapi-[\w-]{20,}/ },
  { provider: 'openrouter', name: 'OpenRouter', rx: /sk-or-[\w-]{20,}/ },
  { provider: null, name: 'Anthropic', rx: /sk-ant-[\w-]{20,}/ },
  { provider: 'openai', name: 'OpenAI', rx: /sk-(?:proj|svcacct|admin)-[\w-]{20,}/ },
  { provider: 'hf', name: 'Hugging Face', rx: /hf_[A-Za-z0-9]{20,}/ },
  { provider: 'xai', name: 'xAI', rx: /xai-[\w-]{20,}/ },
  { provider: 'perplexity', name: 'Perplexity', rx: /pplx-\w{20,}/ },
  { provider: 'fireworks', name: 'Fireworks', rx: /fw_[A-Za-z0-9]{20,}/ },
  { provider: null, name: '', rx: /sk-[A-Za-z0-9]{32,}/ },
].map((f) => ({ ...f, rx: new RegExp(`(?<![\\w-])${f.rx.source}`, 'g') }));

// "gsk_xxxxxxxxxxxxxxxxxxxxxxxx" in an example is not a key.
const real = (/** @type {string} */ s) => new Set(s.slice(4)).size >= 8;

/**
 * The first API key in a text, or null.
 * @param {unknown} text
 * @returns {{ key: string, provider: string | null, name: string } | null}
 */
function findKey(text) {
  if (typeof text !== 'string') return null;
  for (const f of FORMATS) {
    const key = (text.match(f.rx) || []).find(real);
    if (key) return { key, provider: f.provider, name: f.name };
  }
  return null;
}

/** The text with every key blanked out: for history written before keys were refused. @param {string} text */
function hideKeys(text) {
  return FORMATS.reduce((t, f) => t.replace(f.rx, (k) => (real(k) ? '[API key removed]' : k)), String(text));
}

/**
 * Refuse a request whose `field` holds an API key, before anything is stored or sent.
 * @param {string} field
 * @returns {import('express').RequestHandler}
 */
const refuseKeyIn = (field) => (req, res, next) => {
  const found = findKey(req.body && req.body[field]);
  if (!found) return next();
  const what = `${/^([AO]|$)/.test(found.name) ? 'an' : 'a'} ${found.name} API key`.replace('  ', ' ');
  res.status(400).json({
    success: false, code: 'KEY_IN_MESSAGE', provider: found.provider,
    error: `This looks like ${what}, so it was not sent. Add it under Settings → API keys instead.`,
  });
};

module.exports = { findKey, hideKeys, refuseKeyIn };

'use strict';

// ─── "Why can nobody answer?" in words ───────────────────────────────────────
// Being offline, waiting out a rate limit, having a refused key and having no key at all used to
// end in the same two messages, one of them "add an API key" to people who had added one.

const endpoints = require('./endpoints');
const registry = require('./provider-registry');
const modelCatalog = require('./model-catalog');
const breaker = require('../routing/circuit-breaker');

// The request never left this computer: no name lookup or no route. It says nothing about the
// provider or the key, so neither is put on hold for it.
const OFFLINE = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EADDRNOTAVAIL']);
const isOffline = (/** @type {any} */ err) => OFFLINE.has(err && err.code);

/** @param {string} code @param {string} message */
const error = (code, message) => Object.assign(new Error(message), { code });

const offlineError = () => error('OFFLINE', 'No internet connection, so no provider could be reached. Check the connection, then send the message again.');

/** Is there anything at all that could answer: a key, a Claude Code login or a local model? */
const hasAnyProvider = () => endpoints.list().some((/** @type {string} */ p) => (endpoints.get(p).local ? modelCatalog.ids(p).length > 0 : registry.totalCount(p) > 0));

/** @param {number} sec */
const wait = (sec) => (sec < 90 ? `${sec} seconds` : `${Math.ceil(sec / 60)} minutes`);

/** The error for a request no provider can take right now. @returns {Error & { code: string }} */
function unavailableError() {
  const withKeys = endpoints.list().filter((/** @type {string} */ p) => {
    const ep = endpoints.get(p);
    return !ep.local && !ep.subprocess && registry.totalCount(p) > 0;
  });
  if (!withKeys.length) {
    return error('NO_PROVIDER', 'No provider is available yet. Add an API key (Groq has a free one), or start Ollama for local models.');
  }
  const names = withKeys.map((/** @type {string} */ p) => endpoints.get(p).name).join(', ');
  const circuits = breaker.stats();
  const waits = withKeys
    .map((/** @type {string} */ p) => ({ key: registry.waitMs(p), circuit: circuits[p] ? circuits[p].retryInSec * 1000 : 0 }))
    .filter((/** @type {any} */ w) => w.key !== null)
    .map((/** @type {any} */ w) => Math.max(w.key, w.circuit));
  if (!waits.length) return error('KEYS_STOPPED', `No key can be used right now (${names}): it was refused, kept failing, or reached its daily limit. Test it under Settings → API keys.`);
  const sec = Math.ceil(Math.min(...waits) / 1000);
  return error('COOLING', sec > 0
    ? `Waiting after a rate limit or an error (${names}). Try again in ${wait(sec)}, or add a key from another provider.`
    : `No model can take this message right now (${names}). Try again in a moment, or choose another model.`);
}

module.exports = { isOffline, offlineError, unavailableError, hasAnyProvider };

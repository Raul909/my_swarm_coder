'use strict';

// Slice S7: routing and providers. One test per confirmed bug id (todo until fixed).
// These tests use a fake local provider (a node:http server), never a real key.

const { bug, pending } = require('../helpers/bug');

bug('C-01', 'a provider that drops the socket mid-stream ends the call with an error', () => {
  pending('fake provider destroys the socket after one chunk; moa/llm-call.js must reject within the total timeout (llm-call.js:259-289)');
});
bug('C-02', 'ten 400 answers do not mark a key dead', () => {
  pending('record ten 400s on one key, expect it still usable (provider-registry.js:188,240,253)');
});
bug('C-03', 'a stream cut before [DONE] or finish_reason fails over instead of returning a full answer', () => {
  pending('fake provider ends the body early, expect failover (llm/stream.js:224-241)');
});
bug('C-04', 'reasoning-only output does not count as streamed content', () => {
  pending('fake provider sends only reasoning tokens, expect failover (llm/gateway.js:89,124)');
});
bug('C-05', 'the circuit breaker is consulted before an attempt', () => {
  pending('open the breaker, expect no request to the provider (circuit-breaker.js:76, routing/engine.js:125)');
});
bug('C-06', 'tokens are not spent before the per-key refusal', () => {
  pending('exhaust one key, expect the global bucket untouched (rate-limiter.js:88-123)');
});
bug('C-07', 'a 401 is not retried and a 429 cooldown is not cleared seconds later', () => {
  pending('fake provider answers 401 then 429, count requests and cooldown (provider-registry.js:211)');
});
bug('C-08', 'a 408 consumes a per-model budget and does not lock the whole provider', () => {
  pending('fake provider answers 408, expect other models still allowed (model-lockout.js:56)');
});
bug('C-09', 'there is one LLM transport, not two', () => {
  pending('moa/llm-call.js must call llm/gateway.js instead of its own transport (llm-call.js:29-167)');
});
bug('C-11', 'the mock embedder returns no vector hits', () => {
  pending('index documents with the hash embedder, query, expect empty hits (vector/embedder.js:104, store.js:215)');
});
bug('C-15', 'a fake OpenRouter key is not reported healthy', () => {
  pending('probe key health with a fake key against a fake server, expect unhealthy with a reason (providers/key-health.js:33-43)');
});
bug('V-09-vector', 'a corrupt vector store file is kept as .bad and not overwritten', () => {
  pending('seed vectors.json with "{bad", add a document, expect a .bad copy (vector/store.js:128,165)');
});
bug('V-27-registry', 'machine key files stay mode 600 after they are rewritten', () => {
  pending('write a key through provider-registry, chmod 644, write again, expect 600 (provider-registry.js:400)');
});

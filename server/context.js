'use strict';

// ─── Per-request context ─────────────────────────────────────────────────────
// Keys saved to an account belong to that account. Rather than threading a user id
// through the router, the MoA orchestrator, every agent and llm-call, the auth middleware
// opens an AsyncLocalStorage scope per request and the key registry reads it. Work that
// runs outside any request (health probes, catalog refresh) has no scope and sees every
// key, which is what a probe needs.

const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();

module.exports = {
  run: (ctx, fn) => als.run(ctx, fn),
  get: () => als.getStore() || null,
  /** undefined: no request scope · null: anonymous request · string: signed-in user id */
  owner() {
    const s = als.getStore();
    return s ? (s.owner || null) : undefined;
  },
};

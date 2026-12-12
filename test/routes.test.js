'use strict';

// Prints how many Express routes server.js has. Slice S11 checks docs/api.md against this count.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { listRoutes } = require('./helpers/list-routes');

test('routes: lists the Express routes of server.js and prints the count', async () => {
  const routes = await listRoutes();
  console.log(`# Express routes: ${routes.length}`);
  assert.ok(routes.length >= 60, `expected at least 60 routes, got ${routes.length}`);
  assert.ok(routes.includes('GET /api/ping'), 'GET /api/ping is listed');
  assert.ok(routes.some((r) => r.startsWith('POST /api/auth/')), 'the mounted account router is listed with its /api prefix');
  assert.equal(new Set(routes).size, routes.length, 'no route is listed twice');
});

'use strict';

// ─── Token usage statistics ──────────────────────────────────────────────────

const express = require('express');
const ledger = require('../usage/ledger');
const modelCatalog = require('../providers/model-catalog');
const endpoints = require('../providers/endpoints');

const router = express.Router();

// A signed-in user sees their own usage plus shared machine traffic; an anonymous local
// user sees everything (owner undefined = no filter).
const ownerFilter = (req) => (req.session ? req.session.userId : undefined);

router.get('/usage/summary', (req, res) => {
  const range = String(req.query.range || '24h');
  res.json({ success: true, ...ledger.summary({ range, owner: ownerFilter(req) }) });
});

router.get('/usage/recent', (req, res) => {
  const limit = Math.min(500, parseInt(req.query.limit, 10) || 100);
  const owner = ownerFilter(req);
  const rows = ledger.records.filter((r) => owner === undefined || !r.owner || r.owner === owner).slice(-limit).reverse();
  res.json({ success: true, records: rows });
});

/** Live feed: one SSE frame per recorded call, so the dashboard updates as work happens. */
router.get('/usage/live', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const owner = ownerFilter(req);
  const onRecord = (r) => {
    if (owner !== undefined && r.owner && r.owner !== owner) return;
    res.write(`data: ${JSON.stringify(r)}\n\n`);
  };
  ledger.on('record', onRecord);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  res.on('close', () => { ledger.off('record', onRecord); clearInterval(ping); });
});

router.post('/usage/clear', (req, res) => {
  if (!req.loopback && !req.session) return res.status(403).json({ success: false });
  ledger.clear(req.session ? req.session.userId : undefined);
  res.json({ success: true });
});

/** Context window per model, for the composer's "how full is this conversation" meter. */
router.get('/usage/context-windows', (req, res) => {
  const out = {};
  for (const p of endpoints.list()) {
    for (const m of modelCatalog.models(p)) if (m.ctx) out[`${p}::${m.id}`] = m.ctx;
  }
  res.json({ success: true, windows: out, fallback: 32768 });
});

module.exports = { router };

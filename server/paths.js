'use strict';

// ─── Where state lives ───────────────────────────────────────────────────────
// Every module used to compute its own `path.join(__dirname, '..', '.swarm', …)`, which
// pins all state to the source checkout. That is fine for `npm run dev`, and wrong for
// the desktop app: an installed bundle is read-only (and writing into a signed macOS
// .app breaks its signature). SWARM_DATA_DIR relocates everything the server writes —
// sessions, projects, settings, the usage ledger, accounts and key files — to a per-user
// directory, and leaving it unset keeps the checkout layout exactly as before.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.SWARM_DATA_DIR ? path.resolve(process.env.SWARM_DATA_DIR) : ROOT;
const STATE_DIR = path.join(DATA_DIR, '.swarm');

function ensureDir(dir, mode) {
  try { fs.mkdirSync(dir, { recursive: true, mode }); } catch (e) { /* surfaced by the first write */ }
  return dir;
}

module.exports = {
  ROOT,
  DATA_DIR,
  STATE_DIR,
  ENV_FILE: path.join(DATA_DIR, '.env'),
  KEYS_FILE: path.join(DATA_DIR, '.nim_keys'),
  state: (...parts) => path.join(STATE_DIR, ...parts),
  ensureDir,
};

'use strict';

// ─── Models, terminals and Claude Code ───────────────────────────────────────

const express = require('express');
const { WebSocketServer } = require('ws');
const terminals = require('../terminal/manager');
const agents = require('../claude/agent');
const claudeAccounts = require('../claude/accounts');
const guard = require('../auth/guard');
const registry = require('../providers/provider-registry');
const endpoints = require('../providers/endpoints');
const modelCatalog = require('../providers/model-catalog');
const lockout = require('../routing/model-lockout');
const { visibleProject } = require('../auth/visibility');
const SSEWriter = require('../sse-writer');
const { refuseKeyIn } = require('../utils/key-in-message');
const context = require('../context');

const router = express.Router();
const fail = (res, err) => res.status(err.status || 500).json({ success: false, error: err.message });
const remoteTerminal = () => process.env.SWARM_REMOTE_TERMINAL === '1';

// ── Models ───────────────────────────────────────────────────────────────────
/** Everything the model picker needs: only providers this user can reach, live models first. */
router.get('/models', (req, res) => {
  const providers = [];
  for (const p of endpoints.list()) {
    const ep = endpoints.get(p);
    const keys = registry.totalCount(p);
    if (!keys || (p === 'ollama' && !modelCatalog.ids('ollama').length)) continue;
    if (p === 'claude' && !require('../claude/cli').isAvailable()) continue;
    providers.push({
      id: p, name: ep.name, keys, usable: registry.usableCount(p), agent: ep.autoRoute === false,
      models: modelCatalog.models(p).map((m) => ({
        id: m.id, value: `${p}::${m.id}`, role: m.role, ctx: m.ctx || null, live: m.live,
        locked: lockout.isLocked(p, m.id),
      })),
    });
  }
  res.json({ success: true, providers, catalog: modelCatalog.stats() });
});

router.post('/models/refresh', async (req, res) => {
  await modelCatalog.refreshAll(registry);
  res.json({ success: true, catalog: modelCatalog.stats() });
});

// ── Terminals ────────────────────────────────────────────────────────────────
function terminalAllowed(req, res) {
  if (req.loopback || (remoteTerminal() && req.session)) return true;
  res.status(403).json({ success: false, error: 'The terminal is only available on the computer running Swarm IDE.' });
  return false;
}

// A project id the caller may not see (bug V-26) answers 404, like a missing one.
const noProject = (res) => res.status(404).json({ success: false, error: 'Project not found' });

router.get('/terminals', (req, res) => {
  if (!terminalAllowed(req, res)) return;
  res.json({ success: true, backend: terminals.available(), terminals: terminals.list(req.owner) });
});

router.post('/terminals', (req, res) => {
  if (!terminalAllowed(req, res)) return;
  const b = req.body || {};
  const project = b.projectId ? visibleProject(req, b.projectId) : null;
  if (b.projectId && !project) return noProject(res);
  try {
    const t = terminals.create({
      cwd: project ? project.folderPath : (b.cwd || null), profile: ['claude', 'claude-login'].includes(b.profile) ? b.profile : 'shell',
      cols: b.cols, rows: b.rows, owner: req.owner, resume: b.resume || null, title: b.title,
      accountDir: b.accountDir && claudeAccounts.knows(b.accountDir) ? b.accountDir : (b.profile && b.profile !== 'shell' ? claudeAccounts.defaultDir() : null),
    });
    // Resuming a session on another account: carry its transcript there first.
    if (b.resume && b.fromAccountDir && b.accountDir) claudeAccounts.migrate(b.resume, b.fromAccountDir, b.accountDir);
    res.json({ success: true, terminal: t });
  } catch (e) { fail(res, e); }
});

router.delete('/terminals/:id', (req, res) => {
  if (!terminalAllowed(req, res)) return;
  res.json({ success: terminals.kill(req.params.id, req.owner) });
});

/** WebSocket upgrade handler for /ws/terminal/:id — attach to an http.Server. */
function attachTerminalSockets(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const m = /^\/ws\/terminal\/([0-9a-f-]{36})(?:\?.*)?$/i.exec(req.url || '');
    if (!m) { socket.destroy(); return; }
    const denied = guard.upgradeDenied(req, { allowRemote: remoteTerminal() });
    if (denied) {
      socket.write(`HTTP/1.1 ${denied.code} ${denied.code === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${denied.reason}`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => terminals.attach(m[1], ws, req.owner));
  });
  return wss;
}

// ── Claude Code ──────────────────────────────────────────────────────────────
function claudeAllowed(req, res) {
  // Claude Code runs commands on this machine with the user's login: same rule as the terminal.
  if (req.loopback || req.session) return true;
  res.status(403).json({ success: false, error: 'Sign in to use Claude Code.' });
  return false;
}

router.get('/claude/status', (req, res) => res.json({ success: true, ...agents.status() }));

// ── Claude accounts (one per config dir; switch without losing the conversation) ──
router.get('/claude/accounts', async (req, res) => {
  if (!claudeAllowed(req, res)) return;
  const accounts = await claudeAccounts.listWithStatus({ fresh: req.query.fresh === '1' });
  res.json({ success: true, accounts, defaultDir: claudeAccounts.defaultDir() });
});

router.post('/claude/accounts', (req, res) => {
  if (!req.loopback) return res.status(403).json({ success: false, error: 'Add Claude accounts on the computer running Swarm IDE.' });
  try {
    const acct = claudeAccounts.add({ label: (req.body || {}).label });
    res.json({ success: true, account: acct, next: 'Sign in: open a login terminal for this account (profile "claude-login").' });
  } catch (e) { fail(res, e); }
});

router.patch('/claude/accounts', (req, res) => {
  if (!req.loopback) return res.status(403).json({ success: false });
  const { dir, label, makeDefault } = req.body || {};
  if (!dir || !claudeAccounts.knows(dir)) return res.status(404).json({ success: false, error: 'Unknown account' });
  if (label) claudeAccounts.rename(dir, label);
  if (makeDefault) claudeAccounts.setDefault(dir);
  res.json({ success: true, accounts: claudeAccounts.list(), defaultDir: claudeAccounts.defaultDir() });
});

router.delete('/claude/accounts', (req, res) => {
  if (!req.loopback) return res.status(403).json({ success: false });
  const dir = (req.body || {}).dir || req.query.dir;
  if (!dir) return res.status(400).json({ success: false });
  claudeAccounts.remove(dir);
  res.json({ success: true });
});

/** Claude Code sessions for a folder from every account — including terminal ones. */
router.get('/claude/history', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  const project = req.query.projectId ? visibleProject(req, req.query.projectId) : null;
  if (req.query.projectId && !project) return noProject(res);
  res.json({ success: true, sessions: claudeAccounts.history({ cwd: project ? project.folderPath : req.query.cwd, limit: 40 }) });
});

router.get('/claude/sessions', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  res.json({ success: true, sessions: agents.list(req.owner || undefined) });
});

router.post('/claude/sessions', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  const b = req.body || {};
  const project = b.projectId ? visibleProject(req, b.projectId) : null;
  if (b.projectId && !project) return noProject(res);
  try {
    const s = agents.create({
      cwd: project ? project.folderPath : b.cwd, projectId: project ? project.id : null,
      title: b.title, owner: req.owner, model: b.model, permissionMode: b.permissionMode, effort: b.effort,
      accountDir: b.accountDir, autoSwitch: b.autoSwitch,
      resumeSessionId: b.resumeSessionId, fromAccountDir: b.fromAccountDir,
    });
    res.json({ success: true, session: s });
  } catch (e) { fail(res, e); }
});

router.get('/claude/sessions/:id', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  const s = agents.get(req.params.id, req.owner || undefined);
  if (!s) return res.status(404).json({ success: false, error: 'Session not found' });
  res.json({ success: true, session: s, transcript: agents.transcript(s.id) });
});

router.patch('/claude/sessions/:id', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  try {
    const s = agents.update(req.params.id, req.body || {}, req.owner || undefined);
    if (!s) return res.status(404).json({ success: false, error: 'Session not found' });
    res.json({ success: true, session: s });
  } catch (e) { fail(res, e); }
});

router.delete('/claude/sessions/:id', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  res.json({ success: agents.remove(req.params.id, req.owner || undefined) });
});

router.post('/claude/sessions/:id/stop', (req, res) => {
  if (!claudeAllowed(req, res)) return;
  if (!agents.get(req.params.id, req.owner || undefined)) return res.status(404).json({ success: false, error: 'Session not found' });
  res.json({ success: agents.stop(req.params.id) });
});

/** Run one turn and stream its events as SSE. */
router.post('/claude/sessions/:id/messages', refuseKeyIn('prompt'), async (req, res) => {
  if (!claudeAllowed(req, res)) return;
  const sse = new SSEWriter(res, { frameMs: 16 });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  let finished = false;
  // A dropped connection does not stop the agent mid-edit; the turn completes and is in
  // the transcript when the panel reconnects. Stopping is an explicit action.
  res.on('close', () => { if (!finished) sse.end(); });
  const heartbeat = setInterval(() => { if (!finished) sse.send({ type: 'heartbeat' }); }, 15000);
  try {
    const { prompt, maxBudgetUsd } = req.body || {};
    const out = await agents.send(req.params.id, prompt, {
      owner: req.owner || undefined, maxBudgetUsd,
      onEvent: (ev) => sse.send({ ...ev, type: ev.type === 'error' ? 'agent_error' : ev.type }),
    });
    sse.send({ type: 'turn_done', session: out.session, stopped: !!out.stopped });
  } catch (e) {
    sse.send({ type: 'agent_error', message: e.message, status: e.status || 500 });
  } finally {
    finished = true;
    clearInterval(heartbeat);
    sse.end();
  }
});

module.exports = { router, attachTerminalSockets };

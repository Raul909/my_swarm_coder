'use strict';

// ─── Agents, skills and tools ────────────────────────────────────────────────
// The hub API: every coding agent in one conversation (server/agents/sessions.js), the
// skills they follow, and the other apps opened next to them.
//
// All of it runs programs or reads files on this computer, so it follows the terminal's
// rule: allowed from this computer, or from a signed-in session.

const express = require('express');
const sessions = require('../agents/sessions');
const custom = require('../agents/custom-store');
const skills = require('../agents/skills');
const tools = require('../agents/tools');
const { visibleProject } = require('../auth/visibility');
const SSEWriter = require('../sse-writer');
const { refuseKeyIn } = require('../utils/key-in-message');

const router = express.Router();
const fail = (res, err) => res.status(err.status || 500).json({ success: false, error: err.message });

function allowed(req, res) {
  if (req.loopback || req.session) return true;
  res.status(403).json({ success: false, error: 'Sign in to use agents, skills and tools.' });
  return false;
}

// A project id the caller may not see (bug V-26) answers 404, like a missing one.
const noProject = (res) => res.status(404).json({ success: false, error: 'Project not found' });

// ── Agents ───────────────────────────────────────────────────────────────────

router.get('/agents', async (req, res) => {
  if (!allowed(req, res)) return;
  // ?refresh=1 looks again for agents installed since the server started.
  if (req.query.refresh) require('../agents/cli-agents')._resetCaches();
  try { res.json({ success: true, agents: await sessions.catalog(), permissions: require('../agents/cli-agents').PERMISSIONS }); } catch (e) { fail(res, e); }
});

router.post('/agents/custom', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, agent: custom.add(req.body || {}) }); } catch (e) { fail(res, e); }
});

router.delete('/agents/custom/:id', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: custom.remove(req.params.id) });
});

router.get('/agents/sessions', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: true, sessions: sessions.list(req.owner || undefined, { projectId: req.query.projectId || null }) });
});

router.post('/agents/sessions', (req, res) => {
  if (!allowed(req, res)) return;
  const b = req.body || {};
  const project = b.projectId ? visibleProject(req, b.projectId) : null;
  if (b.projectId && !project) return noProject(res);
  try {
    const s = sessions.create({
      cwd: project ? project.folderPath : b.cwd, projectId: project ? project.id : null, owner: req.owner,
      agent: b.agent, model: b.model, permission: b.permission, title: b.title, skills: b.skills, seed: b.seed,
      resumeClaudeSessionId: b.resumeClaudeSessionId, fromAccountDir: b.fromAccountDir,
    });
    res.json({ success: true, session: s });
  } catch (e) { fail(res, e); }
});

router.get('/agents/sessions/:id', (req, res) => {
  if (!allowed(req, res)) return;
  const s = sessions.get(req.params.id, req.owner || undefined);
  if (!s) return res.status(404).json({ success: false, error: 'Conversation not found' });
  res.json({ success: true, session: s, transcript: sessions.transcript(s.id) });
});

router.patch('/agents/sessions/:id', (req, res) => {
  if (!allowed(req, res)) return;
  try {
    const s = sessions.update(req.params.id, req.body || {}, req.owner || undefined);
    if (!s) return res.status(404).json({ success: false, error: 'Conversation not found' });
    res.json({ success: true, session: s });
  } catch (e) { fail(res, e); }
});

router.delete('/agents/sessions/:id', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: sessions.remove(req.params.id, req.owner || undefined) });
});

router.post('/agents/sessions/:id/stop', (req, res) => {
  if (!allowed(req, res)) return;
  if (!sessions.get(req.params.id, req.owner || undefined)) return res.status(404).json({ success: false, error: 'Conversation not found' });
  res.json({ success: sessions.stop(req.params.id) });
});

/** Run one turn on the conversation's current agent and stream its events as SSE. */
router.post('/agents/sessions/:id/messages', refuseKeyIn('prompt'), async (req, res) => {
  if (!allowed(req, res)) return;
  const sse = new SSEWriter(res, { frameMs: 16 });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  let finished = false;
  // Like Claude Code: a dropped connection does not stop an agent mid-edit. The turn
  // completes and is in the transcript when the page reconnects; stopping is explicit.
  res.on('close', () => { if (!finished) sse.end(); });
  const heartbeat = setInterval(() => { if (!finished) sse.send({ type: 'heartbeat' }); }, 15000);
  try {
    const { prompt, agent } = req.body || {};
    const owner = req.owner || undefined;
    // Switching agent is part of sending: the next turn runs on the chosen agent, with
    // the conversation carried over.
    if (agent) sessions.update(req.params.id, { agent }, owner);
    const s = sessions.get(req.params.id, owner);
    if (!s) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    const skillsText = skills.instructions(s.skills, s.cwd);
    const out = await sessions.send(req.params.id, prompt, {
      owner, skillsText,
      onEvent: (ev) => sse.send({ ...ev, type: ev.type === 'error' ? 'agent_error' : ev.type }),
    });
    sse.send({ type: 'turn_done', session: out.session, stopped: !!out.stopped, error: out.error || null });
  } catch (e) {
    sse.send({ type: 'agent_error', message: e.message, status: e.status || 500 });
  } finally {
    finished = true;
    clearInterval(heartbeat);
    sse.end();
  }
});

// ── Skills ───────────────────────────────────────────────────────────────────

router.get('/skills', (req, res) => {
  if (!allowed(req, res)) return;
  const project = req.query.projectId ? visibleProject(req, req.query.projectId) : null;
  if (req.query.projectId && !project) return noProject(res);
  res.json({ success: true, skills: skills.list(project ? project.folderPath : null), folders: skills.folders() });
});

router.post('/skills', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, skill: skills.create(req.body || {}) }); } catch (e) { fail(res, e); }
});

router.post('/skills/folders', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, found: skills.addFolder((req.body || {}).folder) }); } catch (e) { fail(res, e); }
});

router.delete('/skills/folders', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: skills.removeFolder((req.body || {}).folder) });
});

router.delete('/skills/:id', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: skills.remove(req.params.id) });
});

// ── Tools ────────────────────────────────────────────────────────────────────

router.get('/tools', async (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, tools: await tools.list(), suggestions: tools.SUGGESTIONS }); } catch (e) { fail(res, e); }
});

router.post('/tools', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, tool: tools.add(req.body || {}) }); } catch (e) { fail(res, e); }
});

router.delete('/tools/:id', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: tools.remove(req.params.id) });
});

router.post('/tools/:id/start', async (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, ...(await tools.start(req.params.id)) }); } catch (e) { fail(res, e); }
});

router.post('/tools/:id/stop', (req, res) => {
  if (!allowed(req, res)) return;
  res.json({ success: tools.stop(req.params.id) });
});

module.exports = { router, stopAll: () => { sessions.stopAll(); tools.stopAll(); } };

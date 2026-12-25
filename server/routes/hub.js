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
const { visibleProject, canSee, memoryOwner } = require('../auth/visibility');
const projects = require('../projects');
const plainSessions = require('../session-manager');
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

/** The conversation a route is about, when this request may see it. Else it is answered 404, like a missing one. */
function conversation(req, res) {
  if (!allowed(req, res)) return null;
  const s = sessions.get(req.params.id);
  if (s && canSee(s, req)) return s;
  res.status(404).json({ success: false, error: 'Conversation not found' });
  return null;
}

// ── Agents ───────────────────────────────────────────────────────────────────

router.get('/agents', async (req, res) => {
  if (!allowed(req, res)) return;
  // ?refresh=1 forgets what was found before. ?quick=1 answers at once, without the versions and
  // models that each program has to be asked for.
  if (req.query.refresh) require('../agents/cli-agents')._resetCaches();
  try { res.json({ success: true, agents: await sessions.catalog({ quick: !!req.query.quick }), permissions: require('../agents/cli-agents').PERMISSIONS }); } catch (e) { fail(res, e); }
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
  res.json({ success: true, sessions: sessions.list((s) => canSee(s, req), { projectId: req.query.projectId || null }) });
});

router.post('/agents/sessions', (req, res) => {
  if (!allowed(req, res)) return;
  const b = req.body || {};
  const project = b.projectId ? visibleProject(req, b.projectId) : null;
  if (b.projectId && !project) return noProject(res);
  try {
    // A chat kept by an earlier version, opened now: it becomes a conversation like the others.
    if (b.fromChat) {
      const kept = project ? projects.getChat(project.id, String(b.fromChat)) : plainSessions.get(String(b.fromChat));
      if (!kept || (!project && !canSee(kept, req))) return res.status(404).json({ success: false, error: 'Chat not found' });
      const session = sessions.bringOver(kept, { project, owner: project ? project.owner || null : req.owner });
      return res.json({ success: true, session });
    }
    const s = sessions.create({
      cwd: project ? project.folderPath : b.cwd, projectId: project ? project.id : null, owner: req.owner,
      agent: b.agent, model: b.model, permission: b.permission, title: b.title, skills: b.skills, seed: b.seed,
      resumeClaudeSessionId: b.resumeClaudeSessionId, fromAccountDir: b.fromAccountDir,
    });
    res.json({ success: true, session: s });
  } catch (e) { fail(res, e); }
});

router.get('/agents/sessions/:id', (req, res) => {
  const s = conversation(req, res);
  if (s) res.json({ success: true, session: s, transcript: sessions.transcript(s.id) });
});

router.patch('/agents/sessions/:id', (req, res) => {
  const s = conversation(req, res);
  if (!s) return;
  const b = req.body || {};
  const project = b.projectId ? visibleProject(req, b.projectId) : null;
  if (b.projectId && !project) return noProject(res);
  try { res.json({ success: true, session: sessions.update(s.id, { ...b, project }) }); } catch (e) { fail(res, e); }
});

router.delete('/agents/sessions/:id', (req, res) => {
  const s = conversation(req, res);
  if (!s) return;
  if (s.fromChat && s.projectId) projects.deleteChat(s.projectId, s.fromChat);   // or the old chat would be back in the list
  res.json({ success: sessions.remove(s.id) });
});

router.post('/agents/sessions/:id/stop', (req, res) => {
  const s = conversation(req, res);
  if (s) res.json({ success: sessions.stop(s.id) });
});

/** An SSE response for a turn: `send` for each event, `end` once. A page that went away is ignored. */
function eventStream(res) {
  const sse = new SSEWriter(res, { frameMs: 16 });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const heartbeat = setInterval(() => sse.send({ type: 'heartbeat' }), 15000);
  const end = () => { clearInterval(heartbeat); sse.end(); };
  res.on('close', end);
  return {
    end,
    send: (ev) => sse.send({ ...ev, type: ev.type === 'error' ? 'agent_error' : ev.type }),
    /** Wait for the turn and say how it went. */
    async finish(turn) {
      try {
        const out = await turn;
        sse.send({ type: 'turn_done', session: out.session, stopped: !!out.stopped, error: out.error || null });
      } catch (e) {
        sse.send({ type: 'agent_error', message: e.message, status: e.status || 500, code: e.code });
      }
      end();
    },
  };
}

/**
 * Run one turn and stream its events as SSE. Who answers, with which model, rights and skills,
 * is part of sending: all of it applies, or nothing runs. A dropped connection does not stop the
 * turn: it completes and is in the transcript when the page is back. Stopping is explicit.
 */
router.post('/agents/sessions/:id/messages', refuseKeyIn('prompt'), (req, res) => {
  const s = conversation(req, res);
  if (!s) return;
  const { prompt, agent, model, permission, skills: chosen, fast } = req.body || {};
  const events = eventStream(res);
  events.finish((async () => {
    const now = sessions.update(s.id, { agent, model, permission, skills: chosen });
    const files = !['auto', 'moa'].includes(now.agent);   // a coding agent can open a skill's own files
    return sessions.send(s.id, prompt, {
      skillsText: skills.instructions(now.skills, now.cwd, { files }), folders: files ? skills.dirsOutside(now.skills, now.cwd) : [],
      onEvent: events.send,
      options: { fast: !!fast, memoryOwner: memoryOwner(req) },
    });
  })());
});

/** Join the turn that is running: what it has said so far, then the rest, as the route above streams it. `idle` when nothing runs. */
router.get('/agents/sessions/:id/events', (req, res) => {
  const s = conversation(req, res);
  if (!s) return;
  const events = eventStream(res);
  const turn = sessions.follow(s.id, events.send);
  if (!turn) { events.send({ type: 'idle' }); events.end(); return; }
  res.on('close', turn.leave);
  events.finish(turn.done);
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

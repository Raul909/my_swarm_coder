'use strict';

// ─── Conversations ───────────────────────────────────────────────────────────
// One conversation, anyone answers. A session can be handed from Auto to Claude Code to
// OpenCode to Multi-agent without losing context, turn by turn:
//
//   Auto, Multi-agent      → run inside the server (`runners`, set in server.js) and are given
//                            the conversation as chat messages.
//   same agent as last turn, and it can resume natively (OpenCode `-s`, Claude
//   `--resume`)            → the agent continues its own session; nothing is re-sent.
//   otherwise              → the turn starts with the conversation so far, so the new
//                            agent picks up where the previous one stopped.
//
// Claude Code turns run through the existing Claude Code machinery (server/claude), so
// they keep account switching, auto-switch on a usage limit and exact cost. Every other
// agent runs as a headless CLI turn defined in cli-agents.js. Agents work in the session's
// folder; Auto and Multi-agent can do without one.
//
// A turn belongs to its conversation, not to the page that started it. It runs to its end when
// that page goes away (a phone that locks, a closed window), and any page can join it: follow().

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('../paths');
const logger = require('../logger');
const ledger = require('../usage/ledger');
const registry = require('../providers/provider-registry');
const { readJson, writeJsonAtomic } = require('../utils/atomic-json');
const cli = require('../claude/cli');
const { start } = require('../utils/launch');
const claudeAgents = require('../claude/agent');
const defs = require('./cli-agents');
const custom = require('./custom-store');
const { fit } = require('../moa/prompt');

const MAX_CONCURRENT = 3;         // agents at work at once; Auto and Multi-agent do not count
const CONTEXT_CHARS = 12000;      // how much of the conversation a new agent is given
const TOOL_TEXT_LIMIT = 12000;
const MAX_TRANSCRIPT_EVENTS = 4000;
const MESSAGE_CHARS = 8000;       // of one earlier message, for Auto and Multi-agent
const CLAUDE_PERMISSION = { plan: 'plan', edit: 'acceptEdits', full: 'bypassPermissions' };

const SWARM = {
  auto: { name: 'Auto', resume: 'context', swarm: true },
  moa: { name: 'Multi-agent', resume: 'context', swarm: true },
};

const noFolder = () => Object.assign(new Error('Open a project folder first: agents work inside a folder.'), { status: 400, code: 'NO_FOLDER' });
const isFolder = (dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory();
const digest = (text) => (text ? crypto.createHash('sha1').update(text).digest('hex').slice(0, 12) : null);

/**
 * Keep an event for pages that join later. A run of text becomes one event; parts of a
 * Multi-agent run write at the same time, so each is matched by its task.
 */
function keep(events, ev) {
  const field = typeof ev.text === 'string' && (ev.type === 'text' || ev.type === 'thinking') ? 'text'
    : ev.type === 'moa_chunk' || ev.type === 'moa_reasoning' ? 'content' : null;
  if (field) {
    const last = events.findLast((e) => (e.taskId ?? null) === (ev.taskId ?? null));
    if (last && last.type === ev.type) { last[field] += ev[field]; return; }
  }
  events.push({ ...ev });
}

class AgentSessions {
  constructor() {
    this.dir = paths.state('agents');
    this.sessions = new Map();
    this.running = new Map();   // id → the turn at work: { agent, turn, events, watchers, proc | claudeSessionId | abort }
    this.runners = {};          // 'auto' and 'moa' → how they answer (server.js)
    this._loaded = false;
    this._quarantined = new Map();   // id → lines already copied to the .bad file
  }

  // ── Agents ──────────────────────────────────────────────────────────────────

  /** Definition for an agent id: built-in, custom, or null. Claude Code is special-cased. */
  definition(agentId) {
    if (Object.hasOwn(SWARM, agentId)) return SWARM[agentId];
    if (agentId === 'claude') return { name: 'Claude Code', resume: 'native', claude: true };
    if (defs.BUILT_IN[agentId]) return defs.BUILT_IN[agentId];
    const c = custom.get(agentId);
    return c ? defs.customDefinition(c) : null;
  }

  /** Every agent the UI can offer, with whether it is installed and ready. */
  async catalog({ quick = false } = {}) {
    const claude = {
      id: 'claude', name: 'Claude Code', installed: cli.isAvailable(), version: cli.version(),
      ready: cli.isAvailable() && registry.totalCount('claude') > 0,
      note: !cli.isAvailable() ? 'Not installed.' : registry.totalCount('claude') ? null : 'Sign in to Claude Code first (Settings → Claude accounts).',
      install: 'npm install -g @anthropic-ai/claude-code',
      models: ['default', 'sonnet', 'opus', 'haiku'], resume: 'native', site: 'https://claude.com/claude-code',
    };
    const entries = [
      ...Object.entries(defs.BUILT_IN),
      ...custom.list().map((c) => [c.id, defs.customDefinition(c)]),
    ];
    const others = entries.map(async ([id, d]) => {
      const bin = defs.which(d.bin);
      const [version, models] = bin ? await Promise.all([defs.versionOf(id, d, { quick }), defs.modelsOf(id, d, { quick })]) : [null, []];
      const keyMissing = d.needsKey && !registry.totalCount(d.needsKey);
      return {
        id, name: d.name, custom: !!d.custom && !d.extension, extension: d.extension || null, installed: !!bin, version, resume: d.resume,
        ready: !!bin && !keyMissing,
        note: !bin ? `Not installed. ${defs.installCommand(d) || `Install "${d.bin}" and make sure it is on your PATH.`}`
          : keyMissing ? `Needs a ${d.needsKey === 'gemini' ? 'Gemini' : d.needsKey} API key (Settings → API keys).` : null,
        install: defs.installCommand(d), signIn: d.signIn || null, needsKey: keyMissing ? d.needsKey : null,
        models, defaultModel: d.preferModel ? d.preferModel(models) : null, site: d.site || null,
        command: d.custom ? d.bin : undefined,
      };
    });
    return [claude, ...await Promise.all(others)];
  }

  // ── Storage ─────────────────────────────────────────────────────────────────

  _load() {
    if (this._loaded) return;
    this._loaded = true;
    try {
      // A file that does not parse is copied to sessions.json.bad and then never overwritten (V-09).
      const rows = readJson(path.join(this.dir, 'sessions.json'), []);
      for (const s of Array.isArray(rows) ? rows : []) this.sessions.set(s.id, s);
    } catch (e) {
      logger.warn('Agent sessions index unreadable', { error: e.message });
    }
  }

  _save() {
    paths.ensureDir(this.dir, 0o700);
    try {
      writeJsonAtomic(path.join(this.dir, 'sessions.json'), [...this.sessions.values()]);
    } catch (e) {
      if (e.code === 'EJSON_CORRUPT') {
        throw Object.assign(new Error('The saved agent conversations file is damaged, so nothing was written. A copy is next to it as sessions.json.bad. Move both aside to start fresh.'), { status: 500 });
      }
      throw e;
    }
  }

  _file(id) { return path.join(this.dir, `${id}.jsonl`); }

  /** Lines that could not be saved or read go to <id>.jsonl.bad instead of vanishing (V-12, V-14). */
  _quarantine(id, line) {
    const bad = `${this._file(id)}.bad`;
    let seen = this._quarantined.get(id);
    if (!seen) {
      try { seen = new Set(fs.readFileSync(bad, 'utf8').split('\n').filter(Boolean)); } catch (e) { seen = new Set(); }
      this._quarantined.set(id, seen);
    }
    if (seen.has(line)) return;
    seen.add(line);
    try { fs.appendFileSync(bad, `${line}\n`, { mode: 0o600 }); } catch (e) { logger.warn('Could not keep a bad transcript line', { id, error: e.message }); }
  }

  /** Append one event to the transcript. Returns null when saved, else the write error (the line is kept in the .bad file). */
  _append(id, ev) {
    if (!this.sessions.has(id)) return null;   // deleted while it was working: nothing of it comes back
    const line = JSON.stringify(ev);
    try {
      paths.ensureDir(this.dir, 0o700);
      fs.appendFileSync(this._file(id), `${line}\n`, { mode: 0o600 });
      return null;
    } catch (e) {
      logger.warn('Could not save a conversation event', { id, error: e.message });
      this._quarantine(id, line);
      return e;
    }
  }

  transcript(id) {
    try {
      return fs.readFileSync(this._file(id), 'utf8').split('\n').filter(Boolean).slice(-MAX_TRANSCRIPT_EVENTS)
        .map((l) => { try { return JSON.parse(l); } catch (e) { this._quarantine(id, l); return null; } }).filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  _find(id) {
    this._load();
    return this.sessions.get(id) || null;
  }

  _view(s) {
    const run = this.running.get(s.id);
    const v = { ...s, status: run ? 'running' : 'idle' };
    if (run) v.running = { turn: run.turn, agent: run.agent, startedAt: run.startedAt };
    // The Claude Code side of the conversation (account in use, its own session id for
    // "continue in a terminal"), when Claude has run here.
    const c = s.native && s.native.claude ? claudeAgents.get(s.native.claude) : null;
    if (c) v.claudeSession = { id: c.id, claudeSessionId: c.claudeSessionId, accountDir: c.accountDir, lastAccountDir: c.lastAccountDir, autoSwitch: c.autoSwitch, totals: c.totals };
    return v;
  }

  /**
   * Newest first. Who may see which one is the caller's rule: `see` (server/auth/visibility.js).
   * `projectId` 'none' lists the ones without a folder.
   */
  list(see = (_s) => true, { projectId } = {}) {
    this._load();
    return [...this.sessions.values()]
      .filter((s) => see(s) && (!projectId || (s.projectId || 'none') === projectId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => this._view(s));
  }

  get(id) {
    const s = this._find(id);
    return s ? this._view(s) : null;
  }

  create({ cwd, projectId = null, owner = null, agent = 'opencode', model = '', permission = 'edit', title = '', skills = [], seed = '', resumeClaudeSessionId = null, fromAccountDir = null }) {
    this._load();
    const def = this.definition(agent);
    const dir = cwd ? path.resolve(cwd) : null;
    if (dir ? !isFolder(dir) : !(def && def.swarm)) throw noFolder();
    if (!def) throw Object.assign(new Error(`Unknown agent "${agent}".`), { status: 400 });
    const s = {
      id: crypto.randomUUID(), cwd: dir, projectId, owner,
      title: title || (dir ? path.basename(dir) : 'Conversation'),
      agent, model: String(model || ''), permission: defs.PERMISSIONS[permission] ? permission : 'edit',
      skills: Array.isArray(skills) ? skills.map(String).slice(0, 20) : [],
      native: {},            // agent id → its own session id (OpenCode sessionID, Claude session)
      lastAgent: null,       // which agent ran the latest turn
      createdAt: Date.now(), updatedAt: Date.now(), turns: 0,
      totals: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 },
    };
    // Picking up a Claude Code session started elsewhere (a terminal): Claude resumes it
    // natively, carrying the transcript over from its account if needed.
    if (resumeClaudeSessionId) {
      const c = claudeAgents.create({
        cwd: dir, projectId, owner, title: s.title, resumeSessionId: resumeClaudeSessionId, fromAccountDir,
        permissionMode: CLAUDE_PERMISSION[s.permission] || 'acceptEdits',
      });
      s.agent = 'claude';
      s.native.claude = c.id;
      s.lastAgent = 'claude';
    }
    this.sessions.set(s.id, s);
    try { this._save(); } catch (e) { this.sessions.delete(s.id); throw e; }
    // A conversation that started as a plain chat brings its history along.
    if (seed && String(seed).trim()) this._append(s.id, { type: 'context', text: String(seed).slice(-CONTEXT_CHARS), at: Date.now() });
    return this._view(s);
  }

  /**
   * A chat from the time when chats and agent conversations were kept apart, as a conversation
   * any agent can join. The old file stays as it was; asking twice gives the same conversation.
   */
  bringOver(chat, { project = null, owner = null } = {}) {
    this._load();
    const had = [...this.sessions.values()].find((s) => s.fromChat === chat.id);
    if (had) return this._view(had);
    const said = (chat.history || []).filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content);
    const who = (m) => (m.mode === 'moa' ? 'moa' : 'auto');
    const { id } = this.create({ cwd: project && isFolder(project.folderPath) ? project.folderPath : null, projectId: project ? project.id : null, owner, agent: 'auto', title: chat.title });
    let turn = 0;
    for (const m of said) {
      if (m.role === 'user') {
        // Swarm put this in front of a message that followed an agent conversation.
        const carried = /^\[Context: the conversation so far with coding agents\]\n([\s\S]*?)\n\n\[Question\]\n([\s\S]*)$/.exec(m.content);
        if (carried && !turn) this._append(id, { type: 'context', text: carried[1], at: m.timestamp });
        this._append(id, { type: 'user_prompt', turn: ++turn, text: carried ? carried[2] : m.content, agent: who(m), at: m.timestamp });
      } else {
        turn = turn || 1;
        this._append(id, { type: 'assistant_text', turn, agent: who(m), agentName: SWARM[who(m)].name, text: m.content, provider: m.provider, model: m.model, partial: m.partial || undefined });
      }
    }
    const s = this.sessions.get(id);
    Object.assign(s, { fromChat: chat.id, turns: turn, lastAgent: said.length ? who(said[said.length - 1]) : null, createdAt: chat.createdAt || s.createdAt, updatedAt: chat.updatedAt || s.updatedAt });
    this._save();
    return this._view(s);
  }

  update(id, patch) {
    const s = this._find(id);
    if (!s) return null;
    if (patch.title != null) s.title = String(patch.title).slice(0, 120);
    // A turn is running on the current agent: refuse before anything changes (V-11).
    if (patch.agent != null && patch.agent !== s.agent && this.running.has(id)) {
      throw Object.assign(new Error('This conversation is working. Stop it or wait for it to finish before changing the agent.'), { status: 409 });
    }
    if (patch.agent != null) {
      if (!this.definition(patch.agent)) throw Object.assign(new Error(`Unknown agent "${patch.agent}".`), { status: 400 });
      s.agent = patch.agent;
    }
    if (patch.model != null) s.model = String(patch.model);
    if (defs.PERMISSIONS[patch.permission]) s.permission = patch.permission;
    // A conversation that began without a folder gets one when an agent joins. It never moves to another.
    if (patch.project && !s.cwd) { s.cwd = patch.project.folderPath; s.projectId = patch.project.id; }
    if (Array.isArray(patch.skills)) s.skills = patch.skills.map(String).slice(0, 20);
    // Which Claude account Claude Code turns use, and whether to move on by itself when
    // one hits its usage limit. Applies now if Claude has already run here, else at its
    // first turn.
    if (patch.claudeAccountDir !== undefined || patch.claudeAutoSwitch !== undefined) {
      s.claude = { ...(s.claude || {}) };
      if (patch.claudeAccountDir !== undefined) s.claude.accountDir = patch.claudeAccountDir || null;
      if (patch.claudeAutoSwitch !== undefined) s.claude.autoSwitch = !!patch.claudeAutoSwitch;
      if (s.native && s.native.claude && claudeAgents.get(s.native.claude)) {
        const p = {};
        if (patch.claudeAccountDir !== undefined) p.accountDir = patch.claudeAccountDir || null;
        if (patch.claudeAutoSwitch !== undefined) p.autoSwitch = !!patch.claudeAutoSwitch;
        claudeAgents.update(s.native.claude, p);
      }
    }
    s.updatedAt = Date.now();
    this._save();
    return this._view(s);
  }

  remove(id) {
    const s = this._find(id);
    if (!s) return false;
    this.stop(id);
    if (s.native && s.native.claude) claudeAgents.remove(s.native.claude);
    this.sessions.delete(id);
    this._save();
    fs.rm(this._file(id), { force: true }, () => {});
    return true;
  }

  /** The conversations of a project that is being removed go with it. */
  removeProject(projectId) {
    this._load();
    for (const s of [...this.sessions.values()]) if (s.projectId === projectId) this.remove(s.id);
  }

  stop(id) {
    const r = this.running.get(id);
    if (!r) return false;
    r.stopped = true;
    if (r.abort) r.abort.abort();
    else if (r.claudeSessionId) return claudeAgents.stop(r.claudeSessionId);
    else if (r.proc) cli.stop(r.proc);
    return true;
  }

  stopAll() { for (const id of this.running.keys()) this.stop(id); }

  // ── Context hand-over ───────────────────────────────────────────────────────

  /** The conversation so far, as plain text, newest kept when it is too long. */
  conversationText(id) {
    const parts = [];
    for (const ev of this.transcript(id)) {
      if (ev.type === 'context') parts.push(`[Earlier conversation]\n${ev.text}`);
      else if (ev.type === 'user_prompt') parts.push(`User: ${ev.text}`);
      else if (ev.type === 'assistant_text') parts.push(`${ev.agentName || 'Assistant'}: ${ev.text}`);
      else if (ev.type === 'tool_use') parts.push(`(${ev.agentName || 'agent'} used ${ev.name}${ev.title ? `: ${ev.title}` : ''})`);
    }
    const text = parts.join('\n\n');
    return text.length > CONTEXT_CHARS ? `…\n${text.slice(-CONTEXT_CHARS)}` : text;
  }

  /**
   * The conversation so far as chat messages, for Auto and Multi-agent: what the person asked and
   * what came back, with who did it when that was an agent, and what it used.
   */
  history(id) {
    const out = [];
    let earlier = '';
    const answer = (ev, text) => {
      const last = out[out.length - 1];
      if (last && last.role === 'assistant') last.content += `\n\n${text}`;
      else out.push({ role: 'assistant', content: SWARM[ev.agent] ? text : `[${ev.agentName || 'An agent'} did this turn]\n${text}` });
    };
    for (const ev of this.transcript(id)) {
      if (ev.type === 'context') earlier = `[Earlier conversation]\n${ev.text}\n\n`;
      else if (ev.type === 'user_prompt') { out.push({ role: 'user', content: earlier + ev.text }); earlier = ''; }
      else if (ev.type === 'assistant_text') answer(ev, ev.text);
      else if (ev.type === 'tool_use') {
        const on = ev.title || (ev.input && (ev.input.file_path || ev.input.filePath || ev.input.path || ev.input.command)) || '';
        answer(ev, `(used ${ev.name}${on ? `: ${String(on).slice(0, 160)}` : ''})`);
      }
    }
    return out.map((m) => ({ role: m.role, content: fit(m.content, MESSAGE_CHARS) }));
  }

  /** What to send: the prompt alone, or the prompt with the conversation and skills. */
  _composePrompt(s, prompt, { skillsText = '' } = {}) {
    const def = this.definition(s.agent);
    const continuing = def.resume === 'native' && s.native[s.agent] && s.lastAgent === s.agent;
    if (continuing) {
      // The agent remembers the conversation, and the skills it was given with it: only a change is news.
      if (digest(skillsText) === (s.skillsGiven || null)) return { text: prompt, carried: false };
      return { text: `${skillsText ? `[Skills to follow from now on]\n${skillsText}` : '[The skills given earlier no longer apply.]'}\n\n[Your task now]\n${prompt}`, carried: false };
    }
    const history = this.conversationText(s.id);
    const blocks = [];
    if (skillsText) blocks.push(`[Skills to follow]\n${skillsText}`);
    if (history) {
      blocks.push(`[Conversation so far, possibly with other agents. Continue from it; do not redo finished work.]\n${history}`);
    }
    if (!blocks.length) return { text: prompt, carried: false };
    return { text: `${blocks.join('\n\n')}\n\n[Your task now]\n${prompt}`, carried: !!history };
  }

  // ── Running a turn ──────────────────────────────────────────────────────────

  /**
   * Run one turn with whoever the session is set to. `onEvent` receives normalised events: text,
   * thinking, tool_use, tool_result, usage, error, handoff; from Auto and Multi-agent also route,
   * info, restart and the moa_* frames; turn_end last. Resolves with { session, stopped, error }.
   * `folders` are what a coding agent may read besides the project: where its skills keep their files.
   */
  async send(id, prompt, { onEvent = () => {}, skillsText = '', folders = [], options = {} } = {}) {
    const s = this._find(id);
    if (!s) throw Object.assign(new Error('Session not found'), { status: 404 });
    if (this.running.has(id)) throw Object.assign(new Error('This conversation is already working. Stop it or wait for it to finish.'), { status: 409 });
    if (!prompt || !String(prompt).trim()) throw Object.assign(new Error('Type something for the agent to do.'), { status: 400 });
    const def = this.definition(s.agent);
    if (!def) throw Object.assign(new Error(`Unknown agent "${s.agent}".`), { status: 400 });
    if (!def.swarm) {
      if (!s.cwd) throw noFolder();
      if ([...this.running.values()].filter((r) => !r.swarm).length >= MAX_CONCURRENT) throw Object.assign(new Error(`Already running ${MAX_CONCURRENT} agent turns. Stop one first.`), { status: 429 });
    }
    const run = { agent: s.agent, turn: s.turns + 1, startedAt: Date.now(), swarm: !!def.swarm, stopped: false, folders, events: [], watchers: new Set([onEvent]) };
    this.running.set(id, run);
    run.done = this._turn(s, def, run, String(prompt), { skillsText, options });
    return run.done;
  }

  /**
   * Join the turn that is running: `onEvent` gets all it has said so far, then each new event.
   * Returns { done, leave }, or null when nothing is running.
   */
  follow(id, onEvent) {
    const run = this.running.get(id);
    if (!run) return null;
    for (const ev of run.events) onEvent(ev);
    run.watchers.add(onEvent);
    return { done: run.done, leave: () => run.watchers.delete(onEvent) };
  }

  async _turn(s, def, run, prompt, { skillsText, options }) {
    const { id } = s;
    const { turn, startedAt: started } = run;
    const agentName = def.name;
    const tell = (ev) => {
      keep(run.events, ev);
      for (const watcher of run.watchers) {
        try { watcher(ev); } catch (e) { logger.warn('A page watching a turn failed', { error: e.message }); }
      }
    };
    // A transcript line that cannot be saved is kept in the .bad file, and the person is told once per turn (V-12).
    let writeWarned = false;
    const save = (ev) => {
      const err = this._append(id, ev);
      if (err && !writeWarned) {
        writeWarned = true;
        tell({ type: 'error', turn, agent: s.agent, message: `Could not save this conversation to disk (${err.code || err.message}). Check free disk space and permissions. Unsaved lines are kept in ${path.basename(this._file(id))}.bad.` });
      }
    };
    const history = def.swarm ? this.history(id) : null;
    const composed = def.swarm ? { text: prompt, carried: history.length > 0 } : this._composePrompt(s, prompt, { skillsText });
    if (s.lastAgent && s.lastAgent !== s.agent) {
      const ev = { type: 'handoff', turn, from: s.lastAgent, to: s.agent, carried: composed.carried };
      save(ev);
      tell(ev);
    }
    const userEvent = { type: 'user_prompt', turn, text: prompt, agent: s.agent, at: started };
    save(userEvent);
    tell(userEvent);

    let textBuf = '';
    const flush = () => {
      if (!textBuf) return;
      save({ type: 'assistant_text', turn, agent: s.agent, agentName, text: textBuf, ...by });
      textBuf = '';
    };
    const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, exact: false };
    let counted = false;
    let by = {};              // the provider and model that answer, for Auto
    let errorMsg = null;
    const handle = (ev) => {
      ev.turn = turn;
      ev.agent = s.agent;
      if (ev.type === 'init' && ev.sessionId && def.resume === 'native' && !def.claude) {
        if (s.native[s.agent] !== ev.sessionId) { s.native[s.agent] = ev.sessionId; this._save(); }
        return;   // bookkeeping, not something to show
      }
      if (ev.type === 'text') textBuf += ev.text;
      if (ev.type === 'restart') textBuf = '';   // the answer starts over: another model took it on
      if (ev.type === 'route') by = { provider: ev.provider, model: ev.model };
      if (ev.type === 'usage') {
        counted = true;
        usage.inputTokens += ev.inputTokens || 0; usage.outputTokens += ev.outputTokens || 0;
        usage.cachedTokens += ev.cachedTokens || 0; usage.reasoningTokens += ev.reasoningTokens || 0;
        usage.costUsd += ev.costUsd || 0; usage.exact = ev.exact !== false;
      }
      if (ev.type === 'error') errorMsg = ev.message;
      if (ev.type === 'tool_result' && ev.text && ev.text.length > TOOL_TEXT_LIMIT) {
        ev.text = `${ev.text.slice(0, TOOL_TEXT_LIMIT)}\n… [${ev.text.length - TOOL_TEXT_LIMIT} more characters]`;
      }
      if (ev.type === 'tool_use' || ev.type === 'tool_result' || ev.type === 'error') {
        flush();
        save({ ...ev, agentName });
      }
      tell(ev);
    };

    let out = /** @type {any} */ ({});
    let failure = null;
    try {
      if (def.swarm) {
        if (!this.runners[s.agent]) throw Object.assign(new Error(`${agentName} is not available.`), { status: 503 });
        run.abort = new AbortController();
        out = await this.runners[s.agent]({ session: s, prompt, history, skillsText, options, signal: run.abort.signal, emit: handle });
      } else if (def.claude) {
        out = await this._runClaude(s, run, composed.text, handle);
      } else {
        out = await this._runCli(s, run, def, composed.text, handle);
        if (!out.ok && !out.stopped && !errorMsg) {
          errorMsg = out.stderr || `${agentName} exited with code ${out.code}`;
          handle({ type: 'error', message: errorMsg.slice(0, 2000) });
        }
      }
    } catch (e) {
      // The turn could not run (not installed, no key, spawn failed). Leave a record of it (C-13).
      failure = e;
      errorMsg = String(e.message || e).slice(0, 2000);
      flush();
      save({ type: 'error', turn, agent: s.agent, agentName, message: errorMsg });
    } finally {
      this.running.delete(id);
      if (out.run) save({ type: 'run', turn, agent: s.agent, run: out.run });   // what each part of a Multi-agent run did
      flush();
    }
    const stopped = !!out.stopped;
    s.outcome = stopped ? 'stopped' : errorMsg ? 'failed' : 'done';   // for lists of conversations
    if (failure) {
      s.turns = turn;
      s.updatedAt = Date.now();
      this._save();
      throw failure;
    }

    if (stopped) {
      const ev = { type: 'stopped', turn };
      save(ev);
      tell(ev);
    }

    // Coding agents that do not report tokens still get an honest estimate, marked as such. Auto
    // and Multi-agent always report: when they did not, a cached or failed answer used none.
    if (!counted && !def.swarm) {
      const said = this.transcript(id).filter((e) => e.turn === turn && e.type === 'assistant_text').reduce((n, e) => n + e.text.length, 0);
      usage.inputTokens = Math.ceil(composed.text.length / 4);
      usage.outputTokens = Math.ceil(said / 4);
    }
    const end = { type: 'turn_end', turn, agent: s.agent, agentName, ...by, usage, ...out.stats, ms: Date.now() - started, at: Date.now() };
    save(end);
    tell(end);
    s.turns = turn;
    s.lastAgent = s.agent;
    if (!def.swarm) s.skillsGiven = digest(skillsText);
    s.updatedAt = Date.now();
    s.totals.inputTokens += usage.inputTokens;
    s.totals.outputTokens += usage.outputTokens;
    s.totals.costUsd = Number((s.totals.costUsd + usage.costUsd).toFixed(6));
    s.totals.durationMs += Date.now() - started;
    this._save();

    // Claude Code, Auto and Multi-agent record their own turns in the ledger; the others are recorded here.
    if (!def.claude && !def.swarm) {
      const durationMs = Date.now() - started;
      ledger.record({
        kind: 'agent', provider: s.agent, model: s.model || 'default', mode: s.permission, owner: s.owner,
        ok: !errorMsg && !stopped, error: errorMsg || undefined, exact: usage.exact,
        promptTokens: usage.inputTokens, completionTokens: usage.outputTokens, reasoningTokens: usage.reasoningTokens,
        cachedTokens: usage.cachedTokens, costUsd: usage.costUsd, durationMs, chatId: s.id,
        tps: Math.round(usage.outputTokens / Math.max(1, durationMs / 1000)),
      });
    }
    return { session: this._view(s), stopped, error: errorMsg };
  }

  _runCli(s, run, def, text, handle) {
    const bin = defs.which(def.bin);
    if (!bin) {
      return Promise.reject(Object.assign(new Error(`${def.name} is not installed. ${def.install || ''}`.trim()), { status: 503 }));
    }
    const keyFor = (provider) => { const k = registry.peekKey(provider); return k ? k.key : null; };
    if (def.needsKey && !keyFor(def.needsKey)) {
      return Promise.reject(Object.assign(new Error(`${def.name} needs a ${def.needsKey === 'gemini' ? 'Gemini' : def.needsKey} API key. Add one under Settings → API keys.`), { status: 400 }));
    }
    const args = def.args({
      prompt: text, cwd: s.cwd, model: s.model || null, permission: s.permission, folders: run.folders,
      sessionId: def.resume === 'native' && s.lastAgent === s.agent ? s.native[s.agent] : null,
    });
    const env = { ...cli.cleanEnv(undefined, def.envAllow || []), ...(def.env ? def.env({ keyFor, folders: run.folders }) : {}) };
    let proc;
    try {
      proc = start(bin, args, { cwd: s.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    } catch (e) { return Promise.reject(e); }
    run.proc = proc;

    let buf = '';
    let stderr = '';
    const line = (l) => {
      if (!l.trim()) return;
      let raw = null;
      try { raw = JSON.parse(l); } catch (e) { raw = null; }
      const events = raw && typeof raw === 'object' ? def.parse(raw) : (def.parse === defs.parseGeneric ? def.parse(l) : []);
      for (const ev of events) {
        try { handle(ev); } catch (e) { logger.warn('agent event handler threw', { error: e.message }); }
      }
    };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(line);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c) => { if (stderr.length < 16384) stderr += c; });
    return new Promise((resolve, reject) => {
      proc.on('error', (e) => reject(Object.assign(e, { status: 503 })));
      proc.on('close', (code, signal) => {
        if (buf) line(buf);
        resolve({ ok: code === 0, code, stopped: run.stopped || !!signal, stderr: stderr.trim() });
      });
    });
  }

  /** A Claude Code turn, through the Claude Code sessions (accounts, auto-switch, exact cost). */
  async _runClaude(s, run, text, handle) {
    let cid = s.native.claude;
    if (!cid || !claudeAgents.get(cid)) {
      const created = claudeAgents.create({
        cwd: s.cwd, projectId: s.projectId, owner: s.owner, title: s.title,
        model: s.model || 'default', permissionMode: CLAUDE_PERMISSION[s.permission] || 'acceptEdits',
        accountDir: (s.claude && s.claude.accountDir) || null, autoSwitch: !!(s.claude && s.claude.autoSwitch),
      });
      cid = created.id;
      s.native.claude = cid;
      this._save();
    } else {
      claudeAgents.update(cid, { model: s.model || 'default', permissionMode: CLAUDE_PERMISSION[s.permission] || 'acceptEdits' });
    }
    run.claudeSessionId = cid;
    // With partial messages on, Claude Code streams text as deltas and then repeats the
    // whole block; forward the block only when no deltas arrived for that message.
    let sawDelta = false;
    const out = await claudeAgents.send(cid, text, {
      owner: s.owner || undefined, folders: run.folders,
      onEvent: (ev) => {
        if (ev.parent) return;   // sub-agent internals stay inside Claude Code's own view
        if (ev.type === 'message_start') sawDelta = false;
        else if (ev.type === 'text') { sawDelta = true; handle({ type: 'text', text: ev.text }); }
        else if (ev.type === 'assistant_text') { if (!sawDelta) handle({ type: 'text', text: ev.text }); }
        else if (ev.type === 'thinking') handle({ type: 'thinking', text: ev.text });
        else if (ev.type === 'tool_use') handle({ type: 'tool_use', id: ev.id, name: ev.name, input: ev.input || {} });
        else if (ev.type === 'tool_result') handle({ type: 'tool_result', id: ev.toolUseId, text: ev.text || '', isError: !!ev.isError });
        else if (ev.type === 'result') {
          if (ev.usage) {
            const u = cli.ledgerUsage(ev);
            handle({ type: 'usage', inputTokens: u.promptTokens, outputTokens: u.completionTokens, cachedTokens: u.cachedTokens, costUsd: u.costUsd });
          }
          if (ev.isError && ev.result) handle({ type: 'error', message: String(ev.result).slice(0, 2000) });
        } else if (ev.type === 'error') handle({ type: 'error', message: ev.message });
        else if (ev.type === 'limit' || ev.type === 'account_switch') handle({ ...ev });
      },
    });
    return { stopped: !!out.stopped || run.stopped };
  }
}

module.exports = new AgentSessions();
module.exports.AgentSessions = AgentSessions;

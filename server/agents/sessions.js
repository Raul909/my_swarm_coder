'use strict';

// ─── Agent conversations ─────────────────────────────────────────────────────
// One conversation, any agent. A session belongs to a project folder and can be handed
// from agent to agent (Claude Code → OpenCode → Gemini CLI …) without losing context:
//
//   same agent as last turn, and it can resume natively (OpenCode `-s`, Claude
//   `--resume`)            → the agent continues its own session; nothing is re-sent.
//   otherwise              → the turn starts with the conversation so far, so the new
//                            agent picks up where the previous one stopped.
//
// Claude Code turns run through the existing Claude Code machinery (server/claude), so
// they keep account switching, auto-switch on a usage limit and exact cost. Every other
// agent runs as a headless CLI turn defined in cli-agents.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const paths = require('../paths');
const logger = require('../logger');
const ledger = require('../usage/ledger');
const registry = require('../providers/provider-registry');
const { readJson, writeJsonAtomic } = require('../utils/atomic-json');
const cli = require('../claude/cli');
const { launch } = require('../utils/launch');
const claudeAgents = require('../claude/agent');
const defs = require('./cli-agents');
const custom = require('./custom-store');

const MAX_CONCURRENT = 3;
const CONTEXT_CHARS = 12000;      // how much of the conversation a new agent is given
const TOOL_TEXT_LIMIT = 12000;
const MAX_TRANSCRIPT_EVENTS = 4000;
const CLAUDE_PERMISSION = { plan: 'plan', edit: 'acceptEdits', full: 'bypassPermissions' };

class AgentSessions {
  constructor() {
    this.dir = paths.state('agents');
    this.sessions = new Map();
    this.running = new Map();   // id → { proc, claudeSessionId, stopped }
    this._loaded = false;
    this._quarantined = new Map();   // id → lines already copied to the .bad file
  }

  // ── Agents ──────────────────────────────────────────────────────────────────

  /** Definition for an agent id: built-in, custom, or null. Claude Code is special-cased. */
  definition(agentId) {
    if (agentId === 'claude') return { name: 'Claude Code', resume: 'native', claude: true };
    if (defs.BUILT_IN[agentId]) return defs.BUILT_IN[agentId];
    const c = custom.get(agentId);
    return c ? defs.customDefinition(c) : null;
  }

  /** Every agent the UI can offer, with whether it is installed and ready. */
  async catalog() {
    const out = [];
    out.push({
      id: 'claude', name: 'Claude Code', installed: cli.isAvailable(), version: cli.version(),
      ready: cli.isAvailable() && registry.totalCount('claude') > 0,
      note: registry.totalCount('claude') ? null : 'Sign in to Claude Code first (Settings → Claude accounts).',
      models: ['default', 'sonnet', 'opus', 'haiku'], resume: 'native', site: 'https://claude.com/claude-code',
    });
    const entries = [
      ...Object.entries(defs.BUILT_IN),
      ...custom.list().map((c) => [c.id, defs.customDefinition(c)]),
    ];
    for (const [id, d] of entries) {
      const bin = defs.which(d.bin);
      const version = bin ? await defs.versionOf(id, d) : null;
      const models = bin ? await defs.modelsOf(id, d) : [];
      const keyMissing = d.needsKey && !registry.totalCount(d.needsKey);
      out.push({
        id, name: d.name, custom: !!d.custom && !d.extension, extension: d.extension || null, installed: !!bin, version, resume: d.resume,
        ready: !!bin && !keyMissing,
        note: !bin ? `Not installed. ${d.install || `Install "${d.bin}" and make sure it is on your PATH.`}`
          : keyMissing ? `Needs a ${d.needsKey === 'gemini' ? 'Gemini' : d.needsKey} API key (Settings → API keys).` : null,
        models, defaultModel: d.preferModel ? d.preferModel(models) : null, site: d.site || null,
        command: d.custom ? d.bin : undefined,
      });
    }
    return out;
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

  _owned(id, owner) {
    this._load();
    const s = this.sessions.get(id);
    if (!s || (owner !== undefined && s.owner && s.owner !== owner)) return null;
    return s;
  }

  _view(s) {
    const v = { ...s, status: this.running.has(s.id) ? 'running' : 'idle' };
    // The Claude Code side of the conversation (account in use, its own session id for
    // "continue in a terminal"), when Claude has run here.
    const c = s.native && s.native.claude ? claudeAgents.get(s.native.claude) : null;
    if (c) v.claudeSession = { id: c.id, claudeSessionId: c.claudeSessionId, accountDir: c.accountDir, lastAccountDir: c.lastAccountDir, autoSwitch: c.autoSwitch, totals: c.totals };
    return v;
  }

  list(owner, { projectId } = {}) {
    this._load();
    return [...this.sessions.values()]
      .filter((s) => owner === undefined || !s.owner || s.owner === owner)
      .filter((s) => !projectId || s.projectId === projectId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => this._view(s));
  }

  get(id, owner) {
    const s = this._owned(id, owner);
    return s ? this._view(s) : null;
  }

  create({ cwd, projectId = null, owner = null, agent = 'opencode', model = '', permission = 'edit', title = '', skills = [], seed = '', resumeClaudeSessionId = null, fromAccountDir = null }) {
    this._load();
    const dir = path.resolve(cwd || '');
    if (!cwd || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw Object.assign(new Error('Open a project folder first: agents work inside a folder.'), { status: 400 });
    }
    if (!this.definition(agent)) throw Object.assign(new Error(`Unknown agent "${agent}".`), { status: 400 });
    const s = {
      id: crypto.randomUUID(), cwd: dir, projectId, owner,
      title: title || path.basename(dir),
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

  update(id, patch, owner) {
    const s = this._owned(id, owner);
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

  remove(id, owner) {
    const s = this._owned(id, owner);
    if (!s) return false;
    this.stop(id);
    if (s.native && s.native.claude) claudeAgents.remove(s.native.claude);
    this.sessions.delete(id);
    this._save();
    fs.rm(this._file(id), { force: true }, () => {});
    return true;
  }

  stop(id) {
    const r = this.running.get(id);
    if (!r) return false;
    r.stopped = true;
    if (r.claudeSessionId) return claudeAgents.stop(r.claudeSessionId);
    cli.stop(r.proc);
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

  /** What to send: the prompt alone, or the prompt with the conversation and skills. */
  _composePrompt(s, prompt, { skillsText = '' } = {}) {
    const def = this.definition(s.agent);
    const continuing = def.resume === 'native' && s.native[s.agent] && s.lastAgent === s.agent;
    if (continuing) return { text: prompt, carried: false };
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
   * Run one turn on the session's current agent. `onEvent` receives normalised events
   * (init, text, thinking, tool_use, tool_result, usage, error, handoff). Resolves with
   * { session, stopped }.
   */
  async send(id, prompt, { onEvent = () => {}, owner, skillsText = '' } = {}) {
    const s = this._owned(id, owner);
    if (!s) throw Object.assign(new Error('Session not found'), { status: 404 });
    if (this.running.has(id)) throw Object.assign(new Error('This conversation is already working. Stop it or wait for it to finish.'), { status: 409 });
    if (this.running.size >= MAX_CONCURRENT) throw Object.assign(new Error(`Already running ${MAX_CONCURRENT} agent turns. Stop one first.`), { status: 429 });
    if (!prompt || !String(prompt).trim()) throw Object.assign(new Error('Type something for the agent to do.'), { status: 400 });
    const def = this.definition(s.agent);
    if (!def) throw Object.assign(new Error(`Unknown agent "${s.agent}".`), { status: 400 });

    const turn = s.turns + 1;
    const started = Date.now();
    const agentName = def.name;
    // A transcript line that cannot be saved is kept in the .bad file, and the person is told once per turn (V-12).
    let writeWarned = false;
    const save = (ev) => {
      const err = this._append(id, ev);
      if (err && !writeWarned) {
        writeWarned = true;
        onEvent({ type: 'error', turn, agent: s.agent, message: `Could not save this conversation to disk (${err.code || err.message}). Check free disk space and permissions. Unsaved lines are kept in ${path.basename(this._file(id))}.bad.` });
      }
    };
    const composed = this._composePrompt(s, String(prompt), { skillsText });
    if (s.lastAgent && s.lastAgent !== s.agent) {
      const ev = { type: 'handoff', turn, from: s.lastAgent, to: s.agent, carried: composed.carried };
      save(ev);
      onEvent(ev);
    }
    const userEvent = { type: 'user_prompt', turn, text: String(prompt), agent: s.agent, at: started };
    save(userEvent);
    onEvent(userEvent);

    let textBuf = '';
    const flush = () => {
      if (!textBuf) return;
      save({ type: 'assistant_text', turn, agent: s.agent, agentName, text: textBuf });
      textBuf = '';
    };
    const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, exact: false };
    let errorMsg = null;
    const handle = (ev) => {
      ev.turn = turn;
      ev.agent = s.agent;
      if (ev.type === 'init' && ev.sessionId && def.resume === 'native' && !def.claude) {
        if (s.native[s.agent] !== ev.sessionId) { s.native[s.agent] = ev.sessionId; this._save(); }
        return;   // bookkeeping, not something to show
      }
      if (ev.type === 'text') textBuf += ev.text;
      if (ev.type === 'usage') {
        usage.inputTokens += ev.inputTokens || 0; usage.outputTokens += ev.outputTokens || 0;
        usage.cachedTokens += ev.cachedTokens || 0; usage.reasoningTokens += ev.reasoningTokens || 0;
        usage.costUsd += ev.costUsd || 0; usage.exact = true;
      }
      if (ev.type === 'error') errorMsg = ev.message;
      if (ev.type === 'tool_use' || ev.type === 'tool_result' || ev.type === 'error') {
        flush();
        const stored = ev.type === 'tool_result' && ev.text && ev.text.length > TOOL_TEXT_LIMIT
          ? { ...ev, text: `${ev.text.slice(0, TOOL_TEXT_LIMIT)}\n… [${ev.text.length - TOOL_TEXT_LIMIT} more characters]` } : ev;
        save({ ...stored, agentName });
      }
      onEvent(ev);
    };

    let stopped = false;
    let failure = null;
    let model = s.model || null;
    try {
      if (def.claude) {
        const out = await this._runClaude(s, composed.text, handle, usage);
        stopped = out.stopped;
        model = out.model || model;
      } else {
        const out = await this._runCli(s, def, composed.text, handle);
        stopped = out.stopped;
        if (!out.ok && !stopped && !errorMsg) {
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
      flush();
    }
    if (failure) {
      s.turns = turn;
      s.updatedAt = Date.now();
      this._save();
      throw failure;
    }

    if (stopped) {
      const ev = { type: 'stopped', turn };
      save(ev);
      onEvent(ev);
    }

    // Agents that do not report tokens still get an honest estimate, marked as such.
    if (!usage.exact) {
      const out = this.transcript(id).filter((e) => e.turn === turn && e.type === 'assistant_text').reduce((n, e) => n + e.text.length, 0);
      usage.inputTokens = Math.ceil(composed.text.length / 4);
      usage.outputTokens = Math.ceil(out / 4);
    }
    s.turns = turn;
    s.lastAgent = s.agent;
    s.updatedAt = Date.now();
    s.totals.inputTokens += usage.inputTokens;
    s.totals.outputTokens += usage.outputTokens;
    s.totals.costUsd = Number((s.totals.costUsd + usage.costUsd).toFixed(6));
    s.totals.durationMs += Date.now() - started;
    this._save();

    // Claude Code records its own turns in the ledger; everything else is recorded here.
    if (!def.claude) {
      const durationMs = Date.now() - started;
      ledger.record({
        kind: 'agent', provider: s.agent, model: model || 'default', mode: s.permission, owner: s.owner,
        ok: !errorMsg && !stopped, error: errorMsg || undefined, exact: usage.exact,
        promptTokens: usage.inputTokens, completionTokens: usage.outputTokens, reasoningTokens: usage.reasoningTokens,
        cachedTokens: usage.cachedTokens, costUsd: usage.costUsd, durationMs, chatId: s.id,
        tps: Math.round(usage.outputTokens / Math.max(1, durationMs / 1000)),
      });
    }
    return { session: this._view(s), stopped, error: errorMsg };
  }

  _runCli(s, def, text, handle) {
    const bin = defs.which(def.bin);
    if (!bin) {
      return Promise.reject(Object.assign(new Error(`${def.name} is not installed. ${def.install || ''}`.trim()), { status: 503 }));
    }
    const keyFor = (provider) => { const k = registry.peekKey(provider); return k ? k.key : null; };
    if (def.needsKey && !keyFor(def.needsKey)) {
      return Promise.reject(Object.assign(new Error(`${def.name} needs a ${def.needsKey === 'gemini' ? 'Gemini' : def.needsKey} API key. Add one under Settings → API keys.`), { status: 400 }));
    }
    const args = def.args({
      prompt: text, cwd: s.cwd, model: s.model || null, permission: s.permission,
      sessionId: def.resume === 'native' && s.lastAgent === s.agent ? s.native[s.agent] : null,
    });
    const env = { ...cli.cleanEnv(undefined, def.envAllow || []), ...(def.env ? def.env({ keyFor }) : {}) };
    let cmd;
    try { cmd = launch(bin, args); } catch (e) { return Promise.reject(e); }
    const proc = spawn(cmd.file, cmd.args, {
      cwd: s.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });
    const run = { proc, stopped: false };
    this.running.set(s.id, run);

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
      proc.on('error', (e) => { this.running.delete(s.id); reject(Object.assign(e, { status: 503 })); });
      proc.on('close', (code, signal) => {
        if (buf) line(buf);
        resolve({ ok: code === 0, code, stopped: run.stopped || !!signal, stderr: stderr.trim() });
      });
    });
  }

  /** A Claude Code turn, through the Claude Code sessions (accounts, auto-switch, exact cost). */
  async _runClaude(s, text, handle, usage) {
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
    const run = { claudeSessionId: cid, stopped: false };
    this.running.set(s.id, run);
    let model = null;
    // With partial messages on, Claude Code streams text as deltas and then repeats the
    // whole block; forward the block only when no deltas arrived for that message.
    let sawDelta = false;
    const out = await claudeAgents.send(cid, text, {
      owner: s.owner || undefined,
      onEvent: (ev) => {
        if (ev.parent) return;   // sub-agent internals stay inside Claude Code's own view
        if (ev.type === 'message_start') { sawDelta = false; if (ev.model) model = ev.model; }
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
    return { stopped: !!out.stopped || run.stopped, model };
  }
}

module.exports = new AgentSessions();
module.exports.AgentSessions = AgentSessions;

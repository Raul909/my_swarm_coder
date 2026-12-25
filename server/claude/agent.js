'use strict';

// ─── Claude Code agent sessions ──────────────────────────────────────────────
// The "Claude Code" mode: the user's own Claude Code working inside a project folder —
// reading, editing, running commands — with every step streamed to the UI as it happens.
//
// Each turn is one headless run (`claude -p … --output-format stream-json`). Continuity
// comes from Claude Code's own session store: the first run reports a session id and
// every later turn passes `--resume <id>`, so context, compaction and history behave
// exactly as they do in the terminal — and the same session can be picked up
// interactively with `claude --resume <id>` (the UI's "Open in terminal").
//
// Headless runs cannot ask the user to approve a tool, so permissions are decided up
// front: the permission mode says what may run, and `--permission-prompts none` turns
// anything that would have prompted into a denial that is reported back, instead of a
// run that hangs forever waiting for an answer nobody can give.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const cli = require('./cli');
const paths = require('../paths');
const logger = require('../logger');
const ledger = require('../usage/ledger');
const registry = require('../providers/provider-registry');
const claudeAccounts = require('./accounts');

const PERMISSION_MODES = {
  plan: 'Plan only — read and propose, change nothing',
  acceptEdits: 'Edit files — edits allowed, risky commands denied',
  auto: 'Auto — Claude Code decides what is safe to run',
  bypassPermissions: 'Full access — everything runs without asking',
};
const MODELS = ['default', 'sonnet', 'opus', 'haiku', 'fable'];
const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const MAX_CONCURRENT = 3;
const MAX_TRANSCRIPT_EVENTS = 4000;
const TOOL_TEXT_LIMIT = 12000;

class ClaudeAgents extends EventEmitter {
  constructor() {
    super();
    this.dir = paths.state('claude');
    this.sessions = new Map();
    this.running = new Map();   // id → { proc, startedAt }
    this._loaded = false;
  }

  _load() {
    if (this._loaded) return;
    this._loaded = true;
    try {
      const file = path.join(this.dir, 'sessions.json');
      if (!fs.existsSync(file)) return;
      for (const s of JSON.parse(fs.readFileSync(file, 'utf8'))) this.sessions.set(s.id, { ...s, status: 'idle' });
    } catch (e) {
      logger.warn('Claude sessions index unreadable', { error: e.message });
    }
  }

  _saveIndex() {
    paths.ensureDir(this.dir, 0o700);
    const rows = [...this.sessions.values()].map(({ status, ...rest }) => rest);
    const file = path.join(this.dir, 'sessions.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(rows, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  _transcriptFile(id) { return path.join(this.dir, `${id}.jsonl`); }

  /** Append to the transcript. A line that cannot be saved is kept in <id>.jsonl.bad and reported to onFail (V-12). */
  _append(id, ev, onFail = () => {}) {
    if (!this.sessions.has(id)) return;   // deleted while it was working: nothing of it comes back
    paths.ensureDir(this.dir, 0o700);
    const line = JSON.stringify(ev) + '\n';
    const file = this._transcriptFile(id);
    fs.appendFile(file, line, { mode: 0o600 }, (err) => {
      if (!err) return;
      logger.warn('Could not save a Claude Code event', { id, error: err.message });
      fs.appendFile(`${file}.bad`, line, { mode: 0o600 }, () => {});
      onFail(err);
    });
  }

  status() {
    return {
      installed: cli.isAvailable(),
      version: cli.version(),
      binary: cli.claudeBin(),
      logins: registry.totalCount('claude'),
      permissionModes: PERMISSION_MODES,
      models: MODELS,
      efforts: EFFORTS,
      running: this.running.size,
      rateLimit: ledger.lastRateLimit,
      accounts: claudeAccounts.list(),
      defaultAccount: claudeAccounts.defaultDir(),
    };
  }

  list(owner) {
    this._load();
    return [...this.sessions.values()]
      .filter((s) => owner === undefined || !s.owner || s.owner === owner)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({ ...s, status: this.running.has(s.id) ? 'running' : 'idle' }));
  }

  get(id, owner) {
    this._load();
    const s = this.sessions.get(id);
    if (!s || (owner !== undefined && s.owner && s.owner !== owner)) return null;
    return { ...s, status: this.running.has(id) ? 'running' : 'idle' };
  }

  create({ cwd, projectId = null, title = '', owner = null, model = 'default', permissionMode = 'acceptEdits', effort = 'default', accountDir = null, autoSwitch = false, resumeSessionId = null, fromAccountDir = null }) {
    this._load();
    const dir = path.resolve(cwd || '');
    if (!cwd || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw Object.assign(new Error('Choose an existing project folder for Claude Code to work in.'), { status: 400 });
    }
    // Adopting a Claude Code session started elsewhere (a terminal, another tool): the
    // next turn resumes it, carrying the transcript over from its account if needed.
    const adopt = resumeSessionId && /^[0-9a-f-]{36}$/i.test(resumeSessionId) ? resumeSessionId : null;
    const s = {
      id: crypto.randomUUID(), claudeSessionId: adopt, cwd: dir, projectId, owner,
      title: title || path.basename(dir),
      model: MODELS.includes(model) ? model : 'default',
      permissionMode: PERMISSION_MODES[permissionMode] ? permissionMode : 'acceptEdits',
      effort: EFFORTS.includes(effort) ? effort : 'default',
      accountDir: accountDir && claudeAccounts.knows(accountDir) ? path.resolve(accountDir) : null,
      lastAccountDir: adopt && fromAccountDir && claudeAccounts.knows(fromAccountDir) ? path.resolve(fromAccountDir) : null,
      autoSwitch: !!autoSwitch,
      createdAt: Date.now(), updatedAt: Date.now(), turns: 0,
      totals: { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 0 },
    };
    this.sessions.set(s.id, s);
    this._saveIndex();
    return { ...s, status: 'idle' };
  }

  update(id, patch, owner) {
    const s = this.sessions.get(id);
    if (!s || (owner !== undefined && s.owner && s.owner !== owner)) return null;
    if (patch.title != null) s.title = String(patch.title).slice(0, 120);
    if (PERMISSION_MODES[patch.permissionMode]) s.permissionMode = patch.permissionMode;
    if (MODELS.includes(patch.model)) s.model = patch.model;
    if (EFFORTS.includes(patch.effort)) s.effort = patch.effort;
    if (patch.autoSwitch != null) s.autoSwitch = !!patch.autoSwitch;
    // Switching account takes effect on the next turn, which first carries the
    // transcript over so the conversation continues with its full context.
    if (patch.accountDir !== undefined) {
      if (patch.accountDir === null) s.accountDir = null;
      else if (claudeAccounts.knows(patch.accountDir)) s.accountDir = path.resolve(patch.accountDir);
      else throw Object.assign(new Error('Unknown Claude account.'), { status: 400 });
    }
    s.updatedAt = Date.now();
    this._saveIndex();
    return this.get(id);
  }

  remove(id, owner) {
    const s = this.sessions.get(id);
    if (!s || (owner !== undefined && s.owner && s.owner !== owner)) return false;
    this.stop(id);
    this.sessions.delete(id);
    this._saveIndex();
    fs.rm(this._transcriptFile(id), { force: true }, () => {});
    return true;
  }

  /** Stored events for replay, oldest first. Deltas are folded into whole blocks. */
  transcript(id) {
    try {
      const lines = fs.readFileSync(this._transcriptFile(id), 'utf8').split('\n').filter(Boolean);
      return lines.slice(-MAX_TRANSCRIPT_EVENTS).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  stop(id) {
    const r = this.running.get(id);
    if (!r) return false;
    r.stopped = true;
    cli.stop(r.proc);
    return true;
  }

  stopAll() {
    for (const id of this.running.keys()) this.stop(id);
  }

  /**
   * Run one turn. Emits normalised events through onEvent while it runs and resolves
   * with the final summary. One turn per session at a time.
   */
  async send(id, prompt, { onEvent = () => {}, owner, maxBudgetUsd, folders = [], _switched = false } = {}) {
    const s = this.sessions.get(id);
    if (!s || (owner !== undefined && s.owner && s.owner !== owner)) throw Object.assign(new Error('Session not found'), { status: 404 });
    if (this.running.has(id)) throw Object.assign(new Error('This session is already working — stop it or wait for it to finish.'), { status: 409 });
    if (this.running.size >= MAX_CONCURRENT) throw Object.assign(new Error(`Already running ${MAX_CONCURRENT} Claude Code sessions — stop one first.`), { status: 429 });
    if (!prompt || !String(prompt).trim()) throw Object.assign(new Error('Type something for Claude Code to do.'), { status: 400 });

    const args = ['-p', String(prompt), '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--permission-mode', s.permissionMode, '--permission-prompts', 'none'];
    if (s.claudeSessionId) args.push('--resume', s.claudeSessionId);
    if (s.model && s.model !== 'default') args.push('--model', s.model);
    if (s.effort && s.effort !== 'default') args.push('--effort', s.effort);
    if (maxBudgetUsd > 0) args.push('--max-budget-usd', String(maxBudgetUsd));
    for (const f of folders) args.push('--add-dir', f);   // read as well as the project: where skills keep their files

    // Which Claude login runs this turn. If the session last ran on a different account,
    // bring its transcript along first — otherwise --resume would start from nothing.
    const accountDir = s.accountDir || claudeAccounts.defaultDir();
    if (s.claudeSessionId && s.lastAccountDir && !claudeAccounts.sameDir(s.lastAccountDir, accountDir)) {
      const moved = claudeAccounts.migrate(s.claudeSessionId, s.lastAccountDir, accountDir);
      onEvent({ type: 'account_switch', from: s.lastAccountDir, to: accountDir, carried: moved.copied, reason: moved.reason || null });
      if (!moved.copied && !claudeAccounts.findTranscript(accountDir, s.claudeSessionId)) {
        // Nothing to resume from on the new account: start a fresh conversation there
        // rather than fail on an unknown session id.
        const i = args.indexOf('--resume');
        if (i >= 0) args.splice(i, 2);
      }
    }

    const turn = s.turns + 1;
    const started = Date.now();
    // One warning per turn if the transcript cannot be written (full disk, bad permissions).
    let writeWarned = false;
    const save = (ev) => this._append(id, ev, (err) => {
      if (writeWarned) return;
      writeWarned = true;
      onEvent({ type: 'error', turn, message: `Could not save this conversation to disk (${err.code || err.message}). Check free disk space and permissions. Unsaved lines are kept in ${path.basename(this._transcriptFile(id))}.bad.` });
    });
    const userEvent = { type: 'user_prompt', turn, text: String(prompt), at: started };
    save(userEvent);
    onEvent(userEvent);

    // Fold streaming deltas into whole blocks for the stored transcript, so a reload
    // replays a readable conversation rather than thousands of fragments.
    let textBuf = '';
    const flushText = () => {
      if (!textBuf) return;
      save({ type: 'assistant_text', turn, text: textBuf });
      textBuf = '';
    };
    let sawStreamedText = false;

    let limited = false;
    const { proc, done } = cli.run(args, {
      cwd: s.cwd,
      configDir: accountDir,
      onEvent: (ev) => {
        ev.turn = turn;
        if (ev.type === 'init' && ev.sessionId && !s.claudeSessionId) {
          s.claudeSessionId = ev.sessionId;
          this._saveIndex();
        }
        if (ev.type === 'rate_limit') {
          ledger.noteRateLimit(ev.info, accountDir);
          if (ev.info && ev.info.status === 'rejected') limited = true;
        }
        if (ev.type === 'result' && ev.isError && /usage limit|rate limit|limit reached|out of (?:credits|usage)/i.test(ev.result || '')) limited = true;
        if (ev.type === 'text' && !ev.parent) { sawStreamedText = true; textBuf += ev.text; }
        // With partial messages on, the complete assistant text repeats what the deltas
        // already delivered — forward it only if no deltas arrived.
        if (ev.type === 'assistant_text') {
          if (ev.parent || sawStreamedText) return;
          textBuf += ev.text;
        }
        if (ev.type === 'tool_use' || ev.type === 'tool_result' || ev.type === 'result') {
          flushText();
          const stored = ev.type === 'tool_result' && ev.text.length > TOOL_TEXT_LIMIT
            ? { ...ev, text: `${ev.text.slice(0, TOOL_TEXT_LIMIT)}\n… [${ev.text.length - TOOL_TEXT_LIMIT} more characters]` }
            : ev;
          save(stored);
        }
        if (ev.type === 'message_start') sawStreamedText = false;
        onEvent(ev);
      },
    });
    if (!proc) {
      const err = await done.catch((e) => e);
      throw Object.assign(err, { status: err.status || 503 });
    }
    this.running.set(id, { proc, startedAt: started });
    s.updatedAt = Date.now();

    let outcome;
    try {
      outcome = await done;
    } finally {
      this.running.delete(id);
      flushText();
    }
    const { result, stderr, code } = outcome;
    const stopped = !result && (outcome.signal || code === 130 || code === 143);
    s.turns = turn;
    s.updatedAt = Date.now();
    if (result) s.lastAccountDir = accountDir;
    if (!limited && !result && /usage limit|rate limit|limit reached/i.test(stderr || '')) limited = true;

    if (result) {
      const u = cli.ledgerUsage(result);
      s.totals.costUsd = Number((s.totals.costUsd + u.costUsd).toFixed(6));
      s.totals.inputTokens += result.usage.input_tokens || 0;
      s.totals.outputTokens += u.completionTokens;
      s.totals.cacheReadTokens += u.cachedTokens;
      s.totals.cacheWriteTokens += u.cacheWriteTokens;
      s.totals.durationMs += result.durationMs || (Date.now() - started);
      const models = Object.keys(result.modelUsage || {});
      ledger.record({
        kind: 'claude', provider: 'claude', model: models[0] || s.model, mode: s.permissionMode, owner: s.owner,
        ok: !result.isError, ...u, durationMs: result.durationMs, chatId: s.id,
        ttftMs: 0, tps: Math.round(u.completionTokens / Math.max(1, (result.durationApiMs || result.durationMs) / 1000)),
        error: result.isError ? result.result : undefined,
      });
    }
    this._saveIndex();

    if (!result && !stopped) {
      const msg = stderr || `Claude Code exited with code ${code}`;
      const ev = { type: 'error', turn, message: msg.slice(0, 2000) };
      save(ev);
      onEvent(ev);
    }
    if (stopped) {
      const ev = { type: 'stopped', turn };
      save(ev);
      onEvent(ev);
    }

    if (limited && !stopped) {
      const alternatives = await claudeAccounts.alternatives(accountDir);
      const ev = { type: 'limit', turn, account: accountDir, alternatives: alternatives.map((a) => ({ dir: a.dir, label: a.label, email: a.status && a.status.email })) };
      save(ev);
      onEvent(ev);
      // Optional hands-free failover: move to the next logged-in account and pick up
      // where this one stopped, with the conversation intact.
      if (s.autoSwitch && alternatives.length && !_switched) {
        s.accountDir = alternatives[0].dir;
        this._saveIndex();
        return this.send(id, 'Continue where you left off.', { onEvent, owner, maxBudgetUsd, folders, _switched: true });
      }
    }
    return { session: this.get(id), result, stopped, limited };
  }
}

const agents = new ClaudeAgents();
module.exports = agents;
module.exports.PERMISSION_MODES = PERMISSION_MODES;
module.exports.ClaudeAgents = ClaudeAgents;

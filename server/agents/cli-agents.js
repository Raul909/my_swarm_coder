'use strict';

// ─── Coding agents other than Claude Code ────────────────────────────────────
// Swarm IDE can hand a conversation to any agent CLI installed on this computer:
// OpenCode, Gemini CLI, Codex, or a command the user adds. Each definition says how to
// find the binary, how to run one headless turn, and how to read what it prints. A
// definition is data, so adding an agent needs no code.
//
// The event shapes below were captured from the CLIs on this machine on 2026-11-29:
//   OpenCode 1.18   `opencode run --format json` → step_start, text, tool_use (part.state
//                   with status/input/title/output), step_finish (part.tokens, part.cost),
//                   error. `-s <sessionID>` resumes with full context.
//   Gemini CLI 0.46 `gemini -p … -o stream-json`. Google sign-in now refuses individual
//                   accounts ("no longer supported for Gemini Code Assist for
//                   individuals"), so the CLI is given the Gemini API key saved in Swarm.
//                   The stream is parsed tolerantly (init / message / tool_use /
//                   tool_result / result), because we could not capture a signed-in run.
// Codex and custom agents are parsed as JSON lines when they print them, else as text.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const cli = require('../claude/cli');
const { launch, commandNames } = require('../utils/launch');

const PERMISSIONS = {
  plan: 'Plan only: read and propose, change nothing',
  edit: 'Edit files: edits allowed, risky commands need you',
  full: 'Full access: everything runs without asking',
};

// ── Event parsers: one stdout line → zero or more normalised events ─────────────
// Normalised events: init {sessionId, model} · text {text} · tool_use {id, name, input}
// · tool_result {id, text, isError} · usage {inputTokens, outputTokens, cachedTokens,
// costUsd} · error {message}.

function parseOpenCode(raw) {
  const out = [];
  const p = raw.part || {};
  if (raw.sessionID) out.push({ type: 'init', sessionId: raw.sessionID });
  switch (raw.type) {
    case 'text':
      if (p.text) out.push({ type: 'text', text: p.text });
      break;
    case 'reasoning':
      if (p.text) out.push({ type: 'thinking', text: p.text });
      break;
    case 'tool_use': {
      const st = p.state || {};
      out.push({ type: 'tool_use', id: p.callID || p.id, name: p.tool || 'tool', input: st.input || {}, title: st.title || '' });
      if (st.status === 'completed' || st.status === 'error') {
        out.push({ type: 'tool_result', id: p.callID || p.id, text: String(st.output || st.error || ''), isError: st.status === 'error' });
      }
      break;
    }
    case 'step_finish': {
      const t = p.tokens || {};
      out.push({
        type: 'usage', inputTokens: t.input || 0, outputTokens: t.output || 0, reasoningTokens: t.reasoning || 0,
        cachedTokens: (t.cache && t.cache.read) || 0, costUsd: p.cost || 0,
      });
      break;
    }
    case 'error': {
      const e = raw.error || {};
      out.push({ type: 'error', message: (e.data && e.data.message) || e.message || e.name || 'OpenCode reported an error' });
      break;
    }
    default:
      break;
  }
  return out;
}

function parseGemini(raw) {
  const out = [];
  const sid = raw.session_id || raw.sessionId;
  switch (raw.type) {
    case 'init':
      out.push({ type: 'init', sessionId: sid, model: raw.model });
      break;
    case 'message':
      if (raw.role !== 'user' && raw.content) out.push({ type: 'text', text: String(raw.content) });
      break;
    case 'tool_use':
      out.push({ type: 'tool_use', id: raw.tool_id, name: raw.tool_name || 'tool', input: raw.parameters || {} });
      break;
    case 'tool_result':
      out.push({ type: 'tool_result', id: raw.tool_id, text: String(raw.output ?? (raw.error && raw.error.message) ?? ''), isError: raw.status === 'error' });
      break;
    case 'error':
      out.push({ type: 'error', message: raw.message || (raw.error && raw.error.message) || 'Gemini CLI reported an error' });
      break;
    case 'result': {
      const s = raw.stats || {};
      out.push({ type: 'usage', inputTokens: s.input_tokens || s.input || 0, outputTokens: s.output_tokens || s.output || 0, cachedTokens: s.cached || 0, costUsd: 0 });
      if (raw.status === 'error' && raw.error) out.push({ type: 'error', message: raw.error.message || String(raw.error) });
      break;
    }
    default:
      if (typeof raw.text === 'string') out.push({ type: 'text', text: raw.text });
  }
  return out;
}

/** For agents whose format we do not know: JSON lines with a text-ish field, or plain text. */
function parseGeneric(raw) {
  if (typeof raw === 'string') return raw ? [{ type: 'text', text: `${raw}\n` }] : [];
  const text = raw.text || raw.content || raw.message || (raw.msg && raw.msg.text) || (raw.item && raw.item.text);
  if (raw.type === 'error') return [{ type: 'error', message: String(text || 'error') }];
  return typeof text === 'string' && text ? [{ type: 'text', text }] : [];
}

// ── Definitions ────────────────────────────────────────────────────────────────

const BUILT_IN = {
  opencode: {
    name: 'OpenCode',
    bin: 'opencode',
    site: 'https://opencode.ai',
    install: 'brew install sst/tap/opencode  (or: npm i -g opencode-ai)',
    resume: 'native',
    // Variables the CLI reads itself, on top of the base set every child gets (V-22).
    envAllow: ['OPENCODE_*'],
    // "Plan" is OpenCode's own read-only agent (V-37); the default agent can edit.
    // `--` ends the options, so a prompt that starts with a dash stays a prompt (V-30).
    args: ({ prompt, sessionId, model, permission, cwd }) => [
      'run', '--format', 'json',
      ...(permission === 'plan' ? ['--agent', 'plan'] : []),
      ...(sessionId ? ['-s', sessionId] : []),
      ...(model ? ['-m', model] : []),
      ...(permission === 'full' ? ['--auto'] : []),
      '--dir', cwd,
      '--', prompt,
    ],
    parse: parseOpenCode,
    listModels: { args: ['models'], filter: (line) => /^[\w.-]+\/[\w.:/-]+$/.test(line) },
    // OpenCode's own default can be a model that is temporarily unavailable; a free one
    // that is listed right now is a better first choice than a failure.
    preferModel: (models) => models.find((m) => /free/i.test(m)) || null,
  },
  gemini: {
    name: 'Gemini CLI',
    bin: 'gemini',
    site: 'https://github.com/google-gemini/gemini-cli',
    install: 'npm i -g @google/gemini-cli',
    resume: 'context',
    needsKey: 'gemini',
    envAllow: ['GEMINI_*'],
    // `--prompt=<text>` is one token, so a prompt that starts with a dash cannot be read as an option (V-30).
    args: ({ prompt, model, permission }) => [
      `--prompt=${prompt}`, '-o', 'stream-json',
      // Opening a project in Swarm and choosing to run Gemini there is the trust decision
      // Gemini CLI otherwise asks for interactively (headless runs cannot answer it).
      '--skip-trust',
      '--approval-mode', permission === 'plan' ? 'plan' : permission === 'full' ? 'yolo' : 'auto_edit',
      ...(model ? ['-m', model] : []),
    ],
    env: ({ keyFor }) => {
      const key = keyFor('gemini');
      return key ? { GEMINI_API_KEY: key } : {};
    },
    parse: parseGemini,
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
  },
  codex: {
    name: 'Codex CLI',
    bin: 'codex',
    site: 'https://github.com/openai/codex',
    install: 'npm i -g @openai/codex',
    resume: 'context',
    envAllow: ['CODEX_*', 'OPENAI_*'],
    args: ({ prompt, model, permission }) => [
      'exec', '--json', '--skip-git-repo-check',
      '--sandbox', permission === 'plan' ? 'read-only' : permission === 'full' ? 'danger-full-access' : 'workspace-write',
      ...(model ? ['-m', model] : []),
      '--', prompt,
    ],
    parse: parseGeneric,
  },
};

const SEARCH_DIRS = () => [
  ...(process.env.PATH || '').split(path.delimiter),
  '/opt/homebrew/bin', '/usr/local/bin',
  path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.opencode', 'bin'),
  path.join(os.homedir(), '.npm-global', 'bin'), path.join(process.env.APPDATA || '', 'npm'),
].filter(Boolean);

const _binCache = new Map();
/** Absolute path of a command, searching the usual install places a GUI app does not inherit. */
function which(name) {
  if (!name) return null;
  if (_binCache.has(name)) return _binCache.get(name);
  let found = null;
  if (path.isAbsolute(name)) found = fs.existsSync(name) ? name : null;
  else {
    const names = commandNames(name);
    outer: for (const d of SEARCH_DIRS()) {
      for (const n of names) {
        const p = path.join(d, n);
        try { if (fs.statSync(p).isFile()) { found = p; break outer; } } catch (e) { /* keep looking */ }
      }
    }
  }
  _binCache.set(name, found);
  return found;
}

function run(bin, args, timeout = 8000, allow = []) {
  return new Promise((resolve) => {
    let cmd;
    try { cmd = launch(bin, args); } catch (e) { resolve(null); return; }
    execFile(cmd.file, cmd.args, { encoding: 'utf8', timeout, env: cli.cleanEnv(undefined, allow), windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : String(stdout || '')));
  });
}

const _versions = new Map();
async function versionOf(id, def) {
  if (_versions.has(id)) return _versions.get(id);
  const bin = which(def.bin);
  const out = bin ? await run(bin, ['--version'], 8000, def.envAllow) : null;
  const v = out ? ((out.match(/\d+\.\d+\.\d+/) || [out.trim().split('\n')[0]])[0] || null) : null;
  _versions.set(id, v);
  return v;
}

const _models = new Map();   // id → { at, list }
async function modelsOf(id, def) {
  if (Array.isArray(def.models)) return def.models;
  if (!def.listModels) return [];
  const hit = _models.get(id);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  const bin = which(def.bin);
  const out = bin ? await run(bin, def.listModels.args, 20000, def.envAllow) : null;
  const list = out ? out.split('\n').map((l) => l.trim()).filter((l) => l && def.listModels.filter(l)) : [];
  _models.set(id, { at: Date.now(), list });
  return list;
}

/** A custom agent from the user's list → a definition. Its args are a template with {prompt}, {cwd}, {model}. */
function customDefinition(c) {
  const template = Array.isArray(c.args) ? c.args : String(c.args || '{prompt}').split(/\s+/).filter(Boolean);
  // Extra arguments only for a session allowed to edit (e.g. aider's --yes-always); never in plan mode.
  const editArgs = Array.isArray(c.argsEdit) ? c.argsEdit.map(String) : [];
  return {
    name: c.name,
    bin: c.command,
    custom: true,
    resume: 'context',
    // Variables this command may inherit besides the base set (V-22). Empty unless the entry names some.
    envAllow: Array.isArray(c.envAllow) ? c.envAllow.map(String) : [],
    // Function replacements, so a prompt containing "$&" or "$'" is passed through as typed.
    args: ({ prompt, cwd, model, permission }) => [...template.map((a) => a
      .replace('{prompt}', () => prompt).replace('{cwd}', () => cwd).replace('{model}', () => model || '')),
    ...(permission === 'edit' || permission === 'full' ? editArgs : [])],
    parse: parseGeneric,
    models: c.models || [],
    // From an extension: where it came from, and how to get the program.
    extension: c.extension || null,
    install: c.install || undefined,
    site: c.site || undefined,
    note: c.note || undefined,
  };
}

module.exports = {
  BUILT_IN, PERMISSIONS, which, versionOf, modelsOf, customDefinition,
  parseOpenCode, parseGemini, parseGeneric,
  _resetCaches: () => { _binCache.clear(); _versions.clear(); _models.clear(); },
};

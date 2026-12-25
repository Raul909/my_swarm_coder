'use strict';

// ─── Claude Code CLI plumbing ────────────────────────────────────────────────
// Shared by the chat adapter (Claude as a plain model) and the agent sessions (Claude
// Code doing real work in a project). Both run the user's own installed `claude` binary
// in headless mode — `claude -p … --output-format stream-json` — which is Claude Code's
// supported scripting interface, under the user's own login.
//
// The event shapes normalised below were captured from Claude Code 2.1.285 on this
// machine, not recalled: system/init, stream_event (raw API stream events, with ttft_ms
// on message_start), assistant, user (tool results), rate_limit_event and result
// (exact usage, modelUsage, total_cost_usd, permission_denials).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const logger = require('../logger');
const { launch, start, commandNames } = require('../utils/launch');

// Variables that tie a process to a parent Claude Code session. They are only present
// when the IDE server itself was launched from inside Claude Code; passing them through
// makes the child think it is nested in someone else's session.
const SESSION_LINKAGE = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT',
];

// Only a find is remembered, so Claude Code installed while Swarm runs is found on the next look.
let _bin = null;
function claudeBin() {
  if (_bin) return _bin;
  const candidates = [
    process.env.CLAUDE_BIN,
    ...commandNames('claude').map((n) => path.join(__dirname, '..', '..', 'node_modules', '.bin', n)),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return (_bin = c);
  // Resolve from PATH plus the usual install locations, which a GUI-launched app (the
  // desktop build) does not inherit from the user's shell profile.
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.claude', 'local'), path.join(process.env.APPDATA || '', 'npm')];
  const dirs = [...(process.env.PATH || '').split(path.delimiter), ...extra].filter(Boolean);
  const names = commandNames('claude');
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      try { if (fs.statSync(p).isFile()) return (_bin = p); } catch (e) { /* keep looking */ }
    }
  }
  return null;
}

let _version;
function version() {
  if (_version !== undefined) return _version;
  const bin = claudeBin();
  if (!bin) return null;
  try {
    const cmd = launch(bin, ['--version']);
    const out = execFileSync(cmd.file, cmd.args, { encoding: 'utf8', timeout: 8000, env: cleanEnv(undefined, CLAUDE_ENV) });
    _version = (out.match(/\d+\.\d+\.\d+/) || [out.trim()])[0];
  } catch (e) {
    _version = null;
  }
  return _version;
}

function isAvailable() { return !!version(); }

// What every child process may inherit (V-22). Anything else in the server's environment,
// such as an API key exported in the shell that started it, stays with the server. An
// entry ending in * is a prefix. Agents add their own variables through `allow`.
const BASE_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_*', 'TERM', 'COLORTERM', 'TMPDIR', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
  'TEMP', 'TMP', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
];
// Claude Code's own variables: its config dir, login switches, and the API settings it reads.
const CLAUDE_ENV = ['CLAUDE_*', 'ANTHROPIC_*'];

/** Copy of `env` with only the allowlisted names (BASE_ENV plus `allow`). Never modifies `env`. */
function pickEnv(env, allow = []) {
  const fold = process.platform === 'win32' ? (s) => s.toUpperCase() : (s) => s;
  const exact = new Set();
  const prefixes = [];
  for (const a of [...BASE_ENV, ...allow]) {
    if (a.endsWith('*')) prefixes.push(fold(a.slice(0, -1)));
    else exact.add(fold(a));
  }
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const name = fold(k);
    if (v !== undefined && (exact.has(name) || prefixes.some((p) => name.startsWith(p)))) out[k] = v;
  }
  return out;
}

/**
 * The server's environment, minus the variables that tie a child to a parent Claude Code
 * session, with a usable PATH. Complete: it is only for the user's own interactive terminal.
 * Programs the server starts on its own use cleanEnv.
 */
function userEnv(configDir) {
  const env = { ...process.env };
  for (const k of SESSION_LINKAGE) delete env[k];
  // Each Claude account is a config dir. The default (~/.claude) is selected by leaving
  // CLAUDE_CONFIG_DIR unset — including when the server itself was started with one.
  if (configDir) {
    const home = path.join(require('os').homedir(), '.claude');
    if (path.resolve(configDir) === path.resolve(home)) delete env.CLAUDE_CONFIG_DIR;
    else env.CLAUDE_CONFIG_DIR = path.resolve(configDir);
  }
  // GUI launches start with a minimal PATH; Claude Code's own tools (git, rg, node) need
  // the usual locations.
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  if (process.platform !== 'win32') {
    const have = new Set((env.PATH || '').split(':'));
    env.PATH = [...(env.PATH ? env.PATH.split(':') : []), ...extra.filter((d) => !have.has(d))].join(':');
  }
  return env;
}

/**
 * Environment for a program the server starts: userEnv narrowed to the allowlist plus `allow`.
 * With a configDir (a Claude account), CLAUDE_CONFIG_DIR is kept whatever `allow` says: userEnv
 * has already unset it for the default account and set it for every other one.
 */
function cleanEnv(configDir, allow = []) {
  return pickEnv(userEnv(configDir), configDir ? [...allow, 'CLAUDE_CONFIG_DIR'] : allow);
}

/** Text out of a tool_result content field (string, or a list of blocks). */
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

/** One stream-json line → zero or more normalised events. */
function normalize(raw) {
  const out = [];
  const parent = raw.parent_tool_use_id || null;
  switch (raw.type) {
    case 'system':
      if (raw.subtype === 'init') {
        out.push({
          type: 'init', sessionId: raw.session_id, model: raw.model, cwd: raw.cwd,
          tools: raw.tools || [], permissionMode: raw.permissionMode, version: raw.claude_code_version || null,
        });
      } else if (raw.subtype === 'status' && raw.status) {
        out.push({ type: 'status', status: raw.status });
      }
      break;
    case 'stream_event': {
      const ev = raw.event || {};
      if (ev.type === 'message_start') {
        out.push({ type: 'message_start', parent, model: ev.message?.model, ttftMs: raw.ttft_ms || null, usage: ev.message?.usage || null });
      } else if (ev.type === 'content_block_start') {
        const b = ev.content_block || {};
        out.push({ type: 'block_start', parent, index: ev.index, kind: b.type, tool: b.type === 'tool_use' ? { id: b.id, name: b.name } : null });
      } else if (ev.type === 'content_block_delta') {
        const d = ev.delta || {};
        if (d.type === 'text_delta' && d.text) out.push({ type: 'text', parent, text: d.text });
        else if (d.type === 'thinking_delta' && d.thinking) out.push({ type: 'thinking', parent, text: d.thinking });
        else if (d.type === 'input_json_delta') out.push({ type: 'tool_input_delta', parent, index: ev.index, partial: d.partial_json || '' });
      } else if (ev.type === 'message_delta') {
        out.push({ type: 'message_delta', parent, stopReason: ev.delta?.stop_reason || null, usage: ev.usage || null });
      }
      break;
    }
    case 'assistant':
      for (const b of raw.message?.content || []) {
        if (b.type === 'tool_use') out.push({ type: 'tool_use', parent, id: b.id, name: b.name, input: b.input || {} });
        else if (b.type === 'text' && b.text) out.push({ type: 'assistant_text', parent, text: b.text, messageId: raw.message.id });
      }
      break;
    case 'user':
      for (const b of (Array.isArray(raw.message?.content) ? raw.message.content : [])) {
        if (b.type === 'tool_result') {
          out.push({
            type: 'tool_result', parent, toolUseId: b.tool_use_id, isError: !!b.is_error,
            text: toolResultText(b.content),
          });
        }
      }
      break;
    case 'rate_limit_event':
      out.push({ type: 'rate_limit', info: raw.rate_limit_info || null });
      break;
    case 'result':
      out.push({
        type: 'result', subtype: raw.subtype, isError: !!raw.is_error, result: raw.result || '',
        sessionId: raw.session_id, costUsd: raw.total_cost_usd || 0, usage: raw.usage || {},
        modelUsage: raw.modelUsage || {}, durationMs: raw.duration_ms || 0, durationApiMs: raw.duration_api_ms || 0,
        numTurns: raw.num_turns || 0, stopReason: raw.stop_reason || null,
        permissionDenials: (raw.permission_denials || []).map((d) => ({ tool: d.tool_name, input: d.tool_input })),
      });
      break;
    default:
      break;
  }
  return out;
}

/** Map a result event's usage to ledger fields. Cache reads/writes are real input the model processed. */
function ledgerUsage(result) {
  const u = result.usage || {};
  const input = u.input_tokens || 0;
  const cacheRead = u.cache_read_input_tokens || 0;
  const cacheWrite = u.cache_creation_input_tokens || 0;
  return {
    promptTokens: input + cacheRead + cacheWrite,
    completionTokens: u.output_tokens || 0,
    reasoningTokens: u.output_tokens_details?.thinking_tokens || 0,
    cachedTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd: result.costUsd || 0,
    exact: true,
  };
}

/**
 * Spawn `claude` with stream-json output and feed each normalised event to onEvent.
 * Returns { proc, done } where done resolves with { result, stderr, code, signal }.
 * The child runs in its own process group so stop() takes its tool subprocesses with it.
 */
function run(args, { cwd, configDir, onEvent = () => {}, onRaw } = {}) {
  const bin = claudeBin();
  if (!bin) {
    const err = new Error('Claude Code is not installed. Install it from https://claude.com/claude-code, then reopen this panel.');
    err.code = 'CLAUDE_MISSING';
    return { proc: null, done: Promise.reject(err) };
  }
  let proc;
  try {
    proc = start(bin, args, {
      cwd: cwd || process.cwd(),
      env: cleanEnv(configDir, CLAUDE_ENV),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (e) { return { proc: null, done: Promise.reject(e) }; }
  let buf = '';
  let stderr = '';
  let result = null;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let raw;
      try { raw = JSON.parse(line); } catch (e) { continue; }
      if (onRaw) onRaw(raw);
      for (const ev of normalize(raw)) {
        if (ev.type === 'result') result = ev;
        try { onEvent(ev); } catch (e) { logger.warn('claude event handler threw', { error: e.message }); }
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (c) => { if (stderr.length < 16384) stderr += c; });
  const done = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code, signal) => resolve({ result, stderr: stderr.trim(), code, signal }));
  });
  return { proc, done };
}

/** Stop a run: interrupt first (Claude Code finishes the turn cleanly), then escalate. */
function stop(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode) return;
  const kill = (sig) => {
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
      else process.kill(-proc.pid, sig);
    } catch (e) {
      try { proc.kill(sig); } catch (e2) { /* already gone */ }
    }
  };
  kill('SIGINT');
  const t1 = setTimeout(() => kill('SIGTERM'), 2500);
  const t2 = setTimeout(() => kill('SIGKILL'), 6000);
  t1.unref(); t2.unref();
  proc.once('close', () => { clearTimeout(t1); clearTimeout(t2); });
}

module.exports = { claudeBin, version, isAvailable, cleanEnv, userEnv, pickEnv, CLAUDE_ENV, normalize, ledgerUsage, run, stop, toolResultText, SESSION_LINKAGE };

'use strict';

// Slice S4: agents, terminals, code runner. One test per confirmed bug id.
// No real coding agent is ever started: each test puts a small Node script named like the
// CLI (opencode, claude) first on PATH. The scripts print argv and environment NAMES, never
// values. State goes to a temp HOME and data dir that are set before any server module loads.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const { fixed } = require('../helpers/bug');
const { src, sleep } = require('../helpers/files');

const REPO = path.resolve(__dirname, '..', '..');
// A computed path, so the strict type check does not pull server/** in through these requires
// (those files join the check slice by slice, see tsconfig.json).
/** @param {string} rel @returns {any} */
const load = (rel) => require(path.join(REPO, rel));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-s4-'));
const BIN = path.join(ROOT, 'bin');
const PROJECT = path.join(ROOT, 'project');
for (const d of ['home', 'data', 'bin', 'project']) fs.mkdirSync(path.join(ROOT, d));
process.env.HOME = path.join(ROOT, 'home');
process.env.SWARM_DATA_DIR = path.join(ROOT, 'data');
process.env.PATH = BIN + path.delimiter + (process.env.PATH || '');
// A variable the children must not see. Only its name is ever printed or compared.
process.env.SWARM_TEST_LEAK_NAME = 'not-a-real-secret';
process.env.ANTHROPIC_TEST_ONLY_NAME = 'not-a-real-secret';
process.env.OPENCODE_TEST_ONLY_NAME = 'not-a-real-secret';

/** Put a fake CLI first on PATH. @param {string} name @param {string} body node source @param {number} [mode] */
function fakeCli(name, body, mode = 0o755) {
  const file = path.join(BIN, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode });
  fs.chmodSync(file, mode);   // the mode of writeFileSync only applies to a new file
  load('server/agents/cli-agents')._resetCaches();
  return file;
}

// A fake `claude` for the Claude Code panel: one init line and one result line.
const CLAUDE_FAKE = fakeCli('claude', `
const id = '11111111-1111-1111-1111-111111111111';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, model: 'fake', cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: id, total_cost_usd: 0, usage: {}, num_turns: 1 }));
`);
process.env.CLAUDE_BIN = CLAUDE_FAKE;
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });

/** Fake `opencode` printing one text event with its argv and environment names. */
function fakeOpencodeEcho() {
  fakeCli('opencode', `
console.log(JSON.stringify({ type: 'text', sessionID: 'fake-session', part: { text: JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) }) } }));
`);
}

function newSessions() {
  const { AgentSessions } = load('server/agents/sessions');
  const a = new AgentSessions();
  a.dir = fs.mkdtempSync(path.join(ROOT, 'sessions-'));
  return a;
}

/** Run one turn and collect what the browser would see. @param {any} sessions @param {string} id @param {string} prompt */
async function runTurn(sessions, id, prompt) {
  /** @type {any[]} */
  const events = [];
  const out = await sessions.send(id, prompt, { onEvent: (/** @type {any} */ e) => events.push(e) });
  const echoed = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
  return { events, out, echoed };
}

/** @param {() => any} fn @param {number} [ms] */
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(25); }
  return false;
}

fixed('V-09-sessions', 'a corrupt agent sessions file is kept as .bad and not overwritten', () => {
  const a = newSessions();
  const file = path.join(a.dir, 'sessions.json');
  fs.writeFileSync(file, '{bad');
  assert.throws(() => a.create({ cwd: PROJECT, agent: 'opencode' }), /damaged/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad', 'the damaged file was overwritten');
  assert.equal(fs.readFileSync(`${file}.bad`, 'utf8'), '{bad', 'no .bad copy of the damaged file');
  assert.equal(a.list().length, 0, 'a session that was never saved is still listed');
});

fixed('V-11', 'changing the agent of a running session is refused and the agent stays unchanged', async () => {
  fakeCli('opencode', 'setTimeout(() => {}, 30000);');
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  const turn = a.send(s.id, 'work').catch((/** @type {any} */ e) => e);
  assert.ok(await until(() => a.running.has(s.id)), 'the fake agent never started');
  assert.throws(() => a.update(s.id, { agent: 'gemini' }), (/** @type {any} */ e) => e.status === 409);
  assert.equal(a.get(s.id).agent, 'opencode');
  a.update(s.id, { title: 'renamed' });   // other changes are still allowed
  a.stop(s.id);
  await turn;
  assert.equal(a.update(s.id, { agent: 'gemini' }).agent, 'gemini', 'the switch works once the turn is over');
});

fixed('V-12', 'a failed transcript write is reported, not lost silently', async () => {
  // Agent sessions: the transcript path is a folder, so every append fails (like a full disk).
  fakeOpencodeEcho();
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  fs.mkdirSync(a._file(s.id));
  const { events } = await runTurn(a, s.id, 'hello');
  const warned = events.filter((e) => e.type === 'error' && /Could not save/.test(e.message));
  assert.equal(warned.length, 1, 'expected one save warning per turn');
  assert.match(fs.readFileSync(`${a._file(s.id)}.bad`, 'utf8'), /"user_prompt"/, 'the unsaved line is not kept');

  // Claude Code panel: same failure, same report.
  const claude = load('server/claude/agent');
  claude.dir = fs.mkdtempSync(path.join(ROOT, 'claude-'));
  const c = claude.create({ cwd: PROJECT });
  fs.mkdirSync(claude._transcriptFile(c.id));
  /** @type {any[]} */
  const seen = [];
  await claude.send(c.id, 'hello', { onEvent: (/** @type {any} */ e) => seen.push(e) });
  assert.ok(await until(() => seen.some((/** @type {any} */ e) => e.type === 'error' && /Could not save/.test(e.message))), 'no error event for the Claude Code transcript');
  assert.ok(await until(() => fs.existsSync(`${claude._transcriptFile(c.id)}.bad`)), 'no .bad file for the Claude Code transcript');
});

fixed('V-13', 'a terminal with a running child is not reaped as idle', async () => {
  const { TerminalManager } = load('server/terminal/manager');
  const mgr = new TerminalManager();
  /** @param {string} script */
  const spawnShell = (script) => spawn('/bin/sh', ['-c', script], { stdio: 'ignore', detached: true });
  const busy = spawnShell('sleep 30; true');   // a shell with a program running in it
  const idle = spawnShell('exec sleep 30');    // nothing running below it
  /** @param {string} id @param {import('node:child_process').ChildProcess} p */
  const add = (id, p) => mgr.terms.set(id, {
    id, proc: { pid: p.pid, kill: () => { try { process.kill(-(p.pid || 0), 'SIGKILL'); } catch { /* gone */ } } },
    clients: new Set(), lastViewerAt: 0, exited: false,
  });
  try {
    add('busy', busy); add('idle', idle);
    const { hasChildProcess } = load('server/terminal/manager');
    assert.ok(await until(() => hasChildProcess(busy.pid)), 'the test shell never started its child');
    mgr.reapIdle(Date.now());
    assert.ok(mgr.terms.has('busy'), 'a terminal with a running child was reaped');
    assert.ok(!mgr.terms.has('idle'), 'an idle shell with no child was kept');
  } finally {
    for (const p of [busy, idle]) { try { process.kill(-(p.pid || 0), 'SIGKILL'); } catch { /* gone */ } }
  }
});

fixed('V-14', 'a transcript line that cannot be saved goes to a .bad file', () => {
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  const file = a._file(s.id);
  const half = '{"type":"user_prompt","turn":1,"te';
  fs.writeFileSync(file, `${JSON.stringify({ type: 'context', text: 'one' })}\n${half}\n${JSON.stringify({ type: 'context', text: 'two' })}\n`);
  assert.equal(a.transcript(s.id).length, 2, 'the readable lines are still returned');
  a.transcript(s.id);   // reading twice must not copy the line twice
  assert.equal(fs.readFileSync(`${file}.bad`, 'utf8'), `${half}\n`);
});

fixed('V-22', 'child processes get only an allowlisted environment', async () => {
  assert.ok(!/env:\s*process\.env|\.\.\.process\.env/.test(src('server/code-executor.js')),
    'code-executor.js passes the whole environment to the child');
  /** @param {string} text */
  const names = (text) => new Set(JSON.parse(text));

  // The code runner.
  const { execute } = load('server/code-executor');
  const r = await execute('javascript', 'console.log(JSON.stringify(Object.keys(process.env)))');
  assert.equal(r.ok, true, r.error || 'run failed');
  const run = names(r.stdout.trim());
  assert.ok(run.has('PATH') && run.has('SWARM_OUTDIR'));
  for (const leaked of ['SWARM_TEST_LEAK_NAME', 'ANTHROPIC_TEST_ONLY_NAME', 'OPENCODE_TEST_ONLY_NAME']) assert.ok(!run.has(leaked), `code runner passed ${leaked}`);

  // A CLI agent turn: its own variables and the base set, nothing else.
  fakeOpencodeEcho();
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  const { echoed } = await runTurn(a, s.id, 'show env');
  const agent = names(JSON.stringify(JSON.parse(echoed).env));
  assert.ok(agent.has('PATH') && agent.has('HOME'));
  assert.ok(agent.has('OPENCODE_TEST_ONLY_NAME'), 'the agent lost its own variable');
  for (const leaked of ['SWARM_TEST_LEAK_NAME', 'ANTHROPIC_TEST_ONLY_NAME']) assert.ok(!agent.has(leaked), `agent turn passed ${leaked}`);

  // Claude Code gets its own ANTHROPIC_ and CLAUDE_ variables, and still nothing else.
  const cli = load('server/claude/cli');
  const claudeEnv = cli.cleanEnv(undefined, cli.CLAUDE_ENV);
  assert.ok('ANTHROPIC_TEST_ONLY_NAME' in claudeEnv && !('SWARM_TEST_LEAK_NAME' in claudeEnv));
});

fixed('V-23', 'a timed-out run kills its whole process group', async () => {
  const pidFile = path.join(ROOT, 'grandchild.pid');
  const code = `
const fs = require('fs');
const { spawn } = require('child_process');
const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
setInterval(() => {}, 1000);
`;
  const { execute } = load('server/code-executor');
  let pid = 0;
  try {
    const r = await execute('javascript', code, { timeoutMs: 1500 });
    assert.match(String(r.error), /Timed out/);
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0, 'the code never started its child');
    const gone = await until(() => { try { process.kill(pid, 0); return false; } catch (e) { return /** @type {any} */ (e).code === 'ESRCH'; } }, 3000);
    assert.ok(gone, `grandchild ${pid} is still running after the timeout`);
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

fixed('V-30', 'a prompt that starts with a dash is passed after -- to the CLI agent', async () => {
  assert.match(src('server/agents/cli-agents.js'), /'--'/, 'cli-agents.js never inserts --');
  const prompt = '--dir /etc -rf';

  // Through a real spawn: the prompt is the last argument and `--` is right before it.
  fakeOpencodeEcho();
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  const { echoed } = await runTurn(a, s.id, prompt);
  const { argv } = JSON.parse(echoed);
  assert.deepEqual(argv.slice(-2), ['--', prompt]);

  // Every built-in agent: the prompt is never a bare option-position argument.
  const defs = load('server/agents/cli-agents');
  for (const [id, def] of Object.entries(defs.BUILT_IN)) {
    const args = def.args({ prompt, cwd: PROJECT, model: null, permission: 'edit', sessionId: null });
    const at = args.indexOf(prompt);
    if (at >= 0) assert.equal(args[at - 1], '--', `${id}: prompt not preceded by --`);
    else assert.ok(args.includes(`--prompt=${prompt}`), `${id}: prompt missing or loose`);
  }
});

fixed('V-37-cli', 'OpenCode in plan mode runs with read-only flags, not the same command as edit', () => {
  const defs = load('server/agents/cli-agents');
  const argvFor = (/** @type {string} */ permission) => defs.BUILT_IN.opencode.args({ prompt: 'p', cwd: PROJECT, model: null, permission, sessionId: null });
  const plan = argvFor('plan');
  assert.notDeepEqual(plan, argvFor('edit'));
  const i = plan.indexOf('--agent');
  assert.ok(i >= 0 && plan[i + 1] === 'plan', 'plan mode does not select OpenCode\'s read-only plan agent');
  assert.ok(!argvFor('edit').includes('--agent'));
  assert.ok(!plan.includes('--auto'));
});

fixed('C-13', 'a failed turn leaves a record in the session', async () => {
  // The turn cannot start: the fake binary is not executable.
  fakeCli('opencode', 'console.log("never runs");', 0o644);
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  await assert.rejects(a.send(s.id, 'try this'), (/** @type {any} */ e) => e.status === 503);
  const failed = a.transcript(s.id).filter((/** @type {any} */ e) => e.type === 'error');
  assert.equal(failed.length, 1, 'no error record in the transcript');
  assert.equal(failed[0].turn, 1);
  assert.equal(a.get(s.id).turns, 1, 'the turn counter did not move');
  assert.equal(a.get(s.id).status, 'idle');

  // The turn runs and the agent fails: recorded too.
  fakeCli('opencode', 'process.stderr.write("boom"); process.exit(3);');
  const second = await runTurn(a, s.id, 'and again');
  assert.equal(second.out.error, 'boom');
  assert.ok(a.transcript(s.id).some((/** @type {any} */ e) => e.type === 'error' && e.turn === 2 && e.message === 'boom'));
});

// Not a bug id from the plan table: lens finding run-and-break-10.
test('terminal input: a missing folder is refused with 400 and the size is clamped', () => {
  const { TerminalManager, clampSize } = load('server/terminal/manager');
  assert.throws(() => new TerminalManager().create({ cwd: path.join(ROOT, 'nope') }), (/** @type {any} */ e) => e.status === 400);
  assert.deepEqual(clampSize(-1, 99999999), { cols: 20, rows: 200 });
  assert.deepEqual(clampSize(99999, 1), { cols: 500, rows: 5 });
  assert.deepEqual(clampSize(100, 30), { cols: 100, rows: 30 });
});

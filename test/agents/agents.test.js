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
test('a conversation deleted while it works leaves nothing of it on disk', async () => {
  const sessions = newSessions();
  // An agent that needs a moment to stop: its last words come after the conversation is gone.
  sessions.runners.auto = (/** @type {any} */ { signal, emit }) => new Promise((resolve) => {
    emit({ type: 'text', text: 'Something private' });
    signal.addEventListener('abort', () => setTimeout(() => resolve({ stopped: true }), 100));
  });
  const { id } = sessions.create({ agent: 'auto' });
  const turn = runTurn(sessions, id, 'A private question');
  sessions.remove(id);
  await turn;
  assert.deepEqual(fs.readdirSync(sessions.dir), ['sessions.json']);
});

test('the agent list is quick when asked, and finds an agent installed while Swarm runs', async () => {
  const { which } = load('server/agents/cli-agents');
  const a = newSessions();
  const agent = async (/** @type {any} */ o) => (await a.catalog(o)).find((/** @type {any} */ x) => x.id === 'opencode');
  // Slow to answer, as real agents are: the quick list must not wait for it.
  fakeCli('opencode', "setTimeout(() => console.log(process.argv[2] === 'models' ? 'acme/free-model' : '1.2.3'), 700);");
  const before = Date.now();
  const quick = await agent({ quick: true });
  assert.ok(Date.now() - before < 500, 'the quick list waited for the program');
  assert.deepEqual([quick.installed, quick.ready, quick.version, quick.models], [true, true, null, []]);
  const full = await agent({});
  assert.deepEqual([full.version, full.models, full.defaultModel], ['1.2.3', ['acme/free-model'], 'acme/free-model']);

  assert.equal(which('made-up-agent'), null);
  fakeCli('made-up-agent-2', '');   // clears the caches, as a restart does
  assert.equal(which('made-up-agent'), null);
  fs.writeFileSync(path.join(BIN, 'made-up-agent'), '', { mode: 0o755 });
  assert.equal(which('made-up-agent'), path.join(BIN, 'made-up-agent'), 'found without "Detect again"');
});

test('Codex: what it does, says and uses is read from its events', () => {
  const { BUILT_IN } = load('server/agents/cli-agents');
  const item = (/** @type {string} */ when, /** @type {object} */ it) => ({ type: `item.${when}`, item: it });
  const evs = [
    { type: 'thread.started', thread_id: 't1' }, { type: 'turn.started' },
    item('completed', { id: 'i0', type: 'reasoning', text: 'Look first.' }),
    item('started', { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' }),
    item('updated', { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: 'a.js', status: 'in_progress' }),
    item('completed', { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: 'a.js\n', exit_code: 0, status: 'completed' }),
    item('completed', { id: 'i2', type: 'file_change', changes: [{ path: 'b.js', kind: 'add' }], status: 'completed' }),
    item('completed', { id: 'i3', type: 'command_execution', command: 'false', aggregated_output: '', exit_code: 1, status: 'failed' }),
    item('completed', { id: 'i4', type: 'agent_message', text: 'Done.' }),
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7, reasoning_output_tokens: 3 } },
  ].flatMap(BUILT_IN.codex.parse);
  assert.deepEqual(evs.map((/** @type {any} */ e) => [e.type, e.id || (e.text || '').trim()].filter(Boolean).join(' ')), [
    'thinking Look first.', 'tool_use i1', 'tool_result i1', 'tool_use i2', 'tool_result i2', 'tool_result i3', 'text Done.', 'usage',
  ]);
  assert.equal(evs.find((/** @type {any} */ e) => e.id === 'i3').isError, true);
  assert.deepEqual(evs.at(-1), { type: 'usage', inputTokens: 60, cachedTokens: 40, outputTokens: 7, reasoningTokens: 3, costUsd: 0 });
  assert.match(BUILT_IN.codex.parse({ type: 'turn.failed', error: { message: 'You hit your limit' } })[0].message, /hit your limit/);
});

test('a skill is read whatever its line endings, with a description over several lines', () => {
  const skills = load('server/agents/skills');
  const folder = path.join(ROOT, 'skill-files');
  /** @type {Record<string, string>} */
  const files = {
    windows: '\uFEFF---\r\nname: Windows file\r\ndescription: Saved on Windows\r\n---\r\n\r\nDo it.\r\n',
    folded: '---\nname: folded\ndescription: >-\n  Review a diff\n  for bugs.\nlicense: MIT\n---\nDo it.',
    wrapped: '---\nname: wrapped\ndescription: "Review a diff\n  for bugs."\n---\nDo it.',
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, 'SKILL.md'), text);
  }
  const found = skills.addFolder(folder);
  assert.deepEqual(found.map((/** @type {any} */ s) => [s.name, s.description]).sort(), [
    ['Windows file', 'Saved on Windows'], ['folded', 'Review a diff for bugs.'], ['wrapped', 'Review a diff for bugs.'],
  ]);
  assert.match(skills.instructions(found.map((/** @type {any} */ s) => s.id)), /Do it\./);
});

test('agents from the catalog are told what the conversation allows, and never more in Plan only', () => {
  const { customDefinition } = load('server/agents/cli-agents');
  const catalog = path.join(REPO, 'server/extensions/catalog');
  /** @param {string} name @param {string} permission @param {string[]} [folders] */
  const argv = (name, permission, folders = []) => {
    const [agent] = JSON.parse(fs.readFileSync(path.join(catalog, name, 'swarm-extension.json'), 'utf8')).contributes.agents;
    return customDefinition(agent).args({ prompt: '- one\n- two', cwd: '/x', model: '', permission, folders });
  };
  assert.deepEqual(argv('qwen-code', 'plan'), ['--prompt=- one\n- two', '--approval-mode', 'plan']);
  assert.deepEqual(argv('qwen-code', 'edit', ['/s']).slice(1), ['--approval-mode', 'auto-edit', '--include-directories', '/s']);
  assert.deepEqual(argv('qwen-code', 'full').slice(1), ['--yolo']);
  assert.deepEqual(argv('copilot-cli', 'plan'), ['--prompt=- one\n- two', '--silent', '--no-ask-user']);
  assert.deepEqual(argv('copilot-cli', 'edit', ['/s', '/t']).slice(3), ['--allow-tool=write', '--add-dir', '/s', '--add-dir', '/t']);
  assert.deepEqual(argv('copilot-cli', 'full').slice(3), ['--allow-all-tools']);
  // What is added goes before the "--" that ends the options.
  assert.deepEqual(argv('droid', 'plan'), ['exec', '--', '- one\n- two']);
  assert.deepEqual(argv('droid', 'edit'), ['exec', '--auto', 'low', '--', '- one\n- two']);
  assert.deepEqual(argv('droid', 'full'), ['exec', '--auto', 'high', '--', '- one\n- two']);
  // Goose reads a list after a space, "- one", as an option.
  assert.deepEqual(argv('goose', 'edit'), ['run', '--text=- one\n- two']);
  // Without arguments of its own for Full access, an agent gets those for editing.
  const plain = customDefinition({ name: 'x', command: 'x', args: ['{prompt}'], argsEdit: ['--yes'] });
  assert.deepEqual(plain.args({ prompt: 'p', cwd: '/x', permission: 'full' }), ['p', '--yes']);
});

test('a coding agent is told where the files of a skill are, and may read them', () => {
  const skills = load('server/agents/skills');
  const { BUILT_IN } = load('server/agents/cli-agents');
  const outside = path.join(ROOT, 'skills-outside');
  const inside = path.join(PROJECT, '.claude', 'skills', 'inside');
  const long = 'A long line of instructions.\n'.repeat(1000);
  for (const [dir, body] of [[path.join(outside, 'with-script'), 'Run fill.py.'], [path.join(outside, 'long'), long], [inside, 'Be brief.']]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${path.basename(dir)}\ndescription: d\n---\n${body}`);
  }
  fs.writeFileSync(path.join(outside, 'with-script', 'fill.py'), '1');
  skills.addFolder(outside);
  const id = Object.fromEntries(skills.list(PROJECT).map((/** @type {any} */ s) => [s.name, s.id]));
  const chosen = [id['with-script'], id.long, id.inside];

  const forAgent = skills.instructions(chosen, PROJECT, { files: true });
  assert.ok(forAgent.includes(`The files this skill mentions are in ${path.join(outside, 'with-script')}`));
  assert.ok(forAgent.includes(`Read the whole skill in ${path.join(outside, 'long', 'SKILL.md')}`), 'what was cut is pointed to');
  assert.equal(forAgent.match(/The files this skill mentions/g)?.length, 1, 'only where there are files');
  const forModel = skills.instructions(chosen, PROJECT);
  assert.ok(!forModel.includes(outside) && /skill truncated/.test(forModel), 'a model cannot open files, so it is not told about them');

  const folders = skills.dirsOutside(chosen, PROJECT);
  assert.deepEqual(folders.sort(), [path.join(outside, 'long'), path.join(outside, 'with-script')], 'the project is open to the agent anyway');
  assert.deepEqual(skills.dirsOutside([], PROJECT), []);

  const { OPENCODE_PERMISSION: before } = process.env;
  try {
    delete process.env.OPENCODE_PERMISSION;
    const env = (/** @type {string[]} */ dirs) => BUILT_IN.opencode.env({ keyFor: () => '', folders: dirs });
    assert.deepEqual(JSON.parse(env(['/s']).OPENCODE_PERMISSION), { external_directory: { [path.join('/s', '**')]: 'allow' } });
    assert.deepEqual(env([]), {});
    process.env.OPENCODE_PERMISSION = '{"bash":"deny"}';
    assert.deepEqual(env(['/s']), {}, 'a value the person set is not replaced');
  } finally { if (before === undefined) delete process.env.OPENCODE_PERMISSION; else process.env.OPENCODE_PERMISSION = before; }
  const gemini = BUILT_IN.gemini.args({ prompt: 'p', permission: 'plan', folders: ['/s', '/t'] });
  assert.deepEqual(gemini.filter((/** @type {string} */ _, /** @type {number} */ i) => gemini[i - 1] === '--include-directories'), ['/s', '/t']);
});

test('a message too long for a command says what to do instead', async () => {
  fakeOpencodeEcho();
  const a = newSessions();
  const s = a.create({ cwd: PROJECT, agent: 'opencode' });
  const tooLong = /too long to hand to the agent at once.*Save it as a file/;
  await assert.rejects(runTurn(a, s.id, 'x'.repeat(3 * 1024 * 1024)), (/** @type {any} */ e) => e.status === 400 && tooLong.test(e.message));
  assert.match(a.transcript(s.id).at(-1).message, tooLong, 'the conversation keeps why there is no answer');
  const { echoed } = await runTurn(a, s.id, 'short');
  assert.ok(JSON.parse(echoed).argv.at(-1).endsWith('short'));
});

test('terminal input: a missing folder is refused with 400 and the size is clamped', () => {
  const { TerminalManager, clampSize } = load('server/terminal/manager');
  assert.throws(() => new TerminalManager().create({ cwd: path.join(ROOT, 'nope') }), (/** @type {any} */ e) => e.status === 400);
  assert.deepEqual(clampSize(-1, 99999999), { cols: 20, rows: 200 });
  assert.deepEqual(clampSize(99999, 1), { cols: 500, rows: 5 });
  assert.deepEqual(clampSize(100, 30), { cols: 100, rows: 30 });
});

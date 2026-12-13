#!/usr/bin/env node
'use strict';

// ─── Agents, skills and tools ────────────────────────────────────────────────
// Runs against a throwaway data folder, with two fake agents (small node scripts) in
// place of real CLIs, so it needs no logins, keys or network. Run with `npm run hub:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-hub-'));
process.env.SWARM_DATA_DIR = DATA;

const defs = require('../server/agents/cli-agents');
const custom = require('../server/agents/custom-store');
const skills = require('../server/agents/skills');
const tools = require('../server/agents/tools');
const sessions = require('../server/agents/sessions');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

// A fake agent: prints one JSON text event describing the prompt it was given. It is told its
// name in its arguments: custom agents no longer inherit the server's environment (V-22).
const fake = (name) => [
  '-e',
  "const p=process.argv[1];console.log(JSON.stringify({type:'text',text:'"+name+"'+' saw '+(p.includes('[Conversation so far')?'the conversation':'no history')+(p.includes('[Skills to follow]')?' and skills':'')+'; task: '+p.split('\\n').pop()}))",
  '{prompt}',
];

async function main() {
  console.log('\nAgents, skills and tools');
  console.log('─'.repeat(70));

  // ── OpenCode's real event shapes (captured 2026-11-29, OpenCode 1.18) ─────
  {
    const lines = [
      { type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } },
      { type: 'tool_use', sessionID: 'ses_1', part: { type: 'tool', tool: 'read', callID: 'c1', state: { status: 'completed', input: { filePath: 'a.txt' }, title: 'a.txt', output: '3 lines' } } },
      { type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'pong' } },
      { type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', tokens: { input: 100, output: 4, reasoning: 0, cache: { read: 50, write: 0 } }, cost: 0 } },
    ];
    const evs = lines.flatMap(defs.parseOpenCode);
    check('OpenCode: session id, tool call, tool result, text and exact usage are read',
      evs.some((e) => e.type === 'init' && e.sessionId === 'ses_1')
      && evs.some((e) => e.type === 'tool_use' && e.name === 'read')
      && evs.some((e) => e.type === 'tool_result' && e.text === '3 lines')
      && evs.some((e) => e.type === 'text' && e.text === 'pong')
      && evs.some((e) => e.type === 'usage' && e.inputTokens === 100 && e.cachedTokens === 50));
    const err = defs.parseOpenCode({ type: 'error', error: { name: 'APIError', data: { message: 'Model is unavailable.' } } });
    check('OpenCode: an upstream error is surfaced with its message', err[0] && /unavailable/.test(err[0].message));
  }

  // ── Argument building ─────────────────────────────────────────────────────
  {
    const a = defs.BUILT_IN.opencode.args({ prompt: 'hi', sessionId: 'ses_9', model: 'x/y', permission: 'edit', cwd: '/p' });
    check('OpenCode resumes its own session and runs in the project folder',
      a.join(' ') === 'run --format json -s ses_9 -m x/y --dir /p -- hi', a.join(' '));
    const g = defs.BUILT_IN.gemini.args({ prompt: 'hi', permission: 'plan' });
    check('Gemini CLI runs headless, read-only in plan mode', g.includes('--prompt=hi') && g.includes('stream-json') && g[g.indexOf('--approval-mode') + 1] === 'plan');
    const c = defs.customDefinition({ name: 'X', command: 'x', args: ['--msg={prompt}'] });
    check('a prompt with $& and $\' reaches a custom agent unchanged', c.args({ prompt: "cost $& and $'", cwd: '/' })[0] === "--msg=cost $& and $'");
  }

  // ── Custom agents ─────────────────────────────────────────────────────────
  {
    let threw = false;
    try { custom.add({ name: 'Bad', command: 'rm -rf /', args: '{prompt}' }); } catch (e) { threw = /one program/.test(e.message); }
    check('a custom command with spaces or shell symbols is refused', threw);
    threw = false;
    try { custom.add({ name: 'NoPrompt', command: 'x', args: '--yes' }); } catch (e) { threw = /\{prompt\}/.test(e.message); }
    check('a custom agent must say where the prompt goes', threw);
  }

  // ── Skills ────────────────────────────────────────────────────────────────
  let skillId;
  {
    const s = skills.create({ name: 'Terse replies', description: 'Answer in one sentence', body: 'Always answer in one sentence.' });
    skillId = s.id;
    const listed = skills.list().find((x) => x.id === s.id);
    check('a created skill is listed with its description', listed && listed.description === 'Answer in one sentence' && listed.source === 'Swarm');
    check('enabled skills become instructions', /Always answer in one sentence/.test(skills.instructions([s.id])));

    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-skills-'));
    fs.mkdirSync(path.join(folder, 'review'));
    fs.writeFileSync(path.join(folder, 'review', 'SKILL.md'), '---\nname: Code review\ndescription: Review diffs for bugs\n---\nLook for bugs.');
    const found = skills.addFolder(folder);
    check('a folder of skills can be added', found.length === 1 && found[0].name === 'Code review');
    let threw = false;
    try { skills.addFolder(os.tmpdir() + '/definitely-missing-folder'); } catch (e) { threw = true; }
    check('a missing folder is refused', threw);
    check('skills found elsewhere are never deleted by Swarm', skills.remove(found[0].id) === false && fs.existsSync(path.join(folder, 'review', 'SKILL.md')));
  }

  // ── Conversations and hand-over between agents ────────────────────────────
  {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-proj-'));
    const alpha = custom.add({ name: 'Alpha', command: process.execPath, args: fake('alpha') });
    const beta = custom.add({ name: 'Beta', command: process.execPath, args: fake('beta') });
    const catalog = await sessions.catalog();
    check('custom agents appear in the catalog as installed', ['alpha', 'beta'].every((id) => (catalog.find((a) => a.id === id) || {}).installed));

    const s = sessions.create({ cwd: project, agent: alpha.id, skills: [skillId] });
    const texts = [];
    process.env.FAKE_NAME = 'alpha';
    await sessions.send(s.id, 'write the parser', { onEvent: (e) => { if (e.type === 'text') texts.push(e.text); }, skillsText: skills.instructions([skillId]) });
    check('the first turn runs on the chosen agent with its skills', /alpha saw no history and skills; task: write the parser/.test(texts.join('')), texts.join(''));

    sessions.update(s.id, { agent: beta.id });
    const events = [];
    process.env.FAKE_NAME = 'beta';
    await sessions.send(s.id, 'now add tests', { onEvent: (e) => events.push(e) });
    const handoff = events.find((e) => e.type === 'handoff');
    const said = events.filter((e) => e.type === 'text').map((e) => e.text).join('');
    check('switching agents is announced', handoff && handoff.from === alpha.id && handoff.to === beta.id);
    check('the next agent receives the conversation so far', /beta saw the conversation; task: now add tests/.test(said), said);
    check('the carried conversation includes the previous agent\'s answer',
      /alpha saw no history/.test(sessions.conversationText(s.id)));

    const t = sessions.transcript(s.id);
    check('the transcript records both turns and who answered',
      t.filter((e) => e.type === 'user_prompt').length === 2 && t.some((e) => e.type === 'assistant_text' && e.agentName === 'Alpha'));
    const view = sessions.get(s.id);
    check('estimated usage is kept per conversation', view.totals.outputTokens > 0 && view.turns === 2);

    const missing = sessions.create({ cwd: project, agent: alpha.id });
    custom.remove(alpha.id);
    let msg = '';
    try { await sessions.send(missing.id, 'x'); } catch (e) { msg = e.message; }
    check('a removed agent fails with a clear message, not a crash', /Unknown agent/.test(msg), msg);

    let refused = false;
    try { sessions.create({ cwd: path.join(project, 'nope'), agent: beta.id }); } catch (e) { refused = /project folder/.test(e.message); }
    check('a conversation needs a real project folder', refused);
  }

  // ── Tools ─────────────────────────────────────────────────────────────────
  {
    let threw = false;
    try { tools.add({ name: 'X', url: 'file:///etc/passwd' }); } catch (e) { threw = true; }
    check('only http(s) addresses are accepted', threw);

    const srv = http.createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const url = `http://127.0.0.1:${srv.address().port}`;
    const t = tools.add({ name: 'Design', url });
    const listed = (await tools.list()).find((x) => x.id === t.id);
    check('a running tool shows as up and local', listed && listed.up && listed.local);
    srv.close();

    const port = 40000 + Math.floor(Math.random() * 20000);
    const started = tools.add({
      name: 'Starter', url: `http://127.0.0.1:${port}`, command: process.execPath,
      args: ['-e', `require('http').createServer((q,r)=>r.end('ok')).listen(${port},'127.0.0.1')`], cwd: os.tmpdir(),
    });
    const res = await tools.start(started.id);
    check('a tool with a start command is started and waited for', res.up === true);
    tools.stop(started.id);
    await new Promise((r) => setTimeout(r, 800));
    check('stopping it ends the process', !(await tools.probe(`http://127.0.0.1:${port}`, 500)));
  }

  console.log('─'.repeat(70));
  console.log(`${passed} passed, ${failed} failed`);
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

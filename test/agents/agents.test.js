'use strict';

// Slice S4: agents, terminals, code runner. One test per confirmed bug id (todo until fixed).
// Most of these need a fake CLI agent or a pty; the slice writes the reproduction.

const assert = require('node:assert/strict');
const { bug, pending } = require('../helpers/bug');
const { src } = require('../helpers/files');

bug('V-09-sessions', 'a corrupt agent sessions file is kept as .bad and not overwritten', () => {
  pending('seed .swarm/agents/sessions.json with "{bad", start, save a session, expect a .bad copy (agents/sessions.js:91-100)');
});

bug('V-11', 'changing the agent of a running session is refused and the agent stays unchanged', () => {
  pending('start a turn with a fake CLI, PATCH the agent, expect 409 and the old agent (routes/hub.js:114)');
});

bug('V-12', 'a failed transcript write is reported, not lost silently', () => {
  pending('make the transcript path unwritable, run a turn, expect an error event (claude/agent.js:74)');
});

bug('V-13', 'a terminal with a running child is not reaped as idle', () => {
  pending('open a terminal, run sleep, advance the idle clock past 15 min, expect it alive (terminal/manager.js:28,245)');
});

bug('V-14', 'a transcript line that cannot be saved goes to a .bad file', () => {
  pending('see V-12 (agents/sessions.js:107,113)');
});

bug('V-22', 'child processes get only an allowlisted environment', () => {
  assert.ok(!/env:\s*process\.env|\.\.\.process\.env/.test(src('server/code-executor.js')),
    'code-executor.js passes the whole environment to the child');
});

bug('V-23', 'a timed-out run kills its whole process group', () => {
  pending('run node code that spawns a child, let it time out, expect the grandchild gone (code-executor.js:80)');
});

bug('V-30', 'a prompt that starts with a dash is passed after -- to the CLI agent', () => {
  assert.match(src('server/agents/cli-agents.js'), /'--'/, 'cli-agents.js never inserts --');
});

bug('V-37-cli', 'OpenCode in plan mode runs with read-only flags, not the same command as edit', () => {
  pending('build the argv for plan and edit, expect them to differ (agents/cli-agents.js:127,241)');
});

bug('C-13', 'a failed turn leaves a record in the session', () => {
  pending('run a turn that fails, expect the failure in the transcript (agents/sessions.js:292,341)');
});

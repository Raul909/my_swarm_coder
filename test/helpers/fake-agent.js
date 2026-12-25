'use strict';

// A coding agent for tests that need a whole server: a small Node script, added the way a person
// adds an agent by command. It says "Working on: <the last line of what it was told>", then
// works until a file called `go` is in its folder. No real agent, login or key is involved.

const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = `
const fs = require('fs');
const say = (text) => console.log(JSON.stringify({ type: 'text', text }));
say('Working on: ' + process.argv[2].split('\\n').pop());
const t = setInterval(() => { if (fs.existsSync('go')) { clearInterval(t); say(' FINISHED'); } }, 25);
`;

/**
 * Add the agent to a test server. Resolves with its id.
 * @param {import('./server').Server} srv
 * @param {{ name?: string, models?: string[] }} [o]
 * @returns {Promise<string>}
 */
async function addAgent(srv, { name = 'Helper', models = [] } = {}) {
  const file = path.join(srv.home, 'fake-agent.js');
  fs.writeFileSync(file, SCRIPT);
  const r = await srv.request('POST', '/api/agents/custom', { body: { name, command: process.execPath, args: [file, '{prompt}'], models } });
  if (!r.json || !r.json.agent) throw new Error(`the test agent was not added: ${r.status} ${r.text}`);
  return r.json.agent.id;
}

/** Let the agent that works in `dir` finish. @param {string} dir */
const letGo = (dir) => fs.writeFileSync(path.join(dir, 'go'), '');

module.exports = { addAgent, letGo };

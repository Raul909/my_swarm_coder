'use strict';

// Windows: the .cmd files npm, pnpm and npm itself install are started without a shell
// (server/utils/launch.js). Run here with the Windows rules; the program is never started.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { launch, commandNames } = require('../../server/utils/launch');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-launch-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
/** @param {string} name @param {string} text */
function shim(name, text) { const f = path.join(dir, name); fs.writeFileSync(f, text.replace(/\n/g, '\r\n')); return f; }
const PROMPT = ['-p', 'fix "this" & del %PATH% | more'];

const NPM = (/** @type {string} */ call) => `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

${call}
`;

test('npm: a script is started with Node, its flags kept and the prompt untouched', () => {
  const bin = shim('codex.cmd', NPM('endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'));
  assert.deepEqual(launch(bin, PROMPT, 'win32'), {
    file: process.execPath, args: ['--no-warnings', path.join(dir, 'node_modules/@openai/codex/bin/codex.js'), ...PROMPT],
  });
});

test('npm: a native program is started itself', () => {
  const bin = shim('claude.cmd', NPM('"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*').replace('\n\n"%dp0%', '\n\n "%dp0%'));
  assert.deepEqual(launch(bin, PROMPT, 'win32'), { file: path.join(dir, 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'), args: PROMPT });
});

test('pnpm, and npm.cmd itself', () => {
  const pnpm = shim('gemini.cmd', '@IF EXIST "%~dp0\\node.exe" (\n  "%~dp0\\node.exe"  "%~dp0\\..\\gemini\\cli.js" %*\n) ELSE (\n  node  "%~dp0\\..\\gemini\\cli.js" %*\n)\n');
  assert.equal(launch(pnpm, [], 'win32').args[0], path.join(dir, '../gemini/cli.js'));
  const npm = shim('npm.cmd', 'SET "NODE_EXE=%~dp0\\node.exe"\nSET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\n');
  assert.deepEqual(launch(npm, ['run', 'dev'], 'win32').args, [path.join(dir, 'node_modules/npm/bin/npm-cli.js'), 'run', 'dev']);
});

test('the Node next to the command is used when there is one', () => {
  const sub = path.join(dir, 'with-node');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'node.exe'), '');
  fs.copyFileSync(path.join(dir, 'codex.cmd'), path.join(sub, 'codex.cmd'));
  assert.equal(launch(path.join(sub, 'codex.cmd'), [], 'win32').file, path.join(sub, 'node.exe'));
});

test('any other batch file is refused with a reason; everything else is started as it is', () => {
  const bat = shim('build.bat', 'echo hi\ncall something %*\n');
  assert.throws(() => launch(bat, [], 'win32'), { code: 'NOT_LAUNCHABLE' });
  assert.deepEqual(launch('C:\\x\\claude.exe', PROMPT, 'win32'), { file: 'C:\\x\\claude.exe', args: PROMPT });
  assert.deepEqual(launch('/usr/local/bin/claude', PROMPT, 'darwin'), { file: '/usr/local/bin/claude', args: PROMPT });
  assert.deepEqual(commandNames('claude', 'win32'), ['claude.exe', 'claude.cmd']);
  assert.deepEqual(commandNames('claude', 'darwin'), ['claude']);
});

'use strict';

// ─── Starting a command-line program, on Windows too ─────────────────────────
// npm installs a command on Windows as a small .cmd file, and Node refuses to start one without
// a shell (spawn throws EINVAL). Going through cmd.exe is not an option: it would read special
// characters in a prompt as commands. The .cmd only names the program to run, so that program
// is started directly, with the arguments passed through untouched.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/** The file names a command can have, best first. @param {string} name */
const commandNames = (name, platform = process.platform) => (platform === 'win32'
  ? (/\.(exe|cmd|bat)$/i.test(name) ? [name] : [`${name}.exe`, `${name}.cmd`])   // npm's extension-less file is a Unix script
  : [name]);

/**
 * What to start for `bin args…`. Everything but a Windows .cmd or .bat is returned as it is.
 * Throws (code NOT_LAUNCHABLE) when the .cmd does more than name a program.
 * @param {string} bin
 * @param {string[]} args
 * @returns {{ file: string, args: string[] }}
 */
function launch(bin, args, platform = process.platform) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { file: bin, args };
  const dir = path.dirname(bin);
  const local = (/** @type {string} */ p) => path.join(dir, p.replace(/\\/g, path.sep));
  let script = '';
  try { script = fs.readFileSync(bin, 'utf8'); } catch (e) { /* answered below */ }
  // npm, pnpm and yarn:  "%_prog%"  [--flags]  "%dp0%\node_modules\x\cli.js" %*
  const calls = [...script.matchAll(/((?:\s--?[\w:=.-]+)*)\s+"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/g)];
  // npm.cmd and npx.cmd themselves:  SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"
  const own = new RegExp(`SET "${path.basename(bin).replace(/\.\w+$/, '')}_CLI_JS=%~dp0\\\\([^"]+)"`, 'i').exec(script);
  const call = calls[calls.length - 1];
  const target = call ? call[2] : own && own[1];
  if (!target) {
    throw Object.assign(new Error(`${path.basename(bin)} is a batch file Swarm cannot start on its own. Point to the program it runs instead.`), { code: 'NOT_LAUNCHABLE', status: 400 });
  }
  if (/\.exe$/i.test(target)) return { file: local(target), args };
  const node = path.join(dir, 'node.exe');
  const flags = call ? call[1].trim().split(/\s+/).filter(Boolean) : [];
  return { file: fs.existsSync(node) ? node : process.execPath, args: [...flags, local(target), ...args] };
}

/**
 * Start `bin args…`. A system limits how long a command can be (32,767 characters on Windows), and
 * what the person wrote is a part of it: that failure is said in words, with what to do.
 * @param {string} bin
 * @param {string[]} args
 * @param {import('child_process').SpawnOptions} options
 */
function start(bin, args, options) {
  const cmd = launch(bin, args);
  try { return spawn(cmd.file, cmd.args, options); } catch (e) {
    if (!/^(?:E2BIG|ENAMETOOLONG)$/.test(/** @type {any} */ (e).code)) throw e;
    throw Object.assign(new Error('That is too long to hand to the agent at once. Save it as a file in the project folder and ask the agent to read the file.'), { status: 400 });
  }
}

module.exports = { launch, start, commandNames };

'use strict';

// ─── Which programs an agent may name ────────────────────────────────────────
// A custom agent or an extension's agent is "a program plus arguments with {prompt}". If the
// program is a shell (`sh -c {prompt}`), whatever the model or the user types is run as shell
// code, which is exactly what the "one program name, no shell symbols" rule is meant to stop.
// Shared by server/agents/custom-store.js and the extension manifest check (V-20).

const SHELLS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'csh', 'tcsh', 'fish', 'nu',
  'cmd', 'powershell', 'pwsh',
  'env', // `env sh -c ...` is a shell by another name
]);

/** The program's file name in lower case, without its folder or a Windows extension. @param {string} command */
function programName(command) {
  const base = String(command || '').split(/[\\/]/).pop() || '';
  return base.toLowerCase().replace(/\.(exe|com|bat|cmd|ps1)$/, '');
}

/** @param {string} command */
function isShellInterpreter(command) {
  return SHELLS.has(programName(command));
}

module.exports = { isShellInterpreter, programName };

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('./logger');
const cli = require('./claude/cli');
const { compressToolOutput } = require('./utils/token-saver');

// Prefer a dedicated venv (with matplotlib/numpy) for Python; fall back to python3.
const VENV_PY = path.join(os.homedir(), '.swarm-exec-venv', 'bin', 'python');
function pythonBin() {
  try { if (fs.existsSync(VENV_PY)) return VENV_PY; } catch (e) {}
  return process.env.SWARM_PY || 'python3';
}

const MAX_OUTPUT = 20000;    // cap stdout/stderr chars
const TIMEOUT_MS = 25000;
const MAX_IMAGES = 6;
const MAX_BUFFER = 4 * 1024 * 1024;

const PY_PREAMBLE = `import os, sys
_OUTDIR = os.environ.get('SWARM_OUTDIR', '.')
try:
    import matplotlib
    matplotlib.use('Agg')  # headless: plt.show() becomes a no-op, figures still saved
except Exception:
    pass
`;

const PY_POSTAMBLE = `
try:
    import matplotlib.pyplot as _plt
    for _i, _n in enumerate(_plt.get_fignums()):
        _plt.figure(_n).savefig(os.path.join(_OUTDIR, 'fig_%d.png' % _i), dpi=110, bbox_inches='tight')
except Exception:
    pass
`;

// Middle-strip (head+tail) instead of a flat tail cut: a long run keeps both its early
// setup/errors and its final result, instead of losing whichever half runs past MAX_OUTPUT.
function clip(s, label) { return compressToolOutput(s || '', { maxTokens: MAX_OUTPUT / 4, label }); }

/**
 * Execute a code snippet and capture stdout/stderr plus any matplotlib figures.
 * Intended for local, user-initiated preview of generated code. language: python | javascript
 */
function execute(language, code, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const lang = (language || '').toLowerCase();
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-exec-'));
    const cleanup = () => { try { fs.rmSync(runDir, { recursive: true, force: true }); } catch (e) {} };

    let bin, args, ok = true, unsupported = false;
    if (lang === 'python' || lang === 'py') {
      const file = path.join(runDir, 'main.py');
      fs.writeFileSync(file, PY_PREAMBLE + '\n' + code + '\n' + PY_POSTAMBLE);
      bin = pythonBin(); args = [file];
    } else if (lang === 'javascript' || lang === 'js' || lang === 'node') {
      const file = path.join(runDir, 'main.js');
      fs.writeFileSync(file, code);
      bin = process.execPath; args = [file];
    } else {
      unsupported = true;
    }

    if (unsupported) {
      cleanup();
      return resolve({ ok: false, unsupported: true, error: `Execution not supported for "${language}". Try python or javascript, or use Preview for HTML.` });
    }

    // The user is watching this run, so it keeps default (P-core) priority on a healthy
    // machine and only gets clamped down once the governor reports pressure or throttling.
    // It is also model-generated code, so it runs under a kernel-enforced memory ceiling
    // and a low jetsam band: if something has to die when memory runs out, it should be
    // this and not the server streaming the answer.
    const macRuntime = require('./runtime/mac-runtime');
    const wrapped = macRuntime.wrapCommand(macRuntime.qosFor('foreground'), bin, args, { contain: 'exec' });
    const { command: execCmd, args: execArgs } = wrapped;

    // Own process group, so a timeout takes the whole tree with it (V-23), and an allowlisted
    // environment: model-generated code does not get the keys the server was started with (V-22).
    const child = spawn(execCmd, execArgs, {
      cwd: runDir,
      env: { ...cli.cleanEnv(), SWARM_OUTDIR: runDir, MPLBACKEND: 'Agg', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const killGroup = (sig) => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-child.pid, sig);
      } catch (e) { /* already gone */ }
    };
    let stdout = '';
    let stderr = '';
    let size = 0;
    let timedOut = false;
    let tooMuch = false;
    const collect = (which) => (chunk) => {
      size += chunk.length;
      if (size > MAX_BUFFER) {
        if (!tooMuch) { tooMuch = true; killGroup('SIGKILL'); }
        return;
      }
      if (which === 'out') stdout += chunk; else stderr += chunk;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', collect('out'));
    child.stderr.on('data', collect('err'));
    const timer = setTimeout(() => { timedOut = true; killGroup('SIGKILL'); }, timeoutMs);

    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      // Anything the code left running in the group stops with it.
      if (process.platform !== 'win32') killGroup('SIGKILL');
      const images = [];
      try {
        const files = fs.readdirSync(runDir).filter(f => /\.png$/i.test(f)).sort();
        for (const f of files.slice(0, MAX_IMAGES)) {
          try { images.push('data:image/png;base64,' + fs.readFileSync(path.join(runDir, f)).toString('base64')); } catch (e) {}
        }
      } catch (e) {}

      let error = null;
      if (timedOut) {
        error = `Timed out after ${timeoutMs / 1000}s`;
      } else if (tooMuch) {
        error = 'Output too large: stopped after 4 MB.';
      } else if (signal === 'SIGKILL' && wrapped.contained) {
        // SIGKILL with a containment ceiling in force is the kernel enforcing it, not a
        // crash: say so, because "Exited with code null" sends people debugging their
        // code when the real answer is that it asked for too much memory.
        error = `Killed by the kernel memory limit (${wrapped.memoryLimitMb}MB). Reduce allocation or process the data in chunks.`;
      } else if (exitCode !== 0) {
        error = exitCode != null ? `Exited with code ${exitCode}` : `Stopped by ${signal}`;
      }
      cleanup();
      resolve({
        ok: !error, language: lang, stdout: clip(stdout, 'stdout'), stderr: clip(stderr, 'stderr'), images, error,
        limits: wrapped.contained ? { memoryLimitMb: wrapped.memoryLimitMb, timeoutMs } : { timeoutMs },
        pythonBin: lang.startsWith('py') ? bin : undefined,
      });
    });

    child.on('error', (e) => {
      logger.warn('exec spawn failed', { error: e.message });
      clearTimeout(timer);
      cleanup();
      resolve({ ok: false, language: lang, stdout: '', stderr: '', images: [], error: e.message, limits: { timeoutMs } });
    });
  });
}

module.exports = { execute, pythonBin };

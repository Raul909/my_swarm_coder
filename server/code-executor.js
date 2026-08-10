const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('./logger');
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
function execute(language, code) {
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

    const child = execFile(execCmd, execArgs, {
      cwd: runDir,
      timeout: TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, SWARM_OUTDIR: runDir, MPLBACKEND: 'Agg', PYTHONUNBUFFERED: '1' },
    }, (err, stdout, stderr) => {
      const images = [];
      try {
        const files = fs.readdirSync(runDir).filter(f => /\.png$/i.test(f)).sort();
        for (const f of files.slice(0, MAX_IMAGES)) {
          try { images.push('data:image/png;base64,' + fs.readFileSync(path.join(runDir, f)).toString('base64')); } catch (e) {}
        }
      } catch (e) {}

      let error = null;
      if (err) {
        // SIGKILL with a containment ceiling in force is the kernel enforcing it, not a
        // crash — say so, because "Exited with code null" sends people debugging their
        // code when the real answer is that it asked for too much memory.
        if (err.signal === 'SIGKILL' && wrapped.contained) {
          error = `Killed by the kernel memory limit (${wrapped.memoryLimitMb}MB). Reduce allocation or process the data in chunks.`;
        } else if (err.killed || err.signal === 'SIGTERM') {
          error = `Timed out after ${TIMEOUT_MS / 1000}s`;
        } else {
          error = (err.code != null ? `Exited with code ${err.code}` : err.message);
        }
      }
      cleanup();
      resolve({
        ok: !err, language: lang, stdout: clip(stdout, 'stdout'), stderr: clip(stderr, 'stderr'), images, error,
        limits: wrapped.contained ? { memoryLimitMb: wrapped.memoryLimitMb, timeoutMs: TIMEOUT_MS } : { timeoutMs: TIMEOUT_MS },
        pythonBin: lang.startsWith('py') ? bin : undefined,
      });
    });

    child.on('error', (e) => { logger.warn('exec spawn failed', { error: e.message }); });
  });
}

module.exports = { execute, pythonBin };

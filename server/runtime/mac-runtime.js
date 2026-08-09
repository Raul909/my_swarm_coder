'use strict';

// ─── Apple Silicon runtime governor ──────────────────────────────────────────
// One place that answers "how hard may we push this machine right now?".
//
// Why this exists: on a 16GB unified-memory Mac the GPU, the OS, Node, a browser
// and any resident Ollama model all draw from the SAME pool. `os.freemem()` is
// actively misleading here — it excludes purgeable + inactive pages and the
// compressor, so on a perfectly healthy Mac it routinely reads ~100MB. Gating on
// it would either block everything or nothing. macOS instead exposes real signals:
//
//   memory_pressure -Q   → "System-wide memory free percentage: N%"
//   vm_stat              → free / inactive / speculative / compressor pages / pageouts
//   sysctl vm.swapusage  → swap actually in use
//   pmset -g therm       → CPU_Speed_Limit when the SoC is thermally throttled
//   pmset -g batt        → AC Power vs Battery state
//
// We sample those on a slow timer (they cost a fork each, so never per-request)
// and expose a cheap synchronous verdict that callers consult before doing
// something expensive — above all, before telling Ollama to resident another model.

const os = require('os');
const { execFile, execFileSync } = require('child_process');
const logger = require('../logger');

const IS_DARWIN = process.platform === 'darwin';
const IS_ARM = process.arch === 'arm64';
const PAGE_SIZE = 16384;                      // Apple Silicon default; corrected from vm_stat below
const BYTES_PER_GB = 1073741824;

const TOTAL_GB = os.totalmem() / BYTES_PER_GB;

// Core topology. On Apple Silicon perflevel0 is the performance cluster ("Performance"
// on M1-M4, "Super" on M5) and perflevel1 the efficiency cluster. We keep background
// work off the performance cores so interactive streaming stays snappy.
function readCoreCounts() {
  const fallback = { performance: Math.max(1, Math.floor(os.availableParallelism() / 2)), efficiency: Math.max(1, Math.ceil(os.availableParallelism() / 2)) };
  if (!IS_DARWIN) return fallback;
  try {
    const read = (k) => parseInt(execFileSync('/usr/sbin/sysctl', ['-n', k], { encoding: 'utf8', timeout: 2000 }).trim(), 10);
    const p = read('hw.perflevel0.logicalcpu');
    const e = read('hw.perflevel1.logicalcpu');
    if (Number.isFinite(p) && Number.isFinite(e) && p > 0) return { performance: p, efficiency: e };
    return fallback;
  } catch (err) {
    return fallback;
  }
}

const CORES = readCoreCounts();

const run = (cmd, args, timeout = 3000) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', timeout }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
});

// Pressure tiers, coarsest first. Every gate in the app keys off these three words
// rather than raw numbers, so the thresholds can be retuned in exactly one place.
const LEVELS = { normal: 0, elevated: 1, critical: 2 };

// Darwin Quality of Service (QoS) mappings for taskpolicy
const QOS_FLAGS = {
  interactive: '-u',  // User Interactive QoS (P-cores, highest priority)
  initiated: '-i',    // User Initiated QoS (P-cores boost)
  utility: '-m',      // Utility QoS (Balanced P/E cores)
  background: '-b',   // Background QoS (E-cores only, IO throttled)
};

class MacRuntime {
  constructor() {
    this.totalGb = TOTAL_GB;
    this.cores = CORES;

    // Last sampled state. Defaults are deliberately optimistic so a cold start (or a
    // non-Darwin host) never blocks work before the first sample lands.
    this.state = {
      sampledAt: 0,
      freePercent: 100,          // memory_pressure -Q
      availableGb: TOTAL_GB,     // free + inactive + speculative + purgeable
      swapUsedMb: 0,
      compressedGb: 0,
      pageouts: 0,
      pageoutsDelta: 0,
      pressure: 'normal',
      thermalLimitPercent: 100,  // pmset CPU_Speed_Limit; <100 means throttled
      thermal: 'nominal',
      powerSource: 'ac',         // 'ac' | 'battery' | 'unknown'
      supported: IS_DARWIN,
    };

    this._listeners = new Set();
    this._timer = null;
    this._sampling = false;
    this._lastPageouts = 0;

    // Sampling cadence. Each sample forks 3-4 short-lived processes; every 5s is
    // plenty to catch a model load pushing the machine into swap, and is invisible
    // next to the work it guards.
    this.SAMPLE_MS = parseInt(process.env.MAC_RUNTIME_SAMPLE_MS, 10) || 5000;

    // Thresholds. Tuned for 16GB: below ~12% free the compressor is working hard and
    // an extra 6GB model will push the machine into sustained swap.
    this.FREE_ELEVATED = 22;
    this.FREE_CRITICAL = 12;
    this.SWAP_ELEVATED_MB = 2048;
    this.SWAP_CRITICAL_MB = 4096;
  }

  start() {
    if (this._timer || !IS_DARWIN) return this;
    this.sample().catch(() => {});
    this._timer = setInterval(() => this.sample().catch(() => {}), this.SAMPLE_MS);
    if (this._timer.unref) this._timer.unref();
    logger.info('Mac runtime governor started', {
      totalGb: Math.round(this.totalGb), performanceCores: CORES.performance, efficiencyCores: CORES.efficiency,
    });
    return this;
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  on(event, fn) {
    if (event === 'change' && typeof fn === 'function') {
      this._listeners.add(fn);
    }
  }

  off(event, fn) {
    if (event === 'change') {
      this._listeners.delete(fn);
    }
  }

  _notify(event, data) {
    for (const fn of this._listeners) {
      try { fn(event, data); } catch (e) {}
    }
  }

  async sample() {
    if (this._sampling) return this.state;
    this._sampling = true;
    try {
      const [pressureOut, vmStatOut, swapOut, thermOut, battOut] = await Promise.all([
        run('/usr/bin/memory_pressure', ['-Q']),
        run('/usr/bin/vm_stat', []),
        run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']),
        run('/usr/bin/pmset', ['-g', 'therm']),
        run('/usr/bin/pmset', ['-g', 'batt']),
      ]);

      const next = { ...this.state, sampledAt: Date.now(), supported: true };

      const freeMatch = /free percentage:\s*(\d+)%/i.exec(pressureOut);
      if (freeMatch) next.freePercent = parseInt(freeMatch[1], 10);

      if (vmStatOut) {
        const pageSize = parseInt((/page size of (\d+) bytes/.exec(vmStatOut) || [])[1], 10) || PAGE_SIZE;
        const pages = (label) => {
          const m = new RegExp(`${label}:\\s+(\\d+)`, 'i').exec(vmStatOut);
          return m ? parseInt(m[1], 10) : 0;
        };
        // "Available" in the Activity Monitor sense: pages the kernel can hand out
        // without evicting anything a running app still needs.
        const availablePages = pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable');
        next.availableGb = (availablePages * pageSize) / BYTES_PER_GB;
        next.compressedGb = (pages('Pages occupied by compressor') * pageSize) / BYTES_PER_GB;

        const totalPageouts = pages('Pageouts');
        next.pageouts = totalPageouts;
        next.pageoutsDelta = this._lastPageouts ? Math.max(0, totalPageouts - this._lastPageouts) : 0;
        this._lastPageouts = totalPageouts;
      }

      const swapMatch = /used\s*=\s*([\d.]+)M/i.exec(swapOut);
      if (swapMatch) next.swapUsedMb = parseFloat(swapMatch[1]);

      // pmset prints CPU_Speed_Limit only while the SoC is actually being held back.
      const speedMatch = /CPU_Speed_Limit\s*=\s*(\d+)/i.exec(thermOut);
      next.thermalLimitPercent = speedMatch ? parseInt(speedMatch[1], 10) : 100;
      next.thermal = next.thermalLimitPercent >= 100 ? 'nominal'
        : next.thermalLimitPercent >= 70 ? 'throttled' : 'severe';

      // Power source detection
      if (battOut) {
        next.powerSource = /Battery Power/i.test(battOut) ? 'battery' : 'ac';
      }

      next.pressure = this._classify(next);

      const pressureChanged = next.pressure !== this.state.pressure;
      const thermalChanged = next.thermal !== this.state.thermal;

      if (pressureChanged) {
        logger.warn('Memory pressure changed', {
          from: this.state.pressure, to: next.pressure,
          freePercent: next.freePercent, swapUsedMb: Math.round(next.swapUsedMb),
          availableGb: Number(next.availableGb.toFixed(1)),
        });
      }
      if (thermalChanged) {
        logger.warn('Thermal state changed', { from: this.state.thermal, to: next.thermal, speedLimit: next.thermalLimitPercent });
      }

      this.state = next;

      if (pressureChanged || thermalChanged) {
        this._notify('change', this.state);
      }

      return next;
    } finally {
      this._sampling = false;
    }
  }

  _classify(s) {
    if (s.freePercent <= this.FREE_CRITICAL || s.swapUsedMb >= this.SWAP_CRITICAL_MB || s.pageoutsDelta > 5000) return 'critical';
    if (s.freePercent <= this.FREE_ELEVATED || s.swapUsedMb >= this.SWAP_ELEVATED_MB || s.pageoutsDelta > 1000) return 'elevated';
    return 'normal';
  }

  /** Cheap synchronous read of the last sample — safe to call per-request. */
  snapshot() {
    return { ...this.state, totalGb: this.totalGb, cores: this.cores, arch: process.arch, platform: process.platform };
  }

  /** Alias for snapshot() for backwards compatibility with API routes */
  getState() {
    return this.snapshot();
  }

  /** Should routing prefer remote cloud APIs over local Ollama models? */
  shouldPreferRemote() {
    if (!IS_DARWIN) return false;
    return this.state.pressure !== 'normal' || this.state.thermal !== 'nominal';
  }

  /** How many GB can we afford for an Ollama model right now? */
  getOllamaModelBudget(headroomGb = 2.5) {
    if (!IS_DARWIN) return 16;
    return Math.max(0, this.state.availableGb - headroomGb);
  }

  atLeast(level) {
    return LEVELS[this.state.pressure] >= LEVELS[level];
  }

  /**
   * May we resident another local model of roughly `sizeGb`?
   * Requires the model to fit in currently-available memory with a headroom margin
   * for the OS and the app itself, and refuses outright under critical pressure.
   */
  canLoadModel(sizeGb, { headroomGb = 2.5 } = {}) {
    if (!IS_DARWIN) return { ok: true, reason: 'non-darwin host: no gating' };
    if (this.state.pressure === 'critical') {
      return { ok: false, reason: `memory pressure critical (${this.state.freePercent}% free, ${Math.round(this.state.swapUsedMb)}MB swap)` };
    }
    const need = (sizeGb || 0) + headroomGb;
    if (this.state.availableGb < need) {
      return { ok: false, reason: `needs ~${need.toFixed(1)}GB, only ${this.state.availableGb.toFixed(1)}GB available` };
    }
    return { ok: true, reason: `${this.state.availableGb.toFixed(1)}GB available` };
  }

  /**
   * Concurrency budget for the three workload classes. These are deliberately
   * different shapes of work:
   *   remote — HTTPS calls to hosted models. IO-bound, near-zero local CPU, so the
   *            cap is about not tripping provider rate limits, not about the SoC.
   *   local  — Ollama generation. Saturates the GPU and the memory bus; a second
   *            concurrent generation on 16GB roughly halves both and risks swap.
   *   background — embedding/indexing. Runs at background QoS on efficiency cores.
   */
  concurrency() {
    const p = this.state.pressure;
    const thermal = this.state.thermal;
    const isBattery = this.state.powerSource === 'battery';
    const degraded = p !== 'normal' || thermal !== 'nominal';

    const remote = p === 'critical' ? 4 : degraded ? 6 : 10;
    // Never more than one local generation on <=18GB; the second one always loses.
    const local = p === 'critical' ? 0 : (this.totalGb <= 18 ? 1 : 2);
    let background = p === 'critical' ? 0
      : degraded ? 1
      : Math.max(1, Math.min(3, CORES.efficiency - 2));

    if (isBattery && background > 1) {
      background = Math.max(1, background - 1);
    }

    return { remote, local, background, pressure: p, thermal, powerSource: this.state.powerSource };
  }

  /**
   * Wrap a command with a macOS QoS level via taskpolicy.
   * qosLevel: 'interactive' | 'initiated' | 'utility' | 'background'
   */
  wrapCommand(qosLevel, command, args = []) {
    if (!IS_DARWIN) return { command, args };
    const flag = QOS_FLAGS[qosLevel] || QOS_FLAGS.background;
    return { command: '/usr/sbin/taskpolicy', args: [flag, command, ...args] };
  }

  /**
   * Wrap a command so it runs at background QoS — macOS then prefers the efficiency
   * cluster and throttles its IO, keeping indexing off the cores serving the UI.
   * `taskpolicy -b` is the supported userland entry point for this.
   */
  backgroundCommand(command, args = []) {
    return this.wrapCommand('background', command, args);
  }

  /**
   * Apply Quality of Service level to a specific running PID on macOS.
   * qosLevel: 'interactive' | 'initiated' | 'utility' | 'background'
   */
  applyProcessQoS(pid, qosLevel = 'background') {
    if (!IS_DARWIN || !pid) return false;
    const flag = QOS_FLAGS[qosLevel] || QOS_FLAGS.background;
    try {
      execFileSync('/usr/sbin/taskpolicy', [flag, '-p', String(pid)], { timeout: 2000 });
      return true;
    } catch (err) {
      return false;
    }
  }

  /**
   * Provide actionable advice to the MoA layer on managing Ollama's memory context.
   * On 16GB Macs, holding two large models (e.g. coder + general) can trigger swap
   * and destroy performance. This advises on what to keep and what to evict.
   */
  getOllamaAdvice(currentModels = []) {
    if (!IS_DARWIN || this.totalGb >= 32) return { action: 'none', keep: currentModels, maxConcurrent: 2 };

    const p = this.state.pressure;
    // Hard cap for 8/16GB Macs — do not try to run parallel requests locally
    const maxConcurrent = p === 'critical' ? 0 : 1;

    if (p === 'critical') {
      // Memory is exhausted — evict EVERYTHING. Unload all models.
      return { action: 'evict_all', keep: [], evict: currentModels, maxConcurrent };
    }
    
    if (p === 'elevated' && currentModels.length > 1) {
      // Memory is getting tight, drop everything except the primary coder model
      const keep = currentModels.filter(m => m.includes('coder') || m.includes('llama3'));
      const topModel = keep.length > 0 ? [keep[0]] : [currentModels[0]];
      const evict = currentModels.filter(m => m !== topModel[0]);
      return { action: 'evict_some', keep: topModel, evict, maxConcurrent };
    }

    // Normal pressure — we can afford to preload/keep the coder model warm
    return { action: 'none', keep: currentModels, evict: [], maxConcurrent };
  }

  /** Drop THIS process's already-running work to background priority (best effort). */
  demoteSelf() {
    return this.applyProcessQoS(process.pid, 'background');
  }
}

const runtime = new MacRuntime();

module.exports = runtime;
module.exports.IS_DARWIN = IS_DARWIN;
module.exports.IS_APPLE_SILICON = IS_DARWIN && IS_ARM;
module.exports.CORES = CORES;


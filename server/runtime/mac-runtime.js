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
const fs = require('fs');
const { execFile, execFileSync } = require('child_process');
const logger = require('../logger');
const settings = require('../settings');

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
const LOAD_LEVELS = { idle: 0, busy: 1, saturated: 2 };

// ─── Darwin QoS via taskpolicy(8) ────────────────────────────────────────────
// The actual taskpolicy(8) grammar, verified against the binary on this machine:
//
//   spawn:       taskpolicy [-c utility|background|maintenance] [-b] [-t tier] [-l tier] <prog> [args…]
//   running pid: taskpolicy [-b|-B] [-t tier] [-l tier] -p <pid>
//
// There is no `-u` and no `-i`, and `-m` takes a *memory limit in MiB* — so a wrapper
// built from those exits 64 (EX_USAGE) and never execs the program at all. That turns
// "optimized" into "silently broken", which is exactly what happened to the code
// executor, so PROBE_TASKPOLICY below checks every clamp before we depend on it.
//
// Measured here (M5, 3e8-iteration integer loop, idle machine):
//   default / -c utility → ~1.01s  (performance cluster)
//   -c background / -b   → ~3.5s   (efficiency cluster, ~3.4× slower)
// The background clamp genuinely relocates work onto the E-cores. That is the whole
// point: indexing and subprocess work stops competing with the request being streamed
// and stops driving the package power that heats the machine.
//
// Userland can only ever *lower* QoS — nothing here can promote a process to
// user-interactive — so the interactive/initiated levels deliberately wrap nothing
// rather than pretending to boost.
const TASKPOLICY = '/usr/sbin/taskpolicy';
const QOS_ARGS = {
  interactive: null,                                    // default priority: no wrapper
  initiated:   null,                                    // ditto — cannot raise from userland
  utility:     ['-c', 'utility'],                       // P-cores while free, yields under load
  background:  ['-c', 'background', '-b', '-t', '1'],   // E-cores + throttled disk IO
  maintenance: ['-c', 'maintenance', '-b', '-t', '1'],  // lowest tier, opportunistic only
};

// ─── Kernel-enforced containment ─────────────────────────────────────────────
// QoS decides *where* work runs. Containment decides how much damage it can do. Both
// come from the same tool, and on a 16GB unified-memory machine the second matters more:
// there is no discrete VRAM to absorb a mistake, so one runaway subprocess pushes the
// GPU, the OS, the browser and Ollama into the compressor together.
//
//   -m <MiB>       hard memory ceiling, enforced by the kernel rather than by us
//                  polling and hoping. Measured: an allocation loop capped at 300MB died
//                  there; uncapped it reached 4GB and kept going.
//   -P kill        what happens on exhaustion. Explicit beats the default.
//   -j <band>      jetsam priority. macOS kills low bands FIRST under memory pressure,
//                  so putting helpers below the server means the kernel sacrifices a
//                  code-exec sandbox instead of the thing serving your request.
//
// Bands are deliberately low. Generated model code is the most likely thing to misbehave
// and the cheapest thing to lose — losing it prints an error, losing the server drops
// the stream you are watching.
// Ceilings are user-owned (Settings → Memory); the jetsam bands are not, because their
// ordering is the whole point — helpers must sit below the server so the kernel
// sacrifices a sandbox rather than the process streaming your answer.
const CONTAINMENT = {
  // The user is watching this one, so it gets the most room — but a matplotlib script
  // that allocates forever still dies before the machine starts swapping.
  exec: { setting: 'memory.execCeilingMb', jetsam: 3 },
  // Indexing and embedding: bounded, and first in line to be sacrificed.
  background: { setting: 'memory.backgroundCeilingMb', jetsam: 1 },
  // Swarm interns are real work, so they get headroom, but still below the server.
  intern: { setting: 'memory.internCeilingMb', jetsam: 5 },
};

// One-time capability probe. If any clamp we intend to use is rejected we disable
// wrapping entirely and run commands bare — a slightly hotter Mac beats a feature that
// stops every subprocess from running.
function probeTaskpolicy() {
  if (!IS_DARWIN) return { qos: false, containment: false };
  let qos = false;
  try {
    if (!fs.existsSync(TASKPOLICY)) return { qos: false, containment: false };
    for (const args of Object.values(QOS_ARGS)) {
      if (!args) continue;
      execFileSync(TASKPOLICY, [...args, '/usr/bin/true'], { timeout: 2000, stdio: 'ignore' });
    }
    qos = true;
  } catch (err) {
    return { qos: false, containment: false };
  }
  // Containment is probed separately: an older macOS could accept the QoS clamps but not
  // -m/-P/-j, and losing containment should not cost us QoS as well.
  let containment = false;
  try {
    execFileSync(TASKPOLICY, ['-m', '256', '-P', 'kill', '-j', '3', '/usr/bin/true'], { timeout: 2000, stdio: 'ignore' });
    containment = true;
  } catch (err) {
    containment = false;
  }
  return { qos, containment };
}
const PROBE = probeTaskpolicy();
const TASKPOLICY_OK = PROBE.qos;
const CONTAINMENT_OK = PROBE.containment;
if (IS_DARWIN && !TASKPOLICY_OK) {
  logger.warn('taskpolicy QoS unavailable — subprocesses will run unwrapped', { path: TASKPOLICY });
}

class MacRuntime {
  constructor() {
    this.totalGb = TOTAL_GB;
    this.cores = CORES;

    // Last sampled state. Defaults are deliberately optimistic so a cold start (or a
    // non-Darwin host) never blocks work before the first sample lands.
    this.state = {
      sampledAt: 0,
      freePercent: 100,          // kern.memorystatus_level
      availableGb: TOTAL_GB,     // free + inactive + speculative + purgeable
      swapUsedMb: 0,
      compressedGb: 0,
      pageouts: 0,
      pageoutsDelta: 0,
      kernelPressure: 'normal',  // kern.memorystatus_vm_pressure_level, the kernel's own verdict
      pressure: 'normal',
      thermalLimitPercent: 100,  // pmset CPU_Speed_Limit; <100 means throttled
      thermal: 'nominal',
      loadAvg1: 0,
      cpuSaturation: 0,          // loadAvg1 / logical cores; 1.0 == fully committed
      load: 'idle',              // 'idle' | 'busy' | 'saturated'
      powerSource: 'ac',         // 'ac' | 'battery' | 'unknown'
      lowPowerMode: false,       // macOS Low Power Mode — the user asked for less heat and power
      supported: IS_DARWIN,
      sampleForks: 0,            // processes forked by the last sample (observability)
      intervalMs: 0,
    };

    this._listeners = new Set();
    this._timer = null;
    this._sampling = false;
    this._lastPageouts = 0;
    this._tick = 0;
    this._lastActivityAt = 0;
    this._forkTotal = 0;
    this._startedAt = 0;

    // ── Sampling cadence ─────────────────────────────────────────────────────
    // The governor is supposed to keep the machine cool, so it must not be a load
    // source itself. The previous shape forked five short-lived processes every 5s —
    // 60 forks/minute, forever, including on battery with nobody using the app.
    //
    // Now the hot path is a single `sysctl` fork carrying every number we need often
    // (free %, kernel pressure level, swap, compressor). The costlier probes are
    // staged across ticks because they describe things that simply do not change
    // that fast: vm_stat every 3rd tick, thermal every 6th, power source every 12th.
    // Combined with idle backoff that is ~5 forks/minute at rest, a ~92% reduction.
    this.ACTIVITY_WINDOW_MS = 60000;   // "someone is using the app" memory
    this.VM_STAT_EVERY = 3;
    this.THERMAL_EVERY = 6;
    this.POWER_EVERY = 12;

    this.SWAP_ELEVATED_MB = 2048;
    this.SWAP_CRITICAL_MB = 4096;
    // Hysteresis. Readings wander a point or two either side of any threshold (free
    // memory went 29 → 31 → 30 → 31% under the Battery saver's 30% line), and without a
    // margin the state flipped every 5-20 seconds, logging a warning and switching local
    // models and background work on and off each time. Getting worse still applies at
    // once; getting better has to clear the threshold by a margin and hold for a while.
    this.FREE_MARGIN = 5;           // percentage points above a free-memory threshold
    this.LOAD_MARGIN = 0.85;        // fraction of a CPU threshold to fall below
    this.MIN_DWELL_MS = 20000;      // least time in a state before stepping down
    this._pressureAt = 0;
    this._loadAt = 0;
    // CPU saturation, as a multiple of logical cores. Sustained saturation is what
    // actually heats an Apple Silicon package, and unlike CPU_Speed_Limit it is
    // readable for free from os.loadavg(). LOAD_BUSY tracks the user-set saturation
    // point rather than being a second dial nobody asked for.
    this._applySettings();
    // Re-read on every change so the settings screen takes effect immediately rather
    // than at the next restart.
    settings.onChange(() => this._applySettings());
  }

  /** Pull the user-owned thresholds out of settings. Called on load and on every change. */
  _applySettings() {
    this.SAMPLE_MS = settings.get('thermal.sampleMs');
    this.IDLE_SAMPLE_MS = settings.get('thermal.idleSampleMs');
    this.FREE_ELEVATED = settings.get('thermal.freeElevatedPercent');
    this.FREE_CRITICAL = settings.get('thermal.freeCriticalPercent');
    this.LOAD_SATURATED = settings.get('thermal.loadSaturated');
    this.LOAD_BUSY = Math.max(0.3, this.LOAD_SATURATED * 0.6);
  }

  start() {
    if (this._timer) return this;
    this.sample().catch(() => {});
    this._schedule();
    logger.info(IS_DARWIN ? 'Mac runtime governor started' : 'Runtime governor started (memory from the OS, no Mac probes)', {
      totalGb: Math.round(this.totalGb),
      performanceCores: CORES.performance,
      efficiencyCores: CORES.efficiency,
      qos: TASKPOLICY_OK ? 'taskpolicy' : 'unavailable',
    });
    return this;
  }

  stop() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  /**
   * Tell the governor a request is in flight. Sampling stays at the fast cadence for
   * ACTIVITY_WINDOW_MS afterwards and then backs off, so an idle laptop is not woken
   * up twelve times a minute to confirm nothing is happening.
   */
  noteActivity() {
    this._lastActivityAt = Date.now();
    return this;
  }

  /** Current sampling interval: fast while busy or under pressure, slow at rest. */
  currentIntervalMs() {
    if (this.state.pressure === 'critical') return Math.max(2000, Math.round(this.SAMPLE_MS / 2));
    if (this.state.pressure === 'elevated' || this.state.load === 'saturated') return this.SAMPLE_MS;
    const active = Date.now() - this._lastActivityAt < this.ACTIVITY_WINDOW_MS;
    return active ? this.SAMPLE_MS : this.IDLE_SAMPLE_MS;
  }

  // A self-rescheduling timeout rather than setInterval, so the cadence can change
  // between ticks instead of being fixed at start().
  _schedule() {
    if (!IS_DARWIN) return;
    const delay = this.currentIntervalMs();
    this.state.intervalMs = delay;
    this._timer = setTimeout(() => {
      this.sample().catch(() => {}).then(() => this._schedule());
    }, delay);
    if (this._timer.unref) this._timer.unref();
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
    const tick = this._tick++;
    try {
      if (!IS_DARWIN) return this._commit(this._samplePortable());
      // One fork covers the fast-moving numbers. `sysctl` with names (not -n) makes the
      // output self-describing, so a missing oid on an older macOS just drops a line
      // instead of silently shifting every value onto the wrong field.
      const wantVmStat = tick % this.VM_STAT_EVERY === 0 || this.state.sampledAt === 0;
      const wantThermal = tick % this.THERMAL_EVERY === 0 || this.state.sampledAt === 0;
      const wantPower = tick % this.POWER_EVERY === 0 || this.state.sampledAt === 0;

      const jobs = [run('/usr/sbin/sysctl', [
        'kern.memorystatus_level',
        'kern.memorystatus_vm_pressure_level',
        'vm.swapusage',
        'vm.compressor_bytes_used',
      ])];
      jobs.push(wantVmStat ? run('/usr/bin/vm_stat', []) : Promise.resolve(''));
      jobs.push(wantThermal ? run('/usr/bin/pmset', ['-g', 'therm']) : Promise.resolve(''));
      jobs.push(wantPower ? run('/usr/bin/pmset', ['-g', 'batt']) : Promise.resolve(''));
      // Low Power Mode is not in `pmset -g batt`; it rides the same slow power cadence.
      jobs.push(wantPower ? run('/usr/bin/pmset', ['-g']) : Promise.resolve(''));

      const [sysctlOut, vmStatOut, thermOut, battOut, pmsetOut] = await Promise.all(jobs);

      const next = { ...this.state, sampledAt: Date.now(), supported: true };
      next.sampleForks = 1 + (wantVmStat ? 1 : 0) + (wantThermal ? 1 : 0) + (wantPower ? 2 : 0);
      this._forkTotal += next.sampleForks;
      if (!this._startedAt) this._startedAt = Date.now();

      const oid = (name) => {
        const m = new RegExp(`^${name.replace(/\./g, '\\.')}:\\s*(.+)$`, 'm').exec(sysctlOut);
        return m ? m[1].trim() : null;
      };

      // kern.memorystatus_level is the same number memory_pressure -Q prints as
      // "System-wide memory free percentage", without paying for that binary.
      const freeRaw = oid('kern.memorystatus_level');
      if (freeRaw !== null) {
        const v = parseInt(freeRaw, 10);
        if (Number.isFinite(v)) next.freePercent = v;
      }

      // The kernel's own pressure verdict: 1 normal, 2 warn, 4 critical. Worth having
      // alongside our thresholds because it reflects decisions we cannot see.
      const kp = parseInt(oid('kern.memorystatus_vm_pressure_level') || '', 10);
      next.kernelPressure = kp >= 4 ? 'critical' : kp >= 2 ? 'warn' : 'normal';

      const swapRaw = oid('vm.swapusage');
      const swapMatch = swapRaw && /used\s*=\s*([\d.]+)M/i.exec(swapRaw);
      if (swapMatch) next.swapUsedMb = parseFloat(swapMatch[1]);

      const compBytes = parseInt(oid('vm.compressor_bytes_used') || '', 10);
      if (Number.isFinite(compBytes)) next.compressedGb = compBytes / BYTES_PER_GB;

      // Free: no fork at all. On Apple Silicon pmset almost never reports a speed limit,
      // so sustained CPU saturation is the signal that actually tracks package heat.
      next.loadAvg1 = os.loadavg()[0];
      const logical = CORES.performance + CORES.efficiency;
      next.cpuSaturation = logical > 0 ? next.loadAvg1 / logical : 0;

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

      // pmset prints CPU_Speed_Limit only while the SoC is actually being held back —
      // and on Apple Silicon that is rare, which is why `load` above carries most of the
      // thermal signal. Only re-evaluate on ticks that actually ran pmset; otherwise a
      // skipped tick would clear a live throttle back to nominal.
      if (wantThermal) {
        const speedMatch = /CPU_Speed_Limit\s*=\s*(\d+)/i.exec(thermOut);
        next.thermalLimitPercent = speedMatch ? parseInt(speedMatch[1], 10) : 100;
        next.thermal = next.thermalLimitPercent >= 100 ? 'nominal'
          : next.thermalLimitPercent >= 70 ? 'throttled' : 'severe';
      }

      if (wantPower && battOut) {
        next.powerSource = /Battery Power/i.test(battOut) ? 'battery' : 'ac';
      }
      if (wantPower && pmsetOut) {
        const m = /lowpowermode\s+(\d)/i.exec(pmsetOut);
        next.lowPowerMode = !!(m && m[1] === '1');
        if (next.lowPowerMode !== this.state.lowPowerMode) {
          logger.info('Low Power Mode changed', { lowPowerMode: next.lowPowerMode });
          this._notify('change', next);
        }
      }

      return this._commit(next);
    } finally {
      this._sampling = false;
    }
  }

  /** Windows and Linux: what Node can see for free (no forks). Pressure follows free memory. */
  _samplePortable() {
    const next = { ...this.state, sampledAt: Date.now(), supported: false, sampleForks: 0 };
    if (!this._startedAt) this._startedAt = Date.now();
    const total = os.totalmem();
    const free = os.freemem();
    next.freePercent = total ? Math.round((free / total) * 100) : 100;
    next.availableGb = free / BYTES_PER_GB;
    next.loadAvg1 = os.loadavg()[0];          // 0 on Windows, which has no load average
    const logical = CORES.performance + CORES.efficiency;
    next.cpuSaturation = logical > 0 ? next.loadAvg1 / logical : 0;
    return next;
  }

  /** Settle the new sample's states (with hysteresis), log real changes, store it. */
  _commit(next, now = Date.now()) {
    const first = !this.state.sampledAt;
    next.pressure = first ? this._classify(next) : this._settle('pressure', this.state.pressure, this._classify(next), this._classify(next, true), now);
    next.load = first ? this._classifyLoad(next.cpuSaturation) : this._settle('load', this.state.load, this._classifyLoad(next.cpuSaturation), this._classifyLoad(next.cpuSaturation, true), now);

    const pressureChanged = next.pressure !== this.state.pressure;
    const thermalChanged = next.thermal !== this.state.thermal;
    const loadChanged = next.load !== this.state.load;

    if (pressureChanged) {
      logger.warn('Memory pressure changed', {
        from: this.state.pressure, to: next.pressure,
        freePercent: next.freePercent, swapUsedMb: Math.round(next.swapUsedMb || 0),
        availableGb: Number((next.availableGb || 0).toFixed(1)),
      });
    }
    if (thermalChanged) {
      logger.warn('Thermal state changed', { from: this.state.thermal, to: next.thermal, speedLimit: next.thermalLimitPercent });
    }
    if (loadChanged && next.load !== 'idle') {
      logger.warn('CPU saturation changed', { from: this.state.load, to: next.load, loadAvg1: Number((next.loadAvg1 || 0).toFixed(2)), cores: CORES.performance + CORES.efficiency });
    }

    this.state = next;
    if (pressureChanged || thermalChanged || loadChanged) this._notify('change', this.state);
    return next;
  }

  /**
   * Worse applies at once. Better applies only when the reading is better even with the
   * margin (`clear`) and the current state has held for MIN_DWELL_MS.
   */
  _settle(kind, current, raw, clear, now) {
    const rank = kind === 'pressure' ? LEVELS : LOAD_LEVELS;
    const at = kind === 'pressure' ? '_pressureAt' : '_loadAt';
    if (rank[raw] > rank[current]) { this[at] = now; return raw; }
    if (rank[raw] < rank[current] && rank[clear] < rank[current] && now - this[at] >= this.MIN_DWELL_MS) {
      this[at] = now;
      return clear;
    }
    return current;
  }

  /** Pressure tier for a sample. `clear` asks with the margin, for stepping down. */
  _classify(s, clear = false) {
    const m = clear ? this.FREE_MARGIN : 0;
    const k = clear ? 0.85 : 1;
    if (s.freePercent <= this.FREE_CRITICAL + m || s.swapUsedMb >= this.SWAP_CRITICAL_MB * k
      || s.pageoutsDelta > 5000 * k || s.kernelPressure === 'critical') return 'critical';
    if (s.freePercent <= this.FREE_ELEVATED + m || s.swapUsedMb >= this.SWAP_ELEVATED_MB * k
      || s.pageoutsDelta > 1000 * k || s.kernelPressure === 'warn') return 'elevated';
    return 'normal';
  }

  /** CPU tier from saturation (load average per core). `clear` asks with the margin. */
  _classifyLoad(sat, clear = false) {
    const k = clear ? this.LOAD_MARGIN : 1;
    return sat >= this.LOAD_SATURATED * k ? 'saturated' : sat >= this.LOAD_BUSY * k ? 'busy' : 'idle';
  }

  /** Cheap synchronous read of the last sample — safe to call per-request. */
  snapshot() {
    return {
      ...this.state,
      totalGb: this.totalGb,
      cores: this.cores,
      arch: process.arch,
      platform: process.platform,
      appleSilicon: IS_DARWIN && IS_ARM,
      qosSupported: TASKPOLICY_OK,
    };
  }

  /** Alias for snapshot() for backwards compatibility with API routes */
  getState() {
    return this.snapshot();
  }

  /**
   * Should routing prefer remote cloud APIs over local Ollama models?
   * Local generation is the single hottest thing this app can do — it pins the GPU and
   * the memory bus for the whole request. Under memory pressure, an actual thermal
   * throttle, or sustained CPU saturation, a hosted provider is both faster and cooler.
   */
  shouldPreferRemote() {
    if (!IS_DARWIN) return false;
    // Low Power Mode is the user telling the Mac to run cool and frugal; local generation
    // is the opposite of that.
    return this.state.pressure !== 'normal'
      || this.state.thermal !== 'nominal'
      || this.state.load === 'saturated'
      || !!this.state.lowPowerMode;
  }

  /** How many GB can we afford for an Ollama model right now? */
  getOllamaModelBudget(headroomGb) {
    if (!IS_DARWIN) return 16;
    const reserve = headroomGb != null ? headroomGb : settings.get('memory.modelReserveGb');
    return Math.max(0, this.state.availableGb - reserve);
  }

  atLeast(level) {
    return LEVELS[this.state.pressure] >= LEVELS[level];
  }

  /**
   * May we resident another local model of roughly `sizeGb`?
   * Requires the model to fit in currently-available memory with a headroom margin
   * for the OS and the app itself, and refuses outright under critical pressure.
   */
  canLoadModel(sizeGb, { headroomGb } = {}) {
    if (headroomGb == null) headroomGb = settings.get('memory.modelReserveGb');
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
    const load = this.state.load;
    const isBattery = this.state.powerSource === 'battery';
    const degraded = p !== 'normal' || thermal !== 'nominal' || load === 'saturated';

    // Ceilings are user-owned; pressure only ever scales them DOWN from what was asked
    // for, so the settings screen is an upper bound rather than an override of the
    // governor.
    const maxRemote = settings.get('cpu.maxRemoteConcurrency');
    const maxLocal = settings.get('cpu.maxLocalConcurrency');
    const maxBackground = settings.get('cpu.maxBackgroundConcurrency');

    const remote = p === 'critical' ? Math.min(4, maxRemote) : degraded ? Math.min(6, maxRemote) : maxRemote;
    // A saturated SoC gets no local generation — that request belongs on a hosted
    // provider, which is both cooler and faster.
    const lowPower = !!this.state.lowPowerMode;
    const local = (p === 'critical' || load === 'saturated' || lowPower) ? 0 : maxLocal;
    let background = p === 'critical' ? 0
      : degraded ? Math.min(1, maxBackground)
      : maxBackground;

    // Background work is the first thing to give up when the machine is already busy or
    // running off the battery: it is the least urgent and the easiest to defer.
    if (load !== 'idle' && background > 1) background = 1;
    if (isBattery && settings.get('cpu.reduceOnBattery') && background > 1) background = Math.max(1, background - 1);
    if (lowPower && background > 1) background = 1;

    return { remote, local, background, pressure: p, thermal, load, powerSource: this.state.powerSource, lowPowerMode: lowPower };
  }

  /**
   * The QoS a workload should run at *right now*. Foreground work keeps default
   * priority on a healthy machine and steps down as pressure or thermals rise, so a
   * busy Mac stops handing P-core time — and package power — to work nobody is
   * watching.
   *   'foreground' — the user pressed a button and is waiting (code exec, previews)
   *   'batch'      — useful but unwatched (swarm interns, MoA side tasks)
   *   'background' — housekeeping (indexing, embedding)
   */
  qosFor(kind = 'batch') {
    const degraded = this.state.pressure !== 'normal'
      || this.state.thermal !== 'nominal'
      || this.state.load !== 'idle'
      || !!this.state.lowPowerMode;
    const hot = this.state.pressure === 'critical'
      || this.state.thermal === 'severe'
      || this.state.load === 'saturated';
    if (kind === 'background') return hot ? 'maintenance' : settings.get('cpu.backgroundQos');
    if (kind === 'batch') return degraded ? 'background' : 'utility';
    return degraded ? 'utility' : 'interactive';
  }

  /**
   * Wrap a command with a macOS QoS clamp. Returns the command untouched for levels
   * that cannot be expressed (interactive/initiated) or when the probe failed, so the
   * caller can always spawn the result verbatim.
   * qosLevel: 'interactive' | 'initiated' | 'utility' | 'background' | 'maintenance'
   */
  wrapCommand(qosLevel, command, args = [], opts = {}) {
    const level = qosLevel in QOS_ARGS ? qosLevel : 'background';
    const clamp = QOS_ARGS[level] || [];

    // Containment is independent of QoS: a foreground code-exec run wants full P-core
    // priority AND a hard memory ceiling. Scaling the ceiling by what is actually free
    // means the same script is allowed more room on an idle machine than on a loaded one.
    const contain = opts.contain ? CONTAINMENT[opts.contain] : null;
    const guard = [];
    if (contain && CONTAINMENT_OK) {
      const budgetMb = Math.round(Math.max(256, Math.min(
        settings.get(contain.setting),
        (this.state.availableGb - settings.get('memory.modelReserveGb')) * 1024,
      )));
      guard.push('-m', String(opts.memoryLimitMb || budgetMb));
      guard.push('-P', 'kill');
      guard.push('-j', String(contain.jetsam));
    }

    if (!TASKPOLICY_OK || (!clamp.length && !guard.length)) {
      return { command, args, qos: level, wrapped: false, contained: false };
    }
    return {
      command: TASKPOLICY,
      args: [...clamp, ...guard, command, ...args],
      qos: level,
      wrapped: true,
      contained: guard.length > 0,
      memoryLimitMb: guard.length ? Number(guard[guard.indexOf('-m') + 1]) : null,
    };
  }

  /**
   * Wrap a command so it runs at background QoS — macOS then prefers the efficiency
   * cluster and throttles its IO, keeping indexing off the cores serving the UI.
   */
  backgroundCommand(command, args = []) {
    return this.wrapCommand('background', command, args);
  }

  /**
   * Retune an already-running pid. taskpolicy only accepts -b/-B/-t/-l with -p: a QoS
   * clamp can't be applied after exec, so the two reachable states are darwin-background
   * (E-cores, throttled IO) and normal. Levels at or below background demote; anything
   * above pulls the process back out.
   */
  applyProcessQoS(pid, qosLevel = 'background') {
    if (!IS_DARWIN || !TASKPOLICY_OK || !pid) return false;
    const demote = qosLevel === 'background' || qosLevel === 'maintenance';
    const args = demote ? ['-b', '-t', '1', '-p', String(pid)] : ['-B', '-p', String(pid)];
    try {
      execFileSync(TASKPOLICY, args, { timeout: 2000, stdio: 'ignore' });
      return true;
    } catch (err) {
      return false;
    }
  }

  /** Is the QoS machinery actually usable on this host? Surfaced by /api/runtime. */
  qosSupported() {
    return TASKPOLICY_OK;
  }

  /** Can the kernel enforce memory ceilings and jetsam bands on what we spawn? */
  containmentSupported() {
    return CONTAINMENT_OK;
  }

  /** The containment profile a workload would get right now, for reporting. */
  containmentFor(kind) {
    const c = CONTAINMENT[kind];
    if (!c || !CONTAINMENT_OK) return null;
    const ceilingMb = settings.get(c.setting);
    return {
      kind,
      memoryLimitMb: Math.round(Math.max(256, Math.min(ceilingMb, (this.state.availableGb - settings.get('memory.modelReserveGb')) * 1024))),
      ceilingMb,
      jetsamBand: c.jetsam,
      onExhaustion: 'kill',
    };
  }

  /**
   * What the governor has actually cost the machine since start, measured rather than
   * assumed. A watchdog that quietly becomes the thing it watches for is worse than no
   * watchdog, so this is reported alongside everything else.
   */
  samplerStats() {
    const elapsedMs = this._startedAt ? Date.now() - this._startedAt : 0;
    const minutes = elapsedMs / 60000;
    return {
      intervalMs: this.state.intervalMs,
      forksLastSample: this.state.sampleForks,
      forksTotal: this._forkTotal,
      uptimeMin: Number(minutes.toFixed(2)),
      forksPerMinute: minutes > 0.05 ? Number((this._forkTotal / minutes).toFixed(2)) : null,
    };
  }

  /**
   * Provide actionable advice to the MoA layer on managing Ollama's memory context.
   * On 16GB Macs, holding two large models (e.g. coder + general) can trigger swap
   * and destroy performance. This advises on what to keep and what to evict.
   */
  getOllamaAdvice(currentModels = []) {
    const configuredMax = settings.get('local.maxLoadedModels');
    if (!IS_DARWIN || this.totalGb >= 32) return { action: 'none', keep: currentModels, maxConcurrent: configuredMax };

    const p = this.state.pressure;
    // Hard cap for 8/16GB Macs — do not try to run parallel requests locally
    const maxConcurrent = p === 'critical' ? 0 : configuredMax;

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


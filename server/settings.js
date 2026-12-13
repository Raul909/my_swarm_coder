'use strict';

// ─── Resource settings ───────────────────────────────────────────────────────
// One place that answers "how much of this Mac is the IDE allowed to use?", owned by the
// user rather than by scattered constants and env vars.
//
// Three rules make this trustworthy rather than decorative:
//
//   1. Defaults are derived from the machine, not hardcoded. A 16GB laptop and a 64GB
//      desktop should not start from the same numbers, and a user should rarely need to
//      touch this at all.
//   2. Every value is clamped to a range the app can actually honour. A settings screen
//      that lets you ask for a 64GB heap on a 16GB machine is a bug report generator.
//   3. Nothing is stored that is not read. Each key below names the subsystem that
//      consumes it, and `live: false` marks the few that genuinely need a restart
//      (V8 heap size can only be set at process start) so the UI can say so honestly
//      instead of silently doing nothing.
//
// Precedence: an explicit user setting wins, then the environment variable, then the
// machine-derived default. The UI shows which of the three each value came from — an
// env var quietly overriding what someone just typed is exactly the kind of thing that
// makes people distrust a settings screen.

const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('./logger');

const FILE = require('./paths').state('settings.json');
const BYTES_PER_GB = 1073741824;

const TOTAL_GB = os.totalmem() / BYTES_PER_GB;
const LOGICAL = os.availableParallelism ? os.availableParallelism() : os.cpus().length;

// What this machine is. Defaults and presets are derived from it, so it has to be right
// on every platform: Apple Silicon reports its real performance / efficiency split and
// chip name; anything else has plain cores and no efficiency cluster to steer work onto
// (an invented 50/50 split used to show "4P + 4E cores" on an ordinary PC).
function detectHardware() {
  const hw = {
    platform: process.platform, arch: process.arch, totalGb: TOTAL_GB, logicalCores: LOGICAL,
    hybrid: false, performance: LOGICAL, efficiency: 0, chip: (os.cpus()[0] || {}).model || null,
  };
  if (process.platform !== 'darwin') return hw;
  try {
    const { execFileSync } = require('child_process');
    const sysctl = (k) => execFileSync('/usr/sbin/sysctl', ['-n', k], { encoding: 'utf8', timeout: 2000 }).trim();
    const p = parseInt(sysctl('hw.perflevel0.logicalcpu'), 10);
    const e = parseInt(sysctl('hw.perflevel1.logicalcpu'), 10);
    if (Number.isFinite(p) && Number.isFinite(e) && p > 0) Object.assign(hw, { hybrid: e > 0, performance: p, efficiency: e });
    try { hw.chip = sysctl('machdep.cpu.brand_string') || hw.chip; } catch (err) { /* keep os.cpus() */ }
  } catch (err) { /* sysctl unavailable: plain cores */ }
  return hw;
}
const HARDWARE = detectHardware();
// Kept in this shape for the rest of the code: on a machine without an efficiency
// cluster, "efficiency" is the share of cores background work may use.
const CORES = HARDWARE.hybrid
  ? { performance: HARDWARE.performance, efficiency: HARDWARE.efficiency }
  : { performance: LOGICAL, efficiency: 0 };
// How many cores background work (indexing, embeddings) may occupy: the efficiency
// cluster on Apple Silicon, half the cores elsewhere.
const BACKGROUND_CORES = HARDWARE.hybrid ? HARDWARE.efficiency : Math.max(1, Math.floor(LOGICAL / 2));

const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.round(v)));

// How much unified memory the IDE may treat as its own. The rest is deliberately left
// for the OS, a browser, and whatever local model the user wants resident.
const APP_MEMORY_BUDGET_GB = Math.max(1.5, TOTAL_GB * 0.35);

const SCHEMA = [
  // ── Memory ────────────────────────────────────────────────────────────────
  {
    key: 'memory.heapMb', group: 'memory', label: 'Node heap limit', unit: 'MB',
    type: 'int', min: 512, max: Math.round(TOTAL_GB * 1024 * 0.6), step: 256,
    default: TOTAL_GB <= 10 ? 1024 : TOTAL_GB <= 18 ? 2048 : TOTAL_GB <= 36 ? 3072 : 4096,
    env: 'SWARM_HEAP_MB', live: false, consumer: 'scripts/launch.js',
    help: 'Ceiling for the server process itself. V8 would otherwise take ~26% of total memory before collecting seriously — on a machine that also has to fit a local model.',
  },
  {
    key: 'memory.execCeilingMb', group: 'memory', label: 'Generated-code memory ceiling', unit: 'MB',
    type: 'int', min: 128, max: clampInt(APP_MEMORY_BUDGET_GB * 1024, 512, 8192), step: 128,
    default: clampInt(Math.min(1536, APP_MEMORY_BUDGET_GB * 1024 * 0.5), 256, 4096),
    live: true, consumer: 'server/code-executor.js',
    help: 'Kernel-enforced limit on code the model writes and you run. Exceeding it kills that process only.',
  },
  {
    key: 'memory.backgroundCeilingMb', group: 'memory', label: 'Indexing memory ceiling', unit: 'MB',
    type: 'int', min: 128, max: 4096, step: 128,
    default: clampInt(Math.min(1024, APP_MEMORY_BUDGET_GB * 1024 * 0.35), 256, 2048),
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Ceiling for embedding and folder indexing subprocesses.',
  },
  {
    key: 'memory.internCeilingMb', group: 'memory', label: 'Swarm intern memory ceiling', unit: 'MB',
    type: 'int', min: 256, max: 8192, step: 256,
    default: clampInt(Math.min(3072, APP_MEMORY_BUDGET_GB * 1024), 512, 6144),
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Ceiling for each parallel swarm session.',
  },
  {
    key: 'memory.modelReserveGb', group: 'memory', label: 'Memory reserved for local models', unit: 'GB',
    type: 'float', min: 0, max: Math.max(1, Math.round(TOTAL_GB - 4)), step: 0.5,
    default: TOTAL_GB <= 18 ? 2.5 : 4,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Headroom kept free when deciding whether an Ollama model fits. Raise it if the machine feels sluggish while a model is loaded.',
  },
  {
    key: 'memory.vectorMaxDocs', group: 'memory', label: 'Max indexed chunks per project', unit: 'chunks',
    type: 'int', min: 500, max: 50000, step: 500, default: 6000,
    live: true, consumer: 'server/vector/store.js',
    help: 'Each chunk is 384 float32s — about 1.5KB. 6000 chunks is ~8.8MB and fits the performance cluster cache.',
  },

  // ── CPU & concurrency ─────────────────────────────────────────────────────
  {
    key: 'cpu.maxRemoteConcurrency', group: 'cpu', label: 'Concurrent cloud requests', unit: 'requests',
    type: 'int', min: 1, max: 32, step: 1, default: 10,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Network-bound, so this is about provider rate limits rather than the SoC.',
  },
  {
    key: 'cpu.maxLocalConcurrency', group: 'cpu', label: 'Concurrent local generations', unit: 'requests',
    type: 'int', min: 0, max: 4, step: 1, default: TOTAL_GB <= 18 ? 1 : 2,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Local generation saturates the GPU and the memory bus. On 16GB a second concurrent run roughly halves both. 0 disables local inference.',
  },
  {
    key: 'cpu.maxBackgroundConcurrency', group: 'cpu', label: 'Background workers', unit: 'workers',
    type: 'int', min: 0, max: Math.max(1, BACKGROUND_CORES), step: 1,
    default: Math.max(1, Math.min(3, BACKGROUND_CORES - 2)),
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: HARDWARE.hybrid
      ? `Indexing and embedding, clamped to the efficiency cluster (${HARDWARE.efficiency} efficiency cores).`
      : `Indexing and embedding, at low priority (up to ${BACKGROUND_CORES} of ${LOGICAL} cores).`,
  },
  {
    key: 'cpu.backgroundQos', group: 'cpu', label: 'Background priority', unit: '',
    type: 'enum', options: ['utility', 'background', 'maintenance'], default: 'background',
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'background and maintenance both move work to the efficiency cores; utility keeps it eligible for performance cores when they are free.',
  },
  {
    key: 'cpu.reduceOnBattery', group: 'cpu', label: 'Throttle on battery', unit: '',
    type: 'bool', default: true, live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Cut background concurrency when unplugged.',
  },

  // ── Thermal & pressure ────────────────────────────────────────────────────
  {
    key: 'thermal.freeElevatedPercent', group: 'thermal', label: 'Elevated pressure below', unit: '% free',
    type: 'int', min: 5, max: 60, step: 1, default: 22,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Free memory below this starts shedding background work.',
  },
  {
    key: 'thermal.freeCriticalPercent', group: 'thermal', label: 'Critical pressure below', unit: '% free',
    type: 'int', min: 3, max: 40, step: 1, default: 12,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Free memory below this suspends local generation and evicts loaded models.',
  },
  {
    key: 'thermal.loadSaturated', group: 'thermal', label: 'SoC saturated above', unit: '× cores',
    type: 'float', min: 0.5, max: 4, step: 0.1, default: 1.5,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: `Load average as a multiple of the ${LOGICAL} logical cores. This is the heat signal that works on Apple Silicon, where pmset rarely reports throttling.`,
  },
  {
    key: 'thermal.sampleMs', group: 'thermal', label: 'Governor cadence (active)', unit: 'ms',
    type: 'int', min: 1000, max: 60000, step: 1000, default: 5000,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'How often the machine is sampled while requests are in flight.',
  },
  {
    key: 'thermal.idleSampleMs', group: 'thermal', label: 'Governor cadence (idle)', unit: 'ms',
    type: 'int', min: 5000, max: 300000, step: 5000, default: 20000,
    live: true, consumer: 'server/runtime/mac-runtime.js',
    help: 'Slower heartbeat when nothing is happening, so an untouched laptop is left alone.',
  },

  // ── Local models ──────────────────────────────────────────────────────────
  {
    key: 'local.governorEnabled', group: 'local', label: 'Evict models under pressure', unit: '',
    type: 'bool', default: true, env: 'OLLAMA_GOVERNOR', live: true,
    consumer: 'server/runtime/ollama-governor.js',
    help: 'Unload local models when memory runs short instead of letting the machine swap.',
  },
  {
    key: 'local.maxLoadedModels', group: 'local', label: 'Max resident models', unit: 'models',
    type: 'int', min: 1, max: 4, step: 1, default: TOTAL_GB <= 18 ? 1 : 2,
    live: true, consumer: 'server/runtime/ollama-governor.js',
    help: "Ollama's own default is 3, which does not fit alongside the OS and a browser on 16GB.",
  },

  // ── Network ───────────────────────────────────────────────────────────────
  {
    key: 'network.sseFrameMs', group: 'network', label: 'Stream batching window', unit: 'ms',
    type: 'int', min: 0, max: 100, step: 1, default: 16,
    env: 'SSE_FRAME_MS', live: true, consumer: 'server/sse-writer.js',
    help: 'Tokens are flushed together within this window. 16ms is one display frame; 0 disables batching. The first token is never delayed.',
  },
  {
    key: 'network.dnsCacheTtlMs', group: 'network', label: 'DNS cache lifetime', unit: 'ms',
    type: 'int', min: 0, max: 3600000, step: 30000, default: 300000,
    env: 'DNS_CACHE_TTL_MS', live: true, consumer: 'server/net/pool.js',
    help: 'Keeps provider resolution off the libuv threadpool.',
  },
  {
    key: 'network.deepProbeMs', group: 'network', label: 'Provider health probe interval', unit: 'ms',
    type: 'int', min: 60000, max: 3600000, step: 60000, default: 300000,
    env: 'DEEP_PROBE_MS', live: true, consumer: 'server/provider-router.js',
    help: 'Each probe is a real authenticated request against a free tier, and it doubles as the connection warm-up.',
  },

  // ── Context ───────────────────────────────────────────────────────────────
  {
    key: 'context.compressionMode', group: 'context', label: 'Prompt compression', unit: '',
    type: 'enum', options: ['off', 'lite', 'balanced', 'aggressive'], default: 'balanced',
    env: 'COMPRESSION_MODE', live: true, consumer: 'server/context/compressor.js',
    help: 'Only lossless-for-code engines. aggressive additionally middle-elides oversized blocks in old history.',
  },
  {
    key: 'context.routingStrategy', group: 'context', label: 'Routing strategy', unit: '',
    type: 'enum', options: ['auto', 'priority', 'round-robin', 'cost', 'latency', 'lkgp', 'free-first', 'local-first'],
    default: 'auto', env: 'ROUTING_STRATEGY', live: true, consumer: 'server/routing/engine.js',
    help: 'How the router picks between providers when you have not pinned a model.',
  },
];

const BY_KEY = new Map(SCHEMA.map(s => [s.key, s]));

// ── Presets ─────────────────────────────────────────────────────────────────
// One dial for "how much of my Mac may this have", with the individual knobs underneath
// for anyone who wants them. Values are relative to the machine-derived defaults.
const PRESETS = {
  'battery-saver': {
    label: 'Battery saver',
    description: 'Minimum footprint. Background work nearly off, local models evicted eagerly, slow sampling.',
    values: () => ({
      'memory.heapMb': Math.max(512, Math.round(defaultOf('memory.heapMb') * 0.5)),
      'memory.execCeilingMb': Math.round(defaultOf('memory.execCeilingMb') * 0.5),
      'memory.backgroundCeilingMb': Math.round(defaultOf('memory.backgroundCeilingMb') * 0.5),
      'cpu.maxRemoteConcurrency': 4,
      'cpu.maxLocalConcurrency': 0,
      'cpu.maxBackgroundConcurrency': 0,
      'cpu.backgroundQos': 'maintenance',
      'thermal.freeElevatedPercent': 30,
      'thermal.freeCriticalPercent': 18,
      'thermal.loadSaturated': 1.0,
      'thermal.idleSampleMs': 60000,
      'local.maxLoadedModels': 1,
      'context.compressionMode': 'aggressive',
    }),
  },
  balanced: {
    label: 'Balanced',
    description: 'The machine-derived defaults. Sensible for everyday use on this hardware.',
    values: () => ({}),
  },
  performance: {
    label: 'Performance',
    description: 'More concurrency and higher ceilings. Assumes you are plugged in and the IDE is the main thing running.',
    values: () => ({
      'memory.heapMb': Math.round(defaultOf('memory.heapMb') * 1.5),
      'memory.execCeilingMb': Math.round(defaultOf('memory.execCeilingMb') * 1.5),
      'memory.backgroundCeilingMb': Math.round(defaultOf('memory.backgroundCeilingMb') * 1.5),
      'cpu.maxRemoteConcurrency': 16,
      'cpu.maxLocalConcurrency': Math.max(1, defaultOf('cpu.maxLocalConcurrency')),
      'cpu.maxBackgroundConcurrency': Math.max(1, BACKGROUND_CORES - 1),
      'cpu.backgroundQos': 'utility',
      'cpu.reduceOnBattery': false,
      'thermal.freeElevatedPercent': 16,
      'thermal.freeCriticalPercent': 9,
      'thermal.loadSaturated': 2.0,
      'thermal.sampleMs': 3000,
      'thermal.idleSampleMs': 10000,
      'context.compressionMode': 'lite',
    }),
  },
};

function defaultOf(key) {
  const s = BY_KEY.get(key);
  return s ? s.default : undefined;
}

function coerce(spec, raw) {
  if (raw === null || raw === undefined || raw === '') return undefined;
  switch (spec.type) {
    case 'bool': {
      if (typeof raw === 'boolean') return raw;
      const s = String(raw).toLowerCase();
      if (['1', 'true', 'on', 'yes'].includes(s)) return true;
      if (['0', 'false', 'off', 'no'].includes(s)) return false;
      return undefined;
    }
    case 'int': {
      const n = parseInt(raw, 10);
      return Number.isFinite(n) ? clampInt(n, spec.min, spec.max) : undefined;
    }
    case 'float': {
      const n = parseFloat(raw);
      return Number.isFinite(n) ? Math.max(spec.min, Math.min(spec.max, n)) : undefined;
    }
    case 'enum':
      return spec.options.includes(String(raw)) ? String(raw) : undefined;
    default:
      return undefined;
  }
}

/** True when `raw` is a number that lies outside the spec's min..max. */
function outOfRange(spec, raw) {
  if (spec.type !== 'int' && spec.type !== 'float') return false;
  const n = spec.type === 'int' ? parseInt(raw, 10) : parseFloat(raw);
  return Number.isFinite(n) && ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max));
}

class Settings {
  constructor() {
    this.values = {};        // explicit user settings only
    this.preset = 'balanced';
    this._listeners = new Set();
    this._saving = false;
    this._dirty = false;
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(FILE)) return;
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      this.preset = typeof raw.preset === 'string' ? raw.preset : 'balanced';
      // Re-validate on load: the schema's ranges are machine-derived, so a settings file
      // copied from a bigger Mac must be clamped rather than trusted.
      for (const [k, v] of Object.entries(raw.values || {})) {
        const spec = BY_KEY.get(k);
        if (!spec) continue;
        const val = coerce(spec, v);
        if (val !== undefined) this.values[k] = val;
      }
      logger.info('Settings loaded', { preset: this.preset, overrides: Object.keys(this.values).length });
    } catch (e) {
      logger.warn('Settings: load failed, using defaults', { error: e.message });
    }
  }

  save() {
    this._dirty = true;
    if (this._saving) return;
    this._flush();
  }

  // Write to a sibling temp file and rename over the target. rename(2) is atomic within a
  // filesystem, so a process that dies mid-write leaves either the old settings or the
  // new ones — never the half-written file that a plain writeFile can produce, which is
  // exactly what happened once here and cost a config reset.
  _flush() {
    this._saving = true;
    this._dirty = false;
    const done = (err) => {
      this._saving = false;
      if (err) logger.error('Settings: save failed', { error: err.message });
      else if (this._dirty) this._flush();
    };
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const payload = JSON.stringify({ preset: this.preset, values: this.values, updatedAt: Date.now() }, null, 2);
      const tmp = `${FILE}.${process.pid}.tmp`;
      fs.writeFile(tmp, payload, (err) => {
        if (err) return done(err);
        fs.rename(tmp, FILE, (renameErr) => {
          if (renameErr) { try { fs.unlinkSync(tmp); } catch (e) {} }
          done(renameErr);
        });
      });
    } catch (e) {
      done(e);
    }
  }

  /** Synchronous save for process exit, where an async write would not finish. */
  saveNow() {
    if (!this._dirty && !this._saving) return;
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ preset: this.preset, values: this.values, updatedAt: Date.now() }, null, 2));
      fs.renameSync(tmp, FILE);
      this._dirty = false;
    } catch (e) {
      logger.error('Settings: final save failed', { error: e.message });
    }
  }

  /** Effective value: explicit user setting → environment variable → machine default. */
  get(key) {
    const spec = BY_KEY.get(key);
    if (!spec) return undefined;
    if (key in this.values) return this.values[key];
    if (spec.env && process.env[spec.env] !== undefined) {
      const fromEnv = coerce(spec, process.env[spec.env]);
      if (fromEnv !== undefined) return fromEnv;
    }
    return spec.default;
  }

  /** Where a value came from, so the UI never lies about what is in effect. */
  sourceOf(key) {
    const spec = BY_KEY.get(key);
    if (!spec) return 'unknown';
    if (key in this.values) return 'user';
    if (spec.env && process.env[spec.env] !== undefined && coerce(spec, process.env[spec.env]) !== undefined) return 'env';
    return 'default';
  }

  /**
   * Apply a patch. Returns what changed and what was rejected, so a bad value produces a
   * message rather than silence.
   */
  set(patch = {}) {
    const applied = {}, rejected = {}, restartNeeded = [];
    for (const [key, raw] of Object.entries(patch)) {
      const spec = BY_KEY.get(key);
      if (!spec) { rejected[key] = 'unknown setting'; continue; }
      const val = coerce(spec, raw);
      if (val === undefined) {
        rejected[key] = spec.type === 'enum'
          ? `expected one of: ${spec.options.join(', ')}`
          : `expected ${spec.type}${spec.min !== undefined ? ` in ${spec.min}..${spec.max}` : ''}`;
        continue;
      }
      if (this.get(key) !== val) {
        if (spec.live === false) restartNeeded.push(key);
      }
      this.values[key] = val;
      applied[key] = val;
    }
    if (Object.keys(applied).length) {
      this.preset = 'custom';
      this.save();
      this._notify(applied);
      logger.info('Settings changed', { applied: Object.keys(applied).join(', '), preset: this.preset });
    }
    return { applied, rejected, restartNeeded };
  }

  /**
   * Keys of a patch whose number lies outside min..max, with the reason. set() clamps such a
   * value (code and presets rely on that); the HTTP route calls this first so a person typing
   * 99999 gets a clear 400 instead of a silent change (run-and-break-09).
   */
  rangeErrors(patch = {}) {
    const errors = {};
    for (const [key, raw] of Object.entries(patch)) {
      const spec = BY_KEY.get(key);
      if (spec && outOfRange(spec, raw)) errors[key] = `expected ${spec.type} in ${spec.min}..${spec.max}`;
    }
    return errors;
  }

  applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return { error: `unknown preset "${name}"`, presets: Object.keys(PRESETS) };
    this.values = {};
    const patch = preset.values();
    for (const [k, v] of Object.entries(patch)) {
      const spec = BY_KEY.get(k);
      const val = spec && coerce(spec, v);
      if (val !== undefined) this.values[k] = val;
    }
    this.preset = name;
    this.save();
    this._notify(this.values);
    logger.info('Settings preset applied', { preset: name, overrides: Object.keys(this.values).length });
    return { preset: name, values: this.effective() };
  }

  reset(key) {
    if (key) {
      delete this.values[key];
    } else {
      this.values = {};
      this.preset = 'balanced';
    }
    this.save();
    this._notify({});
    return this.effective();
  }

  /** Every effective value, keyed. */
  effective() {
    const out = {};
    for (const s of SCHEMA) out[s.key] = this.get(s.key);
    return out;
  }

  /** Full description for the UI: schema, value, source, and whether it needs a restart. */
  describe() {
    const groups = {};
    for (const s of SCHEMA) {
      (groups[s.group] = groups[s.group] || []).push({
        key: s.key, label: s.label, group: s.group, type: s.type, unit: s.unit,
        min: s.min, max: s.max, step: s.step, options: s.options,
        value: this.get(s.key), default: s.default, source: this.sourceOf(s.key),
        live: s.live !== false, env: s.env || null, consumer: s.consumer, help: s.help,
      });
    }
    return {
      preset: this.preset,
      presets: Object.entries(PRESETS).map(([k, p]) => ({ key: k, label: p.label, description: p.description })),
      machine: {
        totalGb: Number(TOTAL_GB.toFixed(1)),
        logicalCores: LOGICAL,
        hybrid: HARDWARE.hybrid,
        performanceCores: HARDWARE.hybrid ? HARDWARE.performance : LOGICAL,
        efficiencyCores: HARDWARE.hybrid ? HARDWARE.efficiency : 0,
        chip: HARDWARE.chip,
        unifiedMemory: process.platform === 'darwin' && process.arch === 'arm64',
        platform: process.platform,
        arch: process.arch,
      },
      groups,
    };
  }

  onChange(fn) { if (typeof fn === 'function') this._listeners.add(fn); }
  offChange(fn) { this._listeners.delete(fn); }
  _notify(changed) {
    for (const fn of this._listeners) {
      try { fn(changed, this); } catch (e) { logger.warn('Settings listener failed', { error: e.message }); }
    }
  }
}

const settings = new Settings();

// A pending async write must not be lost on exit. SIGINT is not caught here: a listener of
// our own would stop Ctrl-C from ending a process that has no handler (server.js has one and
// exits, which fires 'exit').
process.on('exit', () => { settings.saveNow(); });
process.on('SIGTERM', () => { settings.saveNow(); });
module.exports = settings;
module.exports.SCHEMA = SCHEMA;
module.exports.PRESETS = PRESETS;
module.exports.CORES = CORES;
module.exports.HARDWARE = HARDWARE;
module.exports.BACKGROUND_CORES = BACKGROUND_CORES;
module.exports.TOTAL_GB = TOTAL_GB;
module.exports.FILE = FILE;

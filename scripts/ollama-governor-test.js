#!/usr/bin/env node
'use strict';

// ─── Ollama residency governor tests ─────────────────────────────────────────
// Runs against a fake Ollama so the eviction logic is verifiable whether or not a real
// server is up — and so the pressure states that matter (critical, elevated) can be
// tested without actually exhausting the machine.
// Run with `npm run ollama:check`.

// Throwaway data folder: these checks read and change settings, and must neither touch
// nor depend on the real ones (a user's Battery saver once made them fail, and a run
// once left the user's preset changed).
process.env.SWARM_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'swarm-test-'));
const { OllamaGovernor } = require('../server/runtime/ollama-governor');

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const GB = 1073741824;

// A stand-in for mac-runtime with a settable verdict.
function fakeRuntime({ pressure = 'normal', totalGb = 16, availableGb = 8 } = {}) {
  return {
    totalGb,
    state: { pressure, availableGb },
    on() {},
    getOllamaAdvice(models = []) {
      if (pressure === 'critical') return { action: 'evict_all', keep: [], evict: models, maxConcurrent: 0 };
      if (pressure === 'elevated' && models.length > 1) {
        const keep = models.filter(m => m.includes('coder') || m.includes('llama3'));
        const top = keep.length ? [keep[0]] : [models[0]];
        return { action: 'evict_some', keep: top, evict: models.filter(m => m !== top[0]), maxConcurrent: 1 };
      }
      return { action: 'none', keep: models, evict: [], maxConcurrent: 1 };
    },
    canLoadModel(sizeGb, { headroomGb = 2.5 } = {}) {
      if (pressure === 'critical') return { ok: false, reason: 'memory pressure critical' };
      const need = sizeGb + headroomGb;
      return availableGb >= need
        ? { ok: true, reason: `${availableGb.toFixed(1)}GB available` }
        : { ok: false, reason: `needs ~${need.toFixed(1)}GB, only ${availableGb.toFixed(1)}GB available` };
    },
  };
}

// A fake Ollama that records what was asked of it.
function fakeOllama({ resident = [], installed = [], reachable = true } = {}) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (!reachable) return { ok: false, status: 0, body: null, error: 'ECONNREFUSED' };
    if (path === '/api/ps') {
      return { ok: true, status: 200, body: { models: resident.map(m => ({ name: m.name, size: m.gb * GB, size_vram: m.gb * GB })) } };
    }
    if (path === '/api/tags') {
      return { ok: true, status: 200, body: { models: installed.map(m => ({ name: m.name, size: m.gb * GB })) } };
    }
    if (path === '/api/generate' && body && body.keep_alive === 0) {
      const i = resident.findIndex(m => m.name === body.model);
      if (i >= 0) resident.splice(i, 1);      // the real server drops it from memory
      return { ok: true, status: 200, body: {} };
    }
    return { ok: false, status: 404, body: null };
  };
  return { request, calls, resident };
}

const evictionsIn = (calls) => calls.filter(c => c.path === '/api/generate' && c.body?.keep_alive === 0).map(c => c.body.model);

async function main() {
  console.log('\nOllama residency governor tests');
  console.log('─'.repeat(70));

  // ── Critical pressure: everything goes ──────────────────────────────────────
  {
    const ollama = fakeOllama({ resident: [{ name: 'qwen2.5-coder:7b', gb: 4.7 }, { name: 'llama3.1:8b', gb: 4.9 }] });
    const gov = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ pressure: 'critical' }) });
    const r = await gov.enforce('test');
    check('critical pressure evicts every resident model', r.evicted.length === 2,
      `evicted ${r.evicted.join(', ')} — freed ${r.freedGb}GB`);
    check('eviction uses keep_alive:0', evictionsIn(ollama.calls).length === 2);
    check('freed memory is reported', r.freedGb > 9, `${r.freedGb}GB`);
  }

  // ── Elevated pressure: keep the coder, drop the rest ────────────────────────
  {
    const ollama = fakeOllama({ resident: [{ name: 'qwen2.5-coder:7b', gb: 4.7 }, { name: 'gemma2:9b', gb: 5.4 }] });
    const gov = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ pressure: 'elevated' }) });
    const r = await gov.enforce('test');
    check('elevated pressure keeps one model', r.kept.length === 1 && r.kept[0].includes('coder'),
      `kept ${r.kept.join(', ')}, evicted ${r.evicted.join(', ')}`);
  }

  // ── Normal pressure: still enforce the concurrency cap ──────────────────────
  {
    const ollama = fakeOllama({
      resident: [{ name: 'a:7b', gb: 4.7 }, { name: 'b:7b', gb: 6.1 }, { name: 'c:3b', gb: 2.0 }],
    });
    const gov = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ pressure: 'normal' }) });
    const r = await gov.enforce('test');
    check('over-budget residency is trimmed even at normal pressure', r.evicted.length === 2,
      `evicted ${r.evicted.join(', ')}`);
    check('largest models are evicted first', r.evicted.includes('b:7b') && r.evicted.includes('a:7b'),
      'freed the most memory per eviction');
    check('one model is left serving', r.kept.length === 1, `kept ${r.kept.join(', ')}`);
  }

  // ── Nothing to do ───────────────────────────────────────────────────────────
  {
    const ollama = fakeOllama({ resident: [{ name: 'a:7b', gb: 4.7 }] });
    const gov = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ pressure: 'normal' }) });
    const r = await gov.enforce('test');
    check('a single model at normal pressure is left alone', r.evicted.length === 0, `kept ${r.kept.join(', ')}`);
  }

  // ── Ollama down ─────────────────────────────────────────────────────────────
  {
    const ollama = fakeOllama({ reachable: false });
    const gov = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ pressure: 'critical' }) });
    const r = await gov.enforce('test');
    check('an unreachable Ollama is a no-op, not a crash', r.skipped === 'ollama not reachable', r.skipped);
  }

  // ── Debounce ────────────────────────────────────────────────────────────────
  {
    const ollama = fakeOllama({ resident: [{ name: 'a:7b', gb: 4.7 }, { name: 'b:7b', gb: 4.7 }] });
    const gov = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ pressure: 'critical' }) });
    await gov.enforce('first');
    const second = await gov.enforce('immediately after');
    check('rapid pressure flapping does not stampede evictions', second.skipped === 'debounced', second.skipped);
  }

  // ── canServe: real sizes, not name guessing ─────────────────────────────────
  {
    const installed = [{ name: 'qwen2.5-coder:7b', gb: 4.7 }, { name: 'llama3.3:70b', gb: 40 }];
    const ollama = fakeOllama({ resident: [], installed });
    const roomy = new OllamaGovernor({ request: ollama.request, runtime: fakeRuntime({ availableGb: 9 }) });
    const fits = await roomy.canServe('qwen2.5-coder:7b');
    check('a model that fits is allowed', fits.ok, `${fits.sizeGb}GB — ${fits.reason}`);

    const huge = await roomy.canServe('llama3.3:70b');
    check('a model that cannot fit is refused on real size', !huge.ok, huge.reason);

    const missing = await roomy.canServe('does-not-exist');
    check('an uninstalled model is refused clearly', !missing.ok, missing.reason);

    const ollama2 = fakeOllama({ resident: [{ name: 'qwen2.5-coder:7b', gb: 4.7 }], installed });
    const tight = new OllamaGovernor({ request: ollama2.request, runtime: fakeRuntime({ availableGb: 1 }) });
    const already = await tight.canServe('qwen2.5-coder:7b');
    check('an already-resident model needs no new budget', already.ok, already.reason);
  }

  // ── Recommended host environment ────────────────────────────────────────────
  {
    const gov = new OllamaGovernor({ request: fakeOllama().request, runtime: fakeRuntime({ totalGb: 16 }) });
    const env = gov.recommendedEnv();
    check('16GB caps loaded models at 1', env.OLLAMA_MAX_LOADED_MODELS === '1',
      `default is 3 — that is what causes the thrash`);
    check('parallel slots are pinned to 1', env.OLLAMA_NUM_PARALLEL === '1', 'each slot carries its own KV cache');
    check('KV cache is quantized', env.OLLAMA_KV_CACHE_TYPE === 'q8_0' && env.OLLAMA_FLASH_ATTENTION === '1',
      'roughly halves KV memory');

    // Resident-model count is user-owned now (Settings → Local models), defaulting to
    // the machine-derived value, so the recommendation follows the setting rather than
    // re-deriving it from RAM behind the user's back.
    const settings = require('../server/settings');
    const before = settings.get('local.maxLoadedModels');
    settings.set({ 'local.maxLoadedModels': 2 });
    check('the recommendation follows the user setting',
      gov.recommendedEnv().OLLAMA_MAX_LOADED_MODELS === '2', 'Settings → Local models → Max resident models');
    settings.set({ 'local.maxLoadedModels': before });
    settings.reset('local.maxLoadedModels');

    check('a paste-able command is produced', /ollama serve/.test(gov.recommendedCommand()));
  }

  // ── Disabled ────────────────────────────────────────────────────────────────
  {
    const gov = new OllamaGovernor({ request: fakeOllama().request, runtime: fakeRuntime() });
    gov.enabled = false;
    const r = await gov.enforce('test');
    check('OLLAMA_GOVERNOR=off disables enforcement', r.skipped === 'governor disabled');
  }

}

main().then(() => {
  console.log('');
  console.log(`  ${passed}/${passed + failed} checks passed`);
  console.log('');
  process.exit(failed === 0 ? 0 : 1);
}).catch(err => { console.error('test crashed:', err); process.exit(1); });

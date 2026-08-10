/**
 * @deprecated This file is deprecated. All server-side routing and key selection 
 * now uses server/providers/provider-registry.js. This file is retained ONLY 
 * for the legacy `npm run health-check` CLI script.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const KEYS_FILE = path.join(__dirname, '.nim_keys');
const ENV_FILE = path.join(__dirname, '.env');

// Key Capabilities Mapping (NVIDIA NIM + OpenRouter + Ollama Local)
const KEY_CAPABILITIES = {
  'NIM_KEY_1': {
    name: 'Primary Orchestrator',
    model: 'meta/llama-3.1-70b-instruct',
    capability: 'Architecture, Task Planning & Supervisor Contract',
    role: 'orchestrator'
  },
  'NIM_KEY_2': {
    name: 'Lead System Architect',
    model: 'meta/llama-3.3-70b-instruct',
    capability: 'Complex System Design & Refactoring Plans',
    role: 'orchestrator'
  },
  'NIM_KEY_3': {
    name: 'Code Generation Specialist',
    model: 'deepseek-ai/deepseek-coder-6.7b-instruct',
    capability: 'High-Speed Code Generation & Clean Diffs',
    role: 'coder'
  },
  'NIM_KEY_4': {
    name: 'Deep Reasoning Engine',
    model: 'deepseek-ai/deepseek-r1',
    capability: 'Algorithms, Logic Verification & Math',
    role: 'reasoning'
  },
  'NIM_KEY_5': {
    name: 'Swarm Worker Alpha',
    model: 'nvidia/llama-3.1-nemotron-70b-instruct',
    capability: 'Parallel Task Execution & Implementation',
    role: 'coder'
  },
  'NIM_KEY_6': {
    name: 'Swarm Worker Beta',
    model: 'meta/llama-3.1-70b-instruct',
    capability: 'Unit Testing, Bug Fixes & Refactoring',
    role: 'coder'
  },
  'NIM_KEY_7': {
    name: 'Code Reviewer & Inspector',
    model: 'meta/llama-3.3-70b-instruct',
    capability: 'Code Review, Security Audit & Documentation',
    role: 'orchestrator'
  },
  'NIM_KEY_8': {
    name: 'Fast Triage & Chat Worker',
    model: 'meta/llama-3.1-8b-instruct',
    capability: 'Instant Q&A, Short Responses & Triage',
    role: 'chat'
  },
  'OLLAMA_LOCAL': {
    name: 'Ollama Local Provider',
    model: 'llama3.1',
    capability: 'Offline Zero-Cost Local Generation & Privacy',
    role: 'coder'
  }
};

class KeysManager {
  constructor() {
    this.keys = [];
    this.currentIndex = 0;
    this.init();
  }

  init() {
    this.loadKeys();
  }

  loadKeys() {
    this.keys = [];

    // 1. Read .nim_keys
    if (fs.existsSync(KEYS_FILE)) {
      const content = fs.readFileSync(KEYS_FILE, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const match = trimmed.match(/^(NIM_KEY_\d+|OPENROUTER_KEY_\d+|OPENROUTER_API_KEY)\s*=\s*(.+)$/);
          if (match) {
            const varName = match[1];
            const val = match[2].trim();
            if (val && !val.includes('replace-with-your-real-key')) {
              const provider = varName.startsWith('OPENROUTER') ? 'openrouter' : 'nvidia';
              const cap = KEY_CAPABILITIES[varName] || {
                name: varName,
                model: provider === 'nvidia' ? 'meta/llama-3.1-70b-instruct' : 'openrouter/auto',
                capability: 'General AI Workload',
                role: 'general'
              };

              this.keys.push({
                id: varName,
                name: cap.name,
                recommendedModel: cap.model,
                capability: cap.capability,
                role: cap.role,
                provider,
                key: val,
                masked: val.length > 12 ? `${val.substring(0, 10)}...${val.substring(val.length - 4)}` : '***',
                status: 'healthy',
                latencyMs: 0,
                calls: 0,
                errors: 0,
                cooldownUntil: 0
              });
            }
          }
        }
      }
    }

    // 2. Read .env if present
    if (fs.existsSync(ENV_FILE)) {
      const content = fs.readFileSync(ENV_FILE, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const match = trimmed.match(/^(NIM_KEY_\d+|OPENROUTER_KEY_\d+|OPENROUTER_API_KEY|OLLAMA_HOST)\s*=\s*(.+)$/);
          if (match) {
            const varName = match[1];
            const val = match[2].trim();
            if (val && !this.keys.some(k => k.key === val)) {
              let provider = 'openrouter';
              if (varName.startsWith('NIM')) provider = 'nvidia';
              if (varName.startsWith('OLLAMA')) provider = 'ollama';

              this.keys.push({
                id: varName,
                name: varName,
                recommendedModel: provider === 'nvidia' ? 'meta/llama-3.1-70b-instruct' : 'openrouter/auto',
                capability: 'General AI Workload',
                role: 'general',
                provider,
                key: val,
                masked: val.length > 12 ? `${val.substring(0, 10)}...${val.substring(val.length - 4)}` : '***',
                status: 'healthy',
                latencyMs: 0,
                calls: 0,
                errors: 0,
                cooldownUntil: 0
              });
            }
          }
        }
      }
    }

    // 2b. Premium fast providers (Groq LPU / Google Gemini / HuggingFace).
    //     Read from env vars OR any key file (.nim_keys/.env). Gated purely on presence,
    //     so the pipeline keeps working unchanged until a key is supplied.
    const fileVals = {};
    for (const f of [KEYS_FILE, ENV_FILE]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const m = t.match(/^([A-Z0-9_]+)\s*=\s*(.+)$/);
        if (m) fileVals[m[1]] = m[2].trim();
      }
    }
    const mask = (v) => (v && v.length > 12) ? `${v.substring(0, 8)}...${v.substring(v.length - 4)}` : '***';
    const PREMIUM = [
      { provider: 'groq',   envs: ['GROQ_API_KEY', 'GROQ_API_KEY_1', 'GROQ_API_KEY_2', 'GROQ_API_KEY_3', 'GROQ_API_KEY_4', 'GROQ_API_KEY_5'], name: 'Groq LPU (ultra-fast)', model: 'llama-3.3-70b-versatile', capability: 'Ultra-low-latency LPU inference (planner/coder/reasoner)', role: 'coder' },
      { provider: 'gemini', envs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'ANTIGRAVITY_API_KEY', 'ANTIGRAVITY_API_KEY_1', 'ANTIGRAVITY_API_KEY_2', 'ANTIGRAVITY_API_KEY_3'], name: 'Google Gemini / Antigravity', model: 'gemini-2.0-flash', capability: 'Fast reasoning & synthesis (free tier / Antigravity)', role: 'general' },
      { provider: 'hf',     envs: ['HF_TOKEN', 'HUGGINGFACE_API_KEY', 'HUGGINGFACEHUB_API_TOKEN', 'HF_TOKEN_1', 'HF_TOKEN_2'],  name: 'HuggingFace Inference', model: 'meta-llama/Llama-3.3-70B-Instruct', capability: 'Serverless open models (fallback tier)', role: 'general' },
      { provider: 'moonshot', envs: ['MOONSHOT_API_KEY', 'MOONSHOT_API_KEY_1', 'MOONSHOT_API_KEY_2', 'MOONSHOT_API_KEY_3'], name: 'Moonshot Kimi', model: 'kimi-k3', capability: 'Kimi AI coding & reasoning (Allegretto)', role: 'coder' },
      { provider: 'cohere',  envs: ['COHERE_API_KEY', 'COHERE_API_KEY_1', 'COHERE_API_KEY_2', 'COHERE_API_KEY_3'], name: 'Cohere Command', model: 'command-r-plus', capability: 'Command R+ enterprise reasoning & code', role: 'orchestrator' },
    ];
    for (const spec of PREMIUM) {
      const vals = [];
      for (const e of spec.envs) {
        if (process.env[e]) vals.push(process.env[e].trim());
        if (fileVals[e]) vals.push(fileVals[e]);
      }
      let n = 0;
      for (const val of [...new Set(vals)]) {
        if (!val || val.includes('replace-with') || this.keys.some(k => k.key === val)) continue;
        n++;
        this.keys.push({
          id: `${spec.provider.toUpperCase()}_KEY_${n}`,
          name: spec.name,
          recommendedModel: spec.model,
          capability: spec.capability,
          role: spec.role,
          provider: spec.provider,
          key: val,
          masked: mask(val),
          status: 'healthy',
          latencyMs: 0, calls: 0, errors: 0, cooldownUntil: 0,
        });
      }
    }

    // 2c. Claude Code accounts — detect ~/.claude-* config directories
    const home = process.env.HOME || process.env.USERPROFILE || '';
    if (home) {
      try {
        const fs = require('fs');
        const entries = fs.readdirSync(home, { withFileTypes: true });
        let claudeN = 0;
        for (const e of entries) {
          if (!e.isDirectory() || !e.name.startsWith('.claude')) continue;
          const configDir = path.join(home, e.name);
          const hasAuth = fs.existsSync(path.join(configDir, '.credentials.json'))
            || fs.existsSync(path.join(configDir, 'credentials.json'))
            || fs.existsSync(path.join(configDir, 'settings.json'));
          if (!hasAuth && e.name !== '.claude') continue;
          if (this.keys.some(k => k.key === configDir)) continue;
          claudeN++;
          this.keys.push({
            id: `CLAUDE_KEY_${claudeN}`,
            name: `Claude Code (${e.name})`,
            recommendedModel: 'claude-sonnet-4-20250514',
            capability: 'Claude Code headless — multi-account rotation',
            role: 'coder',
            provider: 'claude',
            key: configDir,
            masked: e.name,
            status: 'healthy',
            latencyMs: 0, calls: 0, errors: 0, cooldownUntil: 0,
          });
        }
      } catch (e) {}
    }

    // 3. Include Local Ollama Provider slot
    this.keys.push({
      id: 'OLLAMA_LOCAL',
      name: 'Ollama Local Instance',
      recommendedModel: 'llama3.1',
      capability: 'Offline Zero-Cost Local Inference (http://127.0.0.1:11434)',
      role: 'coder',
      provider: 'ollama',
      key: 'ollama-local-key',
      masked: 'http://127.0.0.1:11434',
      status: 'healthy',
      latencyMs: 0,
      calls: 0,
      errors: 0,
      cooldownUntil: 0
    });

    const cnt = (p) => this.keys.filter(k => k.provider === p).length;
    const allProviders = [['groq', 'Groq'], ['gemini', 'Gemini'], ['hf', 'HF'], ['moonshot', 'Moonshot'], ['cohere', 'Cohere'], ['claude', 'Claude']].filter(([p]) => cnt(p)).map(([p, n]) => `${n} (${cnt(p)})`);
    console.log(`[KeysManager] Loaded ${this.keys.length} key(s): NIM (${cnt('nvidia')}), OpenRouter (${cnt('openrouter')}), Ollama (${cnt('ollama')})${allProviders.length ? ', ' + allProviders.join(', ') : ''}.`);
  }

  // Smart Ultra-Fast Key Selector (Sorts by lowest ping latency & excludes slow keys)
  selectBestKey(mode, promptText, modelRequested = '') {
    if (this.keys.length === 0) {
      throw new Error("No API keys configured. Please check .nim_keys.");
    }

    let targetProvider = 'nvidia';
    if (modelRequested.startsWith('ollama/') || modelRequested === 'ollama') {
      targetProvider = 'ollama';
    } else if (modelRequested.startsWith('openrouter/') || modelRequested === 'openrouter') {
      targetProvider = 'openrouter';
    }

    const now = Date.now();
    let providerKeys = this.keys.filter(k => k.provider === targetProvider);

    // 1. Filter healthy fast keys (latency <= 2500ms and not in cooldown)
    let fastKeys = providerKeys.filter(k => k.status === 'healthy' && k.cooldownUntil < now && (k.latencyMs === 0 || k.latencyMs <= 2500));
    
    // Sort by lowest latency
    fastKeys.sort((a, b) => (a.latencyMs || 500) - (b.latencyMs || 500));

    if (fastKeys.length > 0) {
      providerKeys = fastKeys;
    } else {
      let healthyAny = providerKeys.filter(k => k.status !== 'error' && k.cooldownUntil < now);
      if (healthyAny.length > 0) {
        providerKeys = healthyAny;
      } else if (targetProvider !== 'nvidia') {
        console.warn(`[KeysManager] Requested provider ${targetProvider} unavailable. Falling back to NVIDIA NIM provider pool.`);
        providerKeys = this.keys.filter(k => k.provider === 'nvidia' && k.status === 'healthy' && (k.latencyMs === 0 || k.latencyMs <= 2500));
      }
    }

    if (providerKeys.length === 0) {
      this.keys.forEach(k => { if (k.status !== 'error') k.cooldownUntil = 0; });
      providerKeys = this.keys.filter(k => k.status !== 'error');
    }

    // Heuristic role matching within fast provider pool
    const lower = (promptText || '').toLowerCase();
    let targetRole = null;

    if (mode === 'plan' || lower.includes('plan') || lower.includes('architect') || lower.includes('design')) {
      targetRole = 'orchestrator';
    } else if (mode === 'build' || lower.includes('code') || lower.includes('write') || lower.includes('fix') || lower.includes('function')) {
      targetRole = 'coder';
    } else if (lower.includes('algorithm') || lower.includes('math') || lower.includes('reason')) {
      targetRole = 'reasoning';
    }

    if (targetRole) {
      const matches = providerKeys.filter(k => k.role === targetRole);
      if (matches.length > 0) {
        const sel = matches[this.currentIndex % matches.length];
        this.currentIndex = (this.currentIndex + 1) % matches.length;
        sel.calls++;
        return sel;
      }
    }

    const sel = providerKeys[this.currentIndex % providerKeys.length];
    this.currentIndex = (this.currentIndex + 1) % providerKeys.length;
    sel.calls++;
    return sel;
  }

  reportKeyResult(keyObj, success, statusCode = 200, latencyMs = 0) {
    if (!keyObj) return;
    const target = this.keys.find(k => k.key === keyObj.key || k.id === keyObj.id);
    if (!target) return;

    target.latencyMs = latencyMs;
    if (success && latencyMs <= 2500) {
      target.status = 'healthy';
      target.cooldownUntil = 0;
    } else {
      target.errors++;
      if (statusCode === 429) {
        target.status = 'cooldown';
        target.cooldownUntil = Date.now() + 300000; // 5 min cooldown for rate limited keys
      } else if (statusCode === 401 || statusCode === 403) {
        target.status = 'error';
      } else {
        target.status = 'cooldown';
        target.cooldownUntil = Date.now() + 180000; // 3 min cooldown for slow/timing-out keys
      }
    }
  }

  async syncAndCheckKeys() {
    const providerRegistry = require('./server/providers/provider-registry');
    if (!providerRegistry._loaded) providerRegistry.load();
    
    this.keys = [];
    for (const [provider, accts] of Object.entries(providerRegistry.accounts)) {
      for (const a of accts) {
        this.keys.push({
          id: a.id,
          name: a.id,
          capability: 'General AI Workload',
          recommendedModel: 'auto',
          provider: a.provider,
          key: a.key,
          masked: a.masked,
          status: 'healthy',
          latencyMs: 0,
          calls: 0,
          errors: 0,
          cooldownUntil: 0
        });
      }
    }

    console.log(`[KeysManager] Parallel key health check starting for ${this.keys.length} key(s)...`);

    const results = await Promise.all(this.keys.map(async (k) => {
      const startTime = Date.now();
      try {
        const status = await this.pingKey(k);
        const latencyMs = Date.now() - startTime;
        this.reportKeyResult(k, status.ok, status.code, latencyMs);
        return {
          id: k.id,
          name: k.name,
          capability: k.capability,
          recommendedModel: k.recommendedModel,
          provider: k.provider,
          masked: k.masked,
          status: k.status,
          httpCode: status.code,
          latencyMs,
          message: status.message
        };
      } catch (err) {
        const latencyMs = Date.now() - startTime;
        this.reportKeyResult(k, false, 500, latencyMs);
        return {
          id: k.id,
          name: k.name,
          capability: k.capability,
          recommendedModel: k.recommendedModel,
          provider: k.provider,
          masked: k.masked,
          status: 'error',
          httpCode: 500,
          latencyMs,
          message: err.message
        };
      }
    }));

    return results;
  }

  pingKey(keyObj) {
    return new Promise((resolve) => {
      if (keyObj.provider === 'nvidia') {
        const options = {
          hostname: 'integrate.api.nvidia.com',
          port: 443,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${keyObj.key}`,
            'Content-Type': 'application/json'
          },
          timeout: 5000
        };
        const body = JSON.stringify({
          model: 'meta/llama-3.1-70b-instruct',
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1
        });

        const req = https.request(options, (res) => {
          res.on('data', () => {});
          res.on('end', () => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve({ ok: true, code: res.statusCode, message: 'Active' });
            } else if (res.statusCode === 429) {
              resolve({ ok: false, code: 429, message: 'Rate Limited' });
            } else {
              resolve({ ok: false, code: res.statusCode, message: `HTTP ${res.statusCode}` });
            }
          });
        });
        req.on('error', err => resolve({ ok: false, code: 0, message: err.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 408, message: 'Timeout' }); });
        req.write(body);
        req.end();
      } else if (keyObj.provider === 'openrouter') {
        const options = {
          hostname: 'openrouter.ai',
          port: 443,
          path: '/api/v1/auth/key',
          method: 'GET',
          headers: { 'Authorization': `Bearer ${keyObj.key}` },
          timeout: 5000
        };
        const req = https.request(options, (res) => {
          res.on('data', () => {});
          res.on('end', () => {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, code: res.statusCode, message: res.statusCode === 200 ? 'Active' : `HTTP ${res.statusCode}` });
          });
        });
        req.on('error', err => resolve({ ok: false, code: 0, message: err.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 408, message: 'Timeout' }); });
        req.end();
      } else if (keyObj.provider === 'ollama') {
        const options = {
          hostname: '127.0.0.1',
          port: 11434,
          path: '/api/tags',
          method: 'GET',
          timeout: 2000
        };
        const req = http.request(options, (res) => {
          res.on('data', () => {});
          res.on('end', () => {
            resolve({ ok: res.statusCode === 200, code: res.statusCode, message: res.statusCode === 200 ? 'Local Active' : 'Offline' });
          });
        });
        req.on('error', () => resolve({ ok: false, code: 0, message: 'Ollama Offline' }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 408, message: 'Ollama Offline' }); });
        req.end();
      } else if (['groq', 'gemini', 'hf', 'moonshot', 'cohere'].includes(keyObj.provider)) {
        // Lightweight GET /models auth check — does NOT consume completion quota, so it's
        // safe to run on the (user-triggered) sync without eating the free-tier budget.
        const map = {
          groq:     { hostname: 'api.groq.com',                      path: '/openai/v1/models' },
          gemini:   { hostname: 'generativelanguage.googleapis.com', path: '/v1beta/openai/models' },
          hf:       { hostname: 'router.huggingface.co',             path: '/v1/models' },
          moonshot: { hostname: 'api.moonshot.ai',                   path: '/v1/models' },
          cohere:   { hostname: 'api.cohere.com',                    path: '/v2/models' },
        }[keyObj.provider];
        const req = https.request({
          hostname: map.hostname, port: 443, path: map.path, method: 'GET',
          headers: { 'Authorization': `Bearer ${keyObj.key}` }, timeout: 6000,
        }, (res) => {
          res.on('data', () => {});
          res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, code: res.statusCode, message: res.statusCode < 300 ? 'Active' : `HTTP ${res.statusCode}` }));
        });
        req.on('error', err => resolve({ ok: false, code: 0, message: err.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, code: 408, message: 'Timeout' }); });
        req.end();
      } else if (keyObj.provider === 'claude') {
        // Claude Code — check if the CLI is available
        try {
          const { execFileSync } = require('child_process');
          execFileSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
          resolve({ ok: true, code: 200, message: 'Claude CLI Active' });
        } catch (err) {
          resolve({ ok: false, code: 0, message: 'Claude CLI not found' });
        }
      } else {
        resolve({ ok: !!keyObj.key, code: 200, message: 'Configured' });
      }
    });
  }

  getKeyStats() {
    return this.keys.map(k => ({
      id: k.id,
      name: k.name,
      capability: k.capability,
      recommendedModel: k.recommendedModel,
      provider: k.provider,
      masked: k.masked,
      status: k.status,
      latencyMs: k.latencyMs,
      calls: k.calls,
      errors: k.errors
    }));
  }
}

const instance = new KeysManager();
instance.KEY_CAPABILITIES = KEY_CAPABILITIES;
module.exports = instance;

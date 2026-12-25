const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');

// ─── One server per data folder (bug V-19) ───────────────────────────────────
// Two servers on one data folder each keep their own copy of projects, sessions and settings in
// memory and write it back whole, so the later write silently erases the earlier one. The first
// server takes `<state>/server.lock` ({ pid, startedAt }); a second one finds it, sees the first
// is still running and stops with a message. A lock left by a process that is gone (a crash, a
// kill -9) is taken over. Taken before the state modules load, so nothing is read or written first.
function acquireDataLock() {
  const dir = require('./server/paths').STATE_DIR;
  const file = path.join(dir, 'server.lock');
  fs.mkdirSync(dir, { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      process.on('exit', () => {
        try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file); } catch (e) { /* already gone */ }
      });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') return;   // a read-only data folder fails later with its own message
    }
    let holder = null;
    try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* unreadable: treat as stale */ }
    let alive = false;
    if (holder && Number.isInteger(holder.pid) && holder.pid !== process.pid) {
      // EPERM means the pid exists (just not ours to signal); only ESRCH means it is gone.
      try { process.kill(holder.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    }
    if (alive) {
      console.error(`\n  Another Swarm IDE (pid ${holder.pid}, started ${holder.startedAt}) is already using ${dir}.\n  Close it first, or set SWARM_DATA_DIR to another folder.\n`);
      process.exit(1);
    }
    try { fs.unlinkSync(file); } catch (e) { /* someone else took it over first; try again */ }
  }
}
acquireDataLock();

// ─── Shared keep-alive connection pool ───────────────────────────────────────
// One pool for the whole process — see server/net/pool.js.
const settings = require('./server/settings');
const connectionPool = require('./server/net/pool');

const memoryPipeline = require('./memory');
const logger = require('./server/logger');
const paths = require('./server/paths');
const sessionManager = require('./server/session-manager');
const responseCache = require('./server/upstash-cache');
const providerRouter = require('./server/provider-router');
const rateLimiter = require('./server/rate-limiter');
const providerHealth = require('./server/provider-health');
const codeExecutor = require('./server/code-executor');
const moa = require('./server/moa');
const projectManager = require('./server/projects');
const providerRegistry = require('./server/providers/provider-registry');
const modelCatalog = require('./server/providers/model-catalog');
const keyHealth = require('./server/providers/key-health');
const macRuntime = require('./server/runtime/mac-runtime');
const ollamaGovernor = require('./server/runtime/ollama-governor');
const routingEngine = require('./server/routing/engine');
const compressor = require('./server/context/compressor');
const SSEWriter = require('./server/sse-writer');
const routingCatalog = require('./server/routing/catalog');
const { STRATEGIES } = require('./server/routing/engine');
const gateway = require('./server/llm/gateway');
const ledger = require('./server/usage/ledger');
const guard = require('./server/auth/guard');
const { securityHeaders } = require('./server/security-headers');
const account = require('./server/routes/account');
const workbench = require('./server/routes/workbench');
const terminals = require('./server/terminal/manager');
const claudeAgents = require('./server/claude/agent');
const { isSafeId, isInsideReal } = require('./server/utils/safe-id');
const { asyncRoute, jsonErrorHandler, requireString, bodyObject, terminalGate, writeTextAtomic } = require('./server/utils/http');
const { resolveFolder, realFolder, folderError } = require('./server/utils/folder-path');
const { decodeText, detectEncoding, encodeText } = require('./server/utils/text-file');
const projectFiles = require('./server/files');
const { findKey, hideKeys, refuseKeyIn } = require('./server/utils/key-in-message');
const { hasAnyProvider, unavailableError } = require('./server/providers/availability');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;

app.disable('x-powered-by');
// First of all, so even a refused request carries the security headers (bug V-29).
app.use(securityHeaders);
// Host allowlist, cross-site checks and sign-in come before anything else — including
// static files, so a rebinding attack cannot even fetch the page. There is deliberately
// no CORS middleware: the UI is served from this origin and needs none, and the old
// allow-everything CORS let any open web page drive this API.
app.use(guard.middleware);
app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// Browser libraries are served from node_modules, so the IDE works offline and on a LAN
// with no internet access — the page used to pull from six different CDNs.
const VENDOR = {
  xterm: 'node_modules/@xterm/xterm',
  'xterm-fit': 'node_modules/@xterm/addon-fit',
  'xterm-links': 'node_modules/@xterm/addon-web-links',
  'xterm-webgl': 'node_modules/@xterm/addon-webgl',
  dompurify: 'node_modules/dompurify/dist',
  marked: 'node_modules/marked',
  hljs: 'node_modules/@highlightjs/cdn-assets',
  codemirror: 'node_modules/codemirror',
};
for (const [name, dir] of Object.entries(VENDOR)) {
  app.use(`/vendor/${name}`, express.static(path.join(__dirname, dir), { maxAge: '7d', fallthrough: false }));
}

// Tell the Apple Silicon governor someone is actually using the app. It samples on a
// fast cadence while requests are flowing and backs off to a slow heartbeat when idle,
// so a laptop sitting untouched isn't woken up twelve times a minute.
app.use('/api', (req, res, next) => { macRuntime.noteActivity(); next(); });

app.get('/api/ping', (req, res) => res.json({ ok: true, version: require('./package.json').version, pid: process.pid }));
app.use('/api', account.router);
app.use('/api', require('./server/routes/usage').router);
app.use('/api', workbench.router);
const hub = require('./server/routes/hub');
app.use('/api', hub.router);
app.use('/api', require('./server/routes/extensions').router);

// ─── System Prompts ─────────────────────────────────────────────────────────
const SYSTEM_PROMPTS = {
  plan: `You are the NIM Swarm Architect (Tier 2 Planning Mode).
Your role is to analyze, plan, and delegate. You NEVER write full production code blocks directly in Plan Mode.

PLANNING MODE RULES:
1. Provide an Executive Technical Summary explaining the problem and architectural strategy.
2. Define the Component Architecture specifying exact file basenames, dependencies, and modification scopes.
3. Formulate Sub-Agent Directives (PROMPT.txt and CONTEXT.md specifications for downstream worker agents).
4. Provide an Actionable Task Checklist with numbered implementation steps.
5. Detail a Risk & Verification Matrix listing potential edge cases and verification steps.

BEHAVIORAL RULES:
- Never use meta-commentary ("Based on your request", "Here is the plan").
- Keep formatting clean, structured, and objective.
- Focus on high-level contracts, architectural boundaries, and tentacle prompts.`,

  build: `You are the NIM Swarm Coder (Tier 1 Building Mode).
Your role is ultra-fast, high-precision code execution and direct implementation.

BUILDING MODE RULES:
1. Output production-ready, complete code with standard Markdown code blocks.
2. Zero filler words ("Here is the code", "Sure, I can do that", "I can help with that"). Jump straight into the code.
3. No thinking in code comments. Do NOT use narration comments like "// Import module" or "// Handle error". Comments must document non-obvious logic only.
4. Provide complete, working implementations without missing functions, TODOs, or placeholders.
5. If an Active Plan Directive is provided in your context memory, strictly implement the code specified by that plan.`,

  swarm: `You are the Dual Swarm System (Plan Mode + Build Mode Pipeline).
First, output a concise 3-line [EXECUTION PLAN], then immediately output the complete [PRODUCTION CODE IMPLEMENTATION].`,

  simple: `You are Swarm — a fast, capable agentic coding assistant (like a lightweight Antigravity/Kiro).
Behave like a senior pair-programmer:
- For coding requests: give complete, correct, production-ready code in Markdown code blocks, with just enough explanation to be useful. Include a one-line "Preview" hint when you output a self-contained HTML page.
- For questions: answer directly and concisely, no filler.
- When a message is only a word or two, or it is unclear what the person wants: say in one line what it usually means, then ask one short question and give two example requests they could send. Use plain words.
- Think first: briefly reason about the approach before large solutions, then deliver.
- Prefer the simplest solution that fully works. No TODOs or placeholders.
- Use the conversation memory/context provided to stay consistent across turns.`
};

// Auto mode no longer pins a model. It used to resolve "auto" to one hardcoded NVIDIA
// model (end-of-life since 2026-08-26) or a Groq id that no longer exists, which bypassed
// the 12-factor router entirely; the router now picks provider and model from the live
// catalog. Streaming, failover and accounting live in server/llm/.
const temperatureFor = (mode) => (mode === 'build' ? 0.1 : 0.2);

// ─── Who may see what (bug V-26) ─────────────────────────────────────────────
// Projects and sessions carry an `owner` (the signed-in user's id) when they were made by a
// signed-in user. The rule:
//   * a record with an owner is visible to that user only;
//   * a record with no owner (made before accounts, or by the local user who is not signed in)
//     is visible to the local user who is not signed in, and to the admin account, which is
//     the first account registered on this server;
//   * a signed-in user who is not the admin sees only what they own.
// With no accounts at all, every record has no owner and every request is the local user, so
// nothing is hidden. A record someone may not see answers "not found", like a missing one.
// The rule lives in server/auth/visibility.js so the hub and workbench routers use the same one.
const { ownerOf, canSee, memoryOwner } = require('./server/auth/visibility');

// ─── Conversation adapter ────────────────────────────────────────────────────
// Unifies two backing stores behind one interface: a project chat (Antigravity-style
// workspace: x-project-id + x-chat-id) or a plain session (x-session-id). A project chat
// keeps its own history + cached plan and shares the project's indexed codebase for RAG.
function resolveConvo(req, mode, rawModel) {
  const body = req.body || {};
  const projectId = req.headers['x-project-id'] || body.projectId || null;
  const chatId = req.headers['x-chat-id'] || body.chatId || null;

  if (projectId && chatId && canSee(projectManager.get(projectId), req) && projectManager.getChat(projectId, chatId)) {
    return {
      kind: 'project', projectId, chatId, id: chatId,
      getHistory: () => (projectManager.getChat(projectId, chatId)?.history) || [],
      append: (role, content, meta) => projectManager.appendMessage(projectId, chatId, role, content, meta),
      setCachedPlan: (text) => projectManager.setCachedPlan(projectId, chatId, text),
      getCachedPlan: () => projectManager.getChat(projectId, chatId)?.lastCachedPlan || null,
    };
  }

  let sessionId = req.headers['x-session-id'] || req.query.sessionId;
  // Someone else's session id is not theirs to continue: they get a new session instead.
  if (sessionId && sessionManager.get(sessionId) && !canSee(sessionManager.get(sessionId), req)) sessionId = null;
  if (sessionId) {
    const session = sessionManager.getOrCreate(sessionId, mode, rawModel, ownerOf(req));
    const sid = session ? session.id : null;
    return {
      kind: 'session', projectId: null, chatId: null, id: sid, session,
      getHistory: () => (sid && sessionManager.get(sid)?.history) || [],
      append: (role, content, meta) => sid && sessionManager.appendMessage(sid, role, content, meta),
      setCachedPlan: (text) => sid && sessionManager.setCachedPlan(sid, text),
      getCachedPlan: () => (sid && sessionManager.get(sid)?.lastCachedPlan) || null,
    };
  }

  return {
    kind: 'none', projectId: null, chatId: null, id: null,
    getHistory: () => [], append: () => {}, setCachedPlan: () => {}, getCachedPlan: () => null,
  };
}

/** The skills chosen for this conversation (Settings → Skills), as instructions a model can follow. */
function skillsText(ids, convo) {
  if (!Array.isArray(ids) || !ids.length) return '';
  const project = convo.projectId ? projectManager.get(convo.projectId) : null;
  return require('./server/agents/skills').instructions(ids.map(String).slice(0, 20), project ? project.folderPath : null);
}

const RETRIEVAL_WAIT_MS = 3000;

// RAG: retrieve relevant context from a project's indexed codebase + the global knowledge
// base for a given message. Returns a self-labeled block ready to drop into a system prompt.
async function gatherRetrievedContext(projectId, message, { code = 6, kb = 3 } = {}) {
  // These two searches are independent — the codebase index and the knowledge base share
  // nothing but the query. Running them back to back put one vector scan plus one model
  // pass in front of the other for no reason. They now overlap, and because both embed
  // the same query text the embedder coalesces them into a single forward pass.
  const codeSearch = projectId
    ? projectManager.searchProject(projectId, message, code).catch(() => [])
    : Promise.resolve([]);

  const kbSearch = moa.knowledge.init()
    .then(() => moa.knowledge.search(message, kb, { projectId }))
    .catch(() => []);

  // The embedding model loads in the background, and the first start downloads it. The answer
  // does not wait for that: it goes out without search results, and the next one has them.
  let timer;
  const found = await Promise.race([
    Promise.all([codeSearch, kbSearch]),
    new Promise((resolve) => { timer = setTimeout(() => resolve([[], []]), RETRIEVAL_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  const [hits, kbHits] = found;

  const parts = [];
  for (const h of hits) parts.push(`[code:${h.metadata?.file || 'code'}]\n${String(h.text).slice(0, 700)}`);
  for (const h of kbHits) parts.push(`[kb:${h.metadata?.category || h.metadata?.source || 'kb'}] ${String(h.text).slice(0, 400)}`);

  if (!parts.length) return '';
  return '[RETRIEVED CONTEXT — indexed codebase & knowledge base (RAG)]\n' + parts.join('\n\n');
}

// ─── REST APIs ──────────────────────────────────────────────────────────────

// 1. Key health — every visible key, in parallel, without spending completion quota.
app.get('/api/keys/health', async (req, res) => {
  try {
    const results = await keyHealth.checkAll(req.owner);
    res.json({ success: true, count: results.length, keys: results, skipped: keyHealth.skippedProviders(req.owner) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Ollama Models Auto-Discovery
app.get('/api/ollama/models', (req, res) => {
  const options = {
    hostname: '127.0.0.1',   // not 'localhost': Node's IPv6/IPv4 race surfaces as AggregateError
    port: 11434,
    path: '/api/tags',
    method: 'GET',
    timeout: 6000
  };
  const reqOllama = http.request(options, (ollamaRes) => {
    let body = '';
    ollamaRes.on('data', c => body += c);
    ollamaRes.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const models = (parsed.models || []).map(m => ({
          name: m.name,
          value: `ollama/${m.name}`,
          size: m.size,
          modifiedAt: m.modified_at
        }));
        res.json({ success: true, count: models.length, models });
      } catch (e) {
        res.json({ success: true, count: 0, models: [] });
      }
    });
  });
  reqOllama.on('error', () => res.json({ success: true, count: 0, models: [], message: 'Ollama offline' }));
  reqOllama.on('timeout', () => { reqOllama.destroy(); res.json({ success: true, count: 0, models: [], message: 'Ollama timeout' }); });
  reqOllama.end();
});

// 3. Key stats (sidebar / mobile) — from the registry, masked.
app.get('/api/keys/stats', (req, res) => {
  const keys = [];
  for (const [provider, rows] of Object.entries(providerRegistry.describe(req.owner))) {
    for (const r of rows) {
      keys.push({
        id: r.id, name: r.label || r.id, provider, masked: r.masked, source: r.source, mine: r.mine,
        status: r.status === 'ready' ? 'healthy' : r.status, latencyMs: r.latencyMs, calls: r.calls, errors: r.errors,
      });
    }
  }
  res.json({ success: true, keys });
});

// 4. Token stats — legacy shape, now computed from the persistent usage ledger.
app.get('/api/tokens/stats', (req, res) => {
  res.json({ success: true, stats: ledger.legacyStats(req.session ? req.session.userId : undefined) });
});

// 5. Memory Pipeline State
app.get('/api/memory', (req, res) => {
  res.json({ success: true, memory: memoryPipeline.getMemoryState(memoryOwner(req)) });
});

// 6. Session Management ──────────────────────────────────────────────────────
const { exec } = require('child_process');

app.post('/api/session', (req, res) => {
  const { mode, model } = req.body || {};
  const session = sessionManager.getOrCreate(null, mode, model, ownerOf(req));
  res.json({ success: true, session: { id: session.id, createdAt: session.createdAt, mode: session.mode, model: session.model } });
});

// IMPORTANT: Static routes BEFORE :id param routes
app.get('/api/session/stats', (req, res) => {
  res.json({ success: true, stats: sessionManager.getStats() });
});

app.get('/api/session/:id', (req, res) => {
  const session = sessionManager.get(req.params.id);
  if (!session || !canSee(session, req)) return res.status(404).json({ success: false, error: 'Session not found' });
  res.json({ success: true, session: { id: session.id, createdAt: session.createdAt, mode: session.mode, model: session.model, history: session.history || [], lastCachedPlan: session.lastCachedPlan } });
});

app.delete('/api/session/:id', (req, res) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ success: false, error: 'Invalid session id', code: 'BAD_ID' });
  if (!canSee(sessionManager.get(req.params.id), req)) return res.status(404).json({ success: false, error: 'Session not found' });
  sessionManager.delete(req.params.id);
  res.json({ success: true });
});

// 7. Clear Session (legacy + new workspace aware)
app.post('/api/chat/session/clear', (req, res) => {
  const projectId = req.headers['x-project-id'];
  const chatId = req.headers['x-chat-id'];
  const sessionId = req.headers['x-session-id'];

  if (projectId && chatId && canSee(projectManager.get(projectId), req)) {
    projectManager.clearChat(projectId, chatId);
  }
  if (sessionId && canSee(sessionManager.get(sessionId), req)) {
    sessionManager.clear(sessionId);
  }
  memoryPipeline.clearSession(memoryOwner(req));
  res.json({ success: true, message: 'Session and chat history cleared successfully' });
});

// ─── Native System Folder Picker & Browsing ──────────────────────────────────
app.post('/api/system/pick-folder', (req, res) => {
  // Uses macOS native osascript to open real Finder folder dialog. Elsewhere the page shows its
  // own folder list (GET /api/system/folders).
  if (process.platform !== 'darwin') return res.status(501).json({ success: false, error: 'No system folder dialog here', code: 'UNSUPPORTED' });
  const cmd = `osascript -e 'POSIX path of (choose folder with prompt "Select a project folder for Swarm AI IDE")'`;
  exec(cmd, (err, stdout, stderr) => {
    // -128 is the Cancel button: an answer, not a failure.
    if (err && /-128/.test(String(stderr))) return res.json({ success: true, cancelled: true, folderPath: null });
    const folderPath = String(stdout || '').trim();
    if (err || !folderPath) return res.status(400).json({ success: false, error: 'Could not open the folder dialog' });
    res.json({ success: true, folderPath });
  });
});

app.get('/api/system/folders', (req, res) => {
  try {
    const home = require('os').homedir();
    const targetDir = resolveFolder(req.query.dir || home);
    const folders = fs.readdirSync(targetDir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.') && e.name !== 'node_modules' && projectFiles.entryType(path.join(targetDir, e.name), e) === 'directory')
      .map(e => ({ name: e.name, path: path.join(targetDir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    res.json({
      success: true,
      cwd: process.cwd(),
      home,
      currentDir: targetDir,
      parentDir: path.dirname(targetDir),
      folders,
      // Windows has no folder above the drives, so the other drives are listed here.
      drives: process.platform === 'win32' ? 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('').map(d => `${d}:\\`).filter(d => fs.existsSync(d)) : [],
    });
  } catch (e) {
    const status = e.code === 'NO_DIR' ? 404 : e.status || 500;
    res.status(status).json({ success: false, error: e.status ? e.message : folderError(e), code: e.code });
  }
});

// 8. Cache Stats
app.get('/api/cache/stats', (req, res) => {
  res.json({ success: true, stats: responseCache.getStats() });
});

// 10. Provider Router Status
app.get('/api/providers', (req, res) => {
  res.json({ success: true, providers: providerRouter.getRouteStats() });
});

// Provider health + auto-switch status (NIM latency/errors → local Ollama)
app.get('/api/health/switch', (req, res) => {
  res.json({ success: true, health: providerHealth.getStatus() });
});

// Execute a code snippet and return stdout/stderr + rendered images (matplotlib etc.)
// Same gate as the terminals (it runs code on this machine).
app.post('/api/execute', terminalGate, asyncRoute(async (req, res) => {
  const { language, code } = bodyObject(req);
  if (typeof code !== 'string' || !code.trim()) return res.status(400).json({ error: 'code must be a non-empty string' });
  if (language !== undefined && typeof language !== 'string') return res.status(400).json({ error: 'language must be a string' });
  try {
    const result = await codeExecutor.execute(language, code);
    res.json({ success: true, result });
  } catch (e) {
    logger.error('execute failed', { error: e.message });
    res.json({ success: false, error: e.message });
  }
}));

// 11. Rate Limiter Stats
app.get('/api/rate-limiter', (req, res) => {
  res.json({ success: true, stats: rateLimiter.getStats() });
});

// 12. Prometheus-style metrics, from the usage ledger.
app.get('/api/metrics', (req, res) => {
  const cacheStats = responseCache.getStats();
  const sessionStats = sessionManager.getStats();
  const rateStats = rateLimiter.getStats();
  const providerData = providerRouter.getRouteStats();
  const day = ledger.summary({ range: '24h' }).totals;
  const legacy = ledger.legacyStats();
  const lines = [
    '# HELP swarm_total_requests Completed model calls (90d)',
    '# TYPE swarm_total_requests counter',
    `swarm_total_requests ${legacy.totalRequests}`,
    `swarm_cached_requests ${legacy.totalCachedRequests}`,
    `swarm_rate_limited ${legacy.totalRateLimited}`,
    `swarm_failovers ${legacy.totalFailovers}`,
    '# HELP swarm_total_tokens Tokens processed (90d)',
    '# TYPE swarm_total_tokens counter',
    `swarm_total_tokens ${legacy.totalTokens}`,
    `swarm_prompt_tokens ${legacy.totalPromptTokens}`,
    `swarm_completion_tokens ${legacy.totalCompletionTokens}`,
    `swarm_tokens_24h ${day.totalTokens}`,
    `swarm_exact_usage_share_24h ${day.exactShare.toFixed(3)}`,
    `swarm_cost_usd_24h ${day.costUsd}`,
    '# HELP swarm_active_sessions Active sessions',
    '# TYPE swarm_active_sessions gauge',
    `swarm_active_sessions ${sessionStats.activeSessions}`,
    `swarm_cache_size ${cacheStats.size}`,
    `swarm_cache_hits ${cacheStats.hits}`,
    `swarm_cache_misses ${cacheStats.misses}`,
    `swarm_cache_hit_rate ${parseFloat(cacheStats.hitRate) || 0}`,
    ...Object.entries(rateStats).filter(([k]) => k !== 'perKey').map(([k, v]) => `swarm_rate_limit_utilization{pool="${k}"} ${v.utilization}`),
    ...Object.entries(providerData.providers).map(([k, v]) =>
      `swarm_provider_status{provider="${k}"} ${v.status === 'healthy' ? 1 : v.status === 'degraded' ? 0.5 : 0}`),
    ...Object.entries(legacy.providerBreakdown).map(([k, v]) => `swarm_provider_requests{provider="${k}"} ${v.requests}`),
  ];
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(lines.join('\n'));
});

// ─── Provider-Routed SSE Streaming Chat Endpoint ───────────────────────────
// Builds the prompt (system + memory + RAG + history, compressed), serves identical
// repeats from the response cache, and otherwise hands the request to the gateway, which
// routes, streams, fails over and records usage. This handler only translates gateway
// events into the SSE protocol the clients speak.
// Does this text hold an API key? The page asks before it sends, so a pasted key is not even
// kept as a conversation title. The message routes refuse one as well.
app.post('/api/keys/detect', (req, res) => {
  const found = findKey(bodyObject(req).text);
  res.json({ success: true, found: !!found, provider: found ? found.provider : null, name: found ? found.name : null, key: found ? found.key : null });
});

app.post('/api/chat/stream', refuseKeyIn('message'), async (req, res) => {
  const { message, mode = 'simple', model: rawModel = 'auto', history = [], skills: skillIds = [] } = req.body || {};
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Message is required' });
  }

  const convo = resolveConvo(req, mode, rawModel);
  convo.append('user', message, { mode });

  // Headers are deferred until the route is known, so the routing decision can ride out
  // on X-Swarm-Decision for clients that never read the SSE body.
  let sseOpen = false;
  const sse = new SSEWriter(res);
  const openSSE = (extra = {}) => {
    if (sseOpen) return;
    sseOpen = true;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    for (const [k, v] of Object.entries(extra)) if (v != null) res.setHeader(k, String(v).slice(0, 900));
    res.flushHeaders();
  };

  // A client that stops or navigates away cancels the upstream request too — it used to
  // keep generating (and spending the key's quota) for an answer nobody would read.
  const abort = new AbortController();
  let finished = false;
  res.on('close', () => { if (!finished) abort.abort(); try { sse.end(); } catch (e) {} });
  try {
    await answerChat({
      convo, message, mode, rawModel, history, skills: skillsText(skillIds, convo), memOwner: memoryOwner(req), owner: req.owner,
      strategy: req.headers['x-routing-strategy'] || req.body.strategy || undefined, compress: req.headers['x-compression'], signal: abort.signal,
    }, { send: (frame) => sse.send(frame), open: openSSE });
  } finally {
    finished = true;
    sse.end();
  }
});

/**
 * Auto's answer to one message: builds the prompt (mode, memory, matching code, skills, the
 * conversation), streams the answer through the gateway and keeps it. `send` gets the frames
 * POST /api/chat/stream sends; `open` gets the response headers once the route is known.
 */
async function answerChat({ convo, message, mode, rawModel, history = [], skills = '', memOwner = null, owner = null, strategy, compress, signal }, { send, open = () => {} }) {
  const sysPrompt = SYSTEM_PROMPTS[mode] || SYSTEM_PROMPTS.simple;
  const project = convo.projectId ? projectManager.outline(convo.projectId) : '';
  const globalContext = memoryPipeline.getContextHeader(mode, memOwner, { project });
  const cachedPlan = convo.getCachedPlan();
  const sessionContext = cachedPlan && mode === 'build'
    ? `\n- SESSION CACHED PLAN:\n${String(cachedPlan.planText || cachedPlan).substring(0, 1500)}` : '';

  let retrievedContext = '';
  // Not when nobody can answer: the search may wait for its model, and the person needs a key first.
  if ((mode === 'simple' || convo.projectId) && hasAnyProvider()) {
    retrievedContext = await gatherRetrievedContext(convo.projectId, message);
  }
  const ragBlock = retrievedContext ? `\n\n${retrievedContext}` : '';
  const skillsBlock = skills ? `\n\n[Skills to follow]\n${skills}` : '';
  const systemContent = `${sysPrompt}\n\n${globalContext}${sessionContext}${skillsBlock}${ragBlock}`;
  // The same prompt without the last-tasks line, for the cache key only. That line changes after
  // every reply, so a key that held it could never match a repeat (bug C-10).
  const keyContent = `${sysPrompt}\n\n${memoryPipeline.getContextHeader(mode, memOwner, { recent: false, project })}${sessionContext}${skillsBlock}${ragBlock}`;

  const convoHistory = convo.kind === 'none' ? (Array.isArray(history) ? history : []) : convo.getHistory();
  let cleanHistory = convoHistory.filter((h) => (h.role === 'user' || h.role === 'assistant') && (!h.mode || h.mode === mode));
  if (cleanHistory.length && cleanHistory[cleanHistory.length - 1].content === message) cleanHistory = cleanHistory.slice(0, -1);
  const rawMessages = [
    { role: 'system', content: systemContent },
    ...cleanHistory.slice(-6).map((h) => ({ role: h.role, content: hideKeys(h.content) })),
    { role: 'user', content: message },
  ];

  const compression = compressor.compress(rawMessages, { mode: compress });
  const formattedMessages = compression.messages;
  const temperature = temperatureFor(mode);
  const savedTokens = compression.stats ? (compression.stats.savedTokens || Math.round((compression.stats.savedChars || 0) / 4)) : 0;

  // The key is the conversation as sent, with the stable system text (see keyContent).
  const keyMessages = [{ role: 'system', content: keyContent }, ...rawMessages.slice(1)];
  const cachedResponse = await responseCache.get(keyMessages, rawModel, mode, temperature);
  if (cachedResponse && cachedResponse.fullText) {
    open({ 'X-Swarm-Decision': 'strategy=cache; provider=cache; score=1' });
    send({ type: 'meta', cached: true, provider: 'cache', model: cachedResponse.model || rawModel, sessionId: convo.id, projectId: convo.projectId, chatId: convo.chatId });
    const text = cachedResponse.fullText;
    const chunkSize = Math.max(1, Math.floor(text.length / 20));
    for (let i = 0; i < text.length; i += chunkSize) send({ type: 'chunk', content: text.substring(i, i + chunkSize) });
    const st = cachedResponse.stats || {};
    ledger.record({
      kind: 'chat', provider: 'cache', model: cachedResponse.model || rawModel, mode, owner, ok: true, cached: true,
      exact: false, chatId: convo.chatId || convo.id,
    });
    send({ type: 'done', cached: true, stats: { ...st, ttftMs: 0, tps: 0, cached: true, savedTokens: st.totalTokens || 0 } });
    convo.append('assistant', text, { mode, cached: true });
    return;
  }

  let fullText = '';
  let reasoningStarted = false;
  let reasoningChunks = 0;
  try {
    const out = await gateway.complete({
      mode, message, messages: formattedMessages, model: rawModel, strategy, temperature,
      signal, kind: 'chat', chatId: convo.chatId || convo.id, compressionSaved: savedTokens,
      onEvent: (ev) => {
        if (ev.type === 'route') {
          open({
            'X-Swarm-Decision': routingEngine.headerFor({ ...(ev.decision || {}), provider: ev.provider, model: ev.model }),
            'X-Swarm-Compression': compressor.headerFor(compression.stats),
          });
          send({
            type: 'meta', provider: ev.provider, model: ev.model, keyId: ev.account, maskedKey: ev.masked,
            sessionId: convo.id, projectId: convo.projectId, chatId: convo.chatId, autoMode: rawModel === 'auto',
            taskType: ev.task, failover: ev.failover, compression: compression.stats,
            decision: ev.decision ? {
              strategy: ev.decision.strategy, score: ev.decision.score, rationale: ev.decision.rationale,
              candidates: ev.decision.candidates, rejected: ev.decision.rejected,
            } : null,
          });
        } else if (ev.type === 'token') {
          fullText += ev.text;
          send({ type: 'chunk', content: ev.text });
        } else if (ev.type === 'reasoning') {
          if (!reasoningStarted) { reasoningStarted = true; send({ type: 'reasoning_start' }); }
          reasoningChunks++;
          send({ type: 'reasoning_token', content: ev.text });
        } else if (ev.type === 'info') {
          send({ type: 'info', message: ev.message });
        }
      },
    });

    if (reasoningStarted) send({ type: 'reasoning_end', totalReasoningTokens: out.usage.reasoningTokens || reasoningChunks });
    const u = out.usage || {};
    const stats = {
      promptTokens: u.promptTokens || 0, completionTokens: u.completionTokens || 0,
      reasoningTokens: u.reasoningTokens || 0, cachedTokens: u.cachedTokens || 0,
      totalTokens: (u.promptTokens || 0) + (u.completionTokens || 0), exact: !!u.exact,
      ttftMs: out.ttftMs || 0, tps: out.tps || 0, durationMs: out.durationMs || 0,
      costUsd: out.costUsd || 0, failovers: out.failovers || 0, savedTokens, partial: !!out.partial,
    };
    const text = out.text || fullText;

    if (!out.partial && (mode === 'plan' || mode === 'swarm')) {
      memoryPipeline.setLastPlan(text, memOwner);
      convo.setCachedPlan(text);
    }
    convo.append('assistant', text, { mode, tokens: stats.totalTokens, provider: out.provider, model: out.model, partial: !!out.partial });
    memoryPipeline.recordTask(out.provider, message, text, stats.totalTokens, memOwner);
    // Long-term vector memory: fold this exchange into the project's index.
    if (convo.projectId && text) {
      projectManager.remember(convo.projectId, `Q: ${message}\nA: ${text.slice(0, 1500)}`, { chatId: convo.chatId });
    }
    if (!out.partial && text) {
      responseCache.set(keyMessages, rawModel, mode, temperature, { fullText: text, stats, model: out.model }).catch(() => {});
    }
    send({ type: 'done', stats, provider: out.provider, model: out.model, partial: !!out.partial, error: undefined });
  } catch (err) {
    if (err.name === 'AbortError') {
      if (fullText) convo.append('assistant', fullText, { mode, partial: true });
      return;
    }
    logger.error('Chat failed', { error: err.message, code: err.code, chatId: convo.chatId || convo.id });
    open({ 'X-Swarm-Decision': `strategy=none; provider=none; reason=${err.code || 'error'}` });
    send({ type: 'error', error: err.message, code: err.code || 'ERROR' });
  }
}

// ─── MoA Pipeline Streaming Endpoint ─────────────────────────────────────────
app.post('/api/moa/stream', refuseKeyIn('message'), async (req, res) => {
  const { message, history = [], model, provider, speed = 'quality', skills: skillIds = [] } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }

  const convo = resolveConvo(req, 'moa', model);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const startedAt = Date.now();
  const send = (data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    if (res.flush) res.flush();
  };
  // Keep-alive heartbeat: during a long silent stage (e.g. the critic waiting on the
  // 70B endpoint) this proves the pipeline is alive and drives the client's "thinking"
  // animation / elapsed clock, and stops proxies from dropping an idle SSE connection.
  const heartbeat = setInterval(() => send({ type: 'moa_heartbeat', elapsedMs: Date.now() - startedAt }), 2500);
  // NOTE: detect a real client disconnect via the RESPONSE stream. `req`'s 'close'
  // fires as soon as the (buffered) request body is consumed, which would gag the
  // whole SSE stream after the first event.
  // A closed tab or a Stop click aborts the pipeline, so it stops spending tokens on an
  // answer nobody will read.
  const abort = new AbortController();
  res.on('close', () => { clearInterval(heartbeat); if (!res.writableEnded) abort.abort(); });
  try {
    await answerMoa({ convo, message, history, model, provider, speed, skills: skillsText(skillIds, convo), memOwner: memoryOwner(req), owner: req.owner, signal: abort.signal }, send);
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

/** Multi-agent's answer to one message. `writeEvent` gets the frames POST /api/moa/stream sends (docs/api.md). */
async function answerMoa({ convo, message, history = [], model, provider, speed = 'quality', skills = '', memOwner = null, owner = null, signal }, writeEvent) {
  // The conversation so far comes from where it is kept; a client without one sends its own.
  // A project also supplies an indexed codebase for the pipeline's Knowledge Retrieval stage.
  const convoHistory = (convo.kind === 'none' ? (Array.isArray(history) ? history : []) : convo.getHistory())
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant'))
    .slice(-8).map((h) => ({ role: h.role, content: hideKeys(h.content) }));
  convo.append('user', message, { mode: 'moa' });
  const memoryContext = memoryPipeline.getContextHeader('simple', memOwner, { project: convo.projectId ? projectManager.outline(convo.projectId) : '' });

  // User model preference — lets MoA run on a chosen model (incl. a local Ollama model).
  // Always carries the speed flag ('quality' | 'fast') so agents route accordingly.
  let modelPref = { speed };
  if (model && model !== 'auto') {
    const isOllama = String(model).startsWith('ollama/') || provider === 'ollama';
    modelPref.provider = isOllama ? 'ollama' : (provider || 'nvidia');
    modelPref.model = model;
  }

  // ── MoA result cache key ─────────────────────────────────────────────────
  // Keyed by the message + speed + a compact recent-history signature + the project and
  // its index version (so a reindex busts stale answers). Identical repeats replay in ms.
  const projIndexVer = convo.projectId ? (projectManager.get(convo.projectId)?.index?.finishedAt || 0) : 0;
  const histSig = (convoHistory || []).slice(-4).map(h => `${(h.role || '')[0] || ''}:${String(h.content || '').slice(0, 80)}`).join('|');
  const moaCacheMsgs = [
    { role: 'system', content: `moa|${speed}|proj:${convo.projectId || 'none'}|ver:${projIndexVer}|skills:${skills}|${histSig}` },
    { role: 'user', content: message },
  ];
  const moaCacheModel = model || 'auto';

  const startedAt = Date.now();
  let firstTokenAt = 0;
  const markFirst = () => { if (!firstTokenAt) firstTokenAt = Date.now(); };
  let shown = '';         // the answer as the page has it so far

  try {
    writeEvent({ type: 'moa_start', message: 'MoA pipeline initialized' });
    if (!hasAnyProvider()) throw unavailableError();

    // ── Instant replay on an identical repeat request ────────────────────────
    const cachedMoa = await responseCache.get(moaCacheMsgs, moaCacheModel, 'moa', 0);
    if (cachedMoa && cachedMoa.fullText) {
      ledger.record({ kind: 'moa', provider: 'cache', model: moaCacheModel, mode: 'moa', owner, ok: true, cached: true });
      const finalText = cachedMoa.fullText;
      writeEvent({ type: 'moa_status', stage: 'cache', message: 'The same request was answered before: showing that answer' });
      writeEvent({ type: 'moa_plan', tasks: cachedMoa.tasks || [], thinking: '' });
      const chunkSize = Math.max(24, Math.floor(finalText.length / 24));
      for (let i = 0; i < finalText.length; i += chunkSize) {
        writeEvent({ type: 'moa_final_chunk', content: finalText.slice(i, i + chunkSize) });
      }
      convo.append('assistant', finalText, { mode: 'moa', cached: true, run: cachedMoa.run });
      writeEvent({
        type: 'moa_done', cached: true, taskCount: cachedMoa.taskCount || 0, run: cachedMoa.run,
        finalResult: finalText, elapsedMs: Date.now() - startedAt,
        stats: { totalTokens: 0, completionTokens: 0, ttftMs: 0, tps: 0, cached: true },
      });
      return;
    }

    const WORK = { research: 'Researching', coding: 'Coding', math: 'Reasoning', writing: 'Writing' };
    const result = await moa.orchestrator.execute(message, convoHistory, (event) => {
      const at = { stage: event.agent, taskId: event.taskId };
      const by = { provider: event.provider, model: event.model };
      switch (event.type) {
        case 'pipeline_start': writeEvent({ type: 'moa_status', stage: 'planning', message: 'Planning the work' }); break;
        case 'planner_start': if (event.provider !== 'local') writeEvent({ type: 'moa_status', stage: 'planning', message: `Planning with ${event.model}`, ...by }); break;
        case 'plan_ready': writeEvent({ type: 'moa_plan', tasks: event.tasks, thinking: event.thinking }); break;
        case 'knowledge_start': writeEvent({ type: 'moa_status', stage: 'knowledge', message: 'Looking for matching code and earlier results' }); break;
        case 'knowledge_done':
          writeEvent({ type: 'moa_knowledge', count: event.count, sources: event.sources });
          writeEvent({ type: 'moa_status', stage: 'knowledge', message: event.count ? `Found ${event.count} relevant snippet${event.count === 1 ? '' : 's'}` : 'Nothing relevant in the project or earlier results' });
          break;
        case 'agent_start': writeEvent({ type: 'moa_status', ...at, ...by, revision: event.revision, message: `${event.revision ? 'Correcting' : WORK[event.agent]}: ${event.description}` }); break;
        case 'research_web': {
          // Surface the (otherwise silent) web-scraping phase so the UI keeps narrating.
          const hosts = (event.urls || []).map((u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return u; } });
          writeEvent({ type: 'moa_status', stage: 'research', taskId: event.taskId, message: `Reading ${hosts.join(', ')}` });
          break;
        }
        case 'agent_chunk': markFirst(); writeEvent({ type: 'moa_chunk', ...at, content: event.content }); break;
        case 'agent_reasoning': markFirst(); writeEvent({ type: 'moa_reasoning', taskId: event.taskId, agent: event.agent, content: event.content }); break;
        case 'agent_restart': writeEvent({ type: 'moa_task_restart', ...at }); break;
        case 'agent_done': writeEvent({ type: 'moa_task_done', ...at, ...by, ms: event.ms, truncated: event.truncated, revised: event.revised }); break;
        case 'agent_failed': writeEvent({ type: 'moa_task_failed', ...at, error: event.error, stopped: event.stopped }); break;
        case 'critic_start': writeEvent({ type: 'moa_status', stage: 'critic', message: 'Reviewing the results' }); break;
        case 'critic_review': {
          const r = event.review || {};
          writeEvent({ type: 'moa_critic_review', taskId: event.taskId, agent: event.agent, verdict: r.verdict, summary: r.summary, issues: r.issues });
          break;
        }
        case 'critic_error': writeEvent({ type: 'moa_notice', level: 'warn', stage: 'critic', message: `The results were not reviewed: ${event.error}` }); break;
        case 'pipeline_revision': writeEvent({ type: 'moa_status', stage: 'revision', message: event.message }); break;
        case 'aggregator_start': writeEvent({ type: 'moa_status', stage: 'aggregating', message: 'Writing the answer', ...by }); break;
        case 'aggregator_chunk': markFirst(); shown += event.content; writeEvent({ type: 'moa_final_chunk', content: event.content }); break;
        case 'aggregator_restart': shown = ''; writeEvent({ type: 'moa_final_restart' }); break;
        // Neither ends the run: a partial result still follows.
        case 'pipeline_error': writeEvent({ type: 'moa_notice', level: 'warn', stage: 'timeout', message: event.error }); break;
        case 'pipeline_partial': writeEvent({ type: 'moa_notice', level: 'info', stage: 'partial', message: event.message }); break;
        default: break;
      }
    }, modelPref, { projectId: convo.projectId, memoryContext, skills, speed, signal });

    const nowMs = Date.now();
    // Counted per call by llm-call, exact where the provider reports it.
    const { promptTokens, completionTokens, exact } = result.usage;
    const totalTokens = promptTokens + completionTokens;

    // Persist the final answer into the conversation + project vector memory. Stopped before any
    // agent finished: what the page already showed is the answer.
    const stopped = signal.aborted;
    const answer = stopped && shown.trim() && !result.agentOutputs.some((o) => o.ok) ? shown : result.finalResult || '';
    convo.append('assistant', answer, { mode: 'moa', tokens: totalTokens, partial: stopped || undefined, run: result.run });
    if (convo.projectId && !stopped && result.agentOutputs.some((o) => o.ok)) {
      projectManager.remember(convo.projectId, `Q: ${message}\nA: ${String(answer).slice(0, 1500)}`, { chatId: convo.chatId });
    }

    // Cache a good final result so an identical repeat replays instantly.
    if (!stopped && !result.failedTasks && result.finalResult.length > 12) {
      responseCache.set(moaCacheMsgs, moaCacheModel, 'moa', 0, {
        fullText: result.finalResult,
        taskCount: result.taskCount,
        tasks: result.plan.tasks,
        run: result.run,
      }).catch(() => {});
    }

    const ttftMs = firstTokenAt ? firstTokenAt - startedAt : 0;
    const tps = Math.round(completionTokens / Math.max(0.1, (nowMs - (firstTokenAt || startedAt)) / 1000));

    writeEvent({
      type: 'moa_done',
      taskCount: result.taskCount,
      finalResult: answer,
      run: result.run,
      elapsedMs: nowMs - startedAt,
      stats: { totalTokens, promptTokens, completionTokens, exact, ttftMs, tps },
    });

  } catch (err) {
    logger.error('MoA pipeline error', { error: err.message });
    writeEvent({ type: 'moa_error', error: err.message, code: err.code });
  }
}

// ─── Auto and Multi-agent in a conversation ──────────────────────────────────
// Conversations (server/agents/sessions.js) are where every turn is kept, whoever answers: they
// run Auto and Multi-agent through these, and store what comes back themselves.
const conversations = require('./server/agents/sessions');

/** A conversation in the shape the two functions above read. */
function sessionConvo(session, history) {
  const projectId = session.projectId && projectManager.get(session.projectId) ? session.projectId : null;
  return {
    kind: 'conversation', projectId, chatId: session.id, id: session.id,
    getHistory: () => history, append: () => {}, setCachedPlan: () => {}, getCachedPlan: () => null,
  };
}

/** The frame that ends a turn, as usage and the numbers shown under the answer. */
function turnStats(frame, emit) {
  const { promptTokens = 0, completionTokens = 0, cachedTokens = 0, reasoningTokens = 0, costUsd = 0, exact, ttftMs, tps, failovers, savedTokens, partial } = frame.stats || {};
  if (!frame.cached) emit({ type: 'usage', inputTokens: promptTokens, outputTokens: completionTokens, cachedTokens, reasoningTokens, costUsd, exact: !!exact });
  return { ttftMs, tps, failovers, savedTokens, partial: partial || undefined, cached: frame.cached || undefined };
}

conversations.runners.auto = async ({ session, prompt, history, skillsText: skills, options, signal, emit }) => {
  let stats;
  await answerChat({
    convo: sessionConvo(session, history), message: prompt, mode: 'simple', rawModel: session.model || 'auto', skills,
    memOwner: options.memoryOwner, owner: session.owner, signal,
  }, {
    send: (f) => {
      if (f.type === 'meta') emit({ type: 'route', provider: f.provider, model: f.model, cached: f.cached });
      else if (f.type === 'chunk') emit({ type: 'text', text: f.content });
      else if (f.type === 'reasoning_token') emit({ type: 'thinking', text: f.content });
      else if (f.type === 'info') emit({ type: 'info', message: f.message });
      else if (f.type === 'error') emit({ type: 'error', message: f.error, code: f.code });
      else if (f.type === 'done') stats = turnStats(f, emit);
    },
  });
  return { stats, stopped: signal.aborted };
};

conversations.runners.moa = async ({ session, prompt, history, skillsText: skills, options, signal, emit }) => {
  let stats, run;
  let said = false;
  const model = session.model && session.model !== 'auto' ? session.model : undefined;
  await answerMoa({
    convo: sessionConvo(session, history), message: prompt, model, speed: options.fast ? 'fast' : 'quality', skills,
    memOwner: options.memoryOwner, owner: session.owner, signal,
  }, (f) => {
    if (f.type === 'moa_final_chunk') { said = true; emit({ type: 'text', text: f.content }); }
    else if (f.type === 'moa_final_restart') { said = false; emit({ type: 'restart' }); }
    else if (f.type === 'moa_error') emit({ type: 'error', message: f.error, code: f.code });
    else if (f.type === 'moa_done') {
      // Stopped before any part was finished: there is nothing to show but that it stopped.
      if (!said && f.finalResult && !(signal.aborted && !f.run.tasks.some((task) => task.status === 'done'))) emit({ type: 'text', text: f.finalResult });
      run = f.run;
      emit({ type: 'moa_run', run });
      stats = turnStats(f, emit);
    } else emit(f);
  });
  return { stats, run, stopped: signal.aborted };
};

// MoA Pipeline Stats
app.get('/api/moa/stats', (req, res) => {
  const stats = moa.orchestrator.getStats();
  const knowledgeStats = moa.knowledge.getStats();
  const moeStats = moa.moeRouter.getStats();
  res.json({ success: true, stats: { pipeline: stats, knowledge: knowledgeStats, moe: moeStats } });
});

// ─── Projects & Chats (Antigravity-style local workspaces) ───────────────────
// Project and chat ids become folder and file names: refuse anything but a plain id before any
// route below sees it (bugs V-05, V-06).
app.use('/api/projects/:id', (req, res, next) => {
  if (!isSafeId(req.params.id)) return res.status(400).json({ success: false, error: 'Invalid project id', code: 'BAD_ID' });
  next();
});
// A project (and so its files and chats) someone may not see answers "not found" (bug V-26).
app.use('/api/projects/:id', (req, res, next) => {
  const project = projectManager.get(req.params.id);
  if (project && !canSee(project, req)) return res.status(404).json({ success: false, error: 'Project not found' });
  next();
});
app.use('/api/projects/:id/chats/:chatId', (req, res, next) => {
  if (!isSafeId(req.params.chatId)) return res.status(400).json({ success: false, error: 'Invalid chat id', code: 'BAD_ID' });
  next();
});

app.get('/api/projects', (req, res) => {
  res.json({ success: true, projects: projectManager.list().filter((p) => canSee(p, req)) });
});

app.post('/api/projects', (req, res) => {
  const { name, folderPath } = bodyObject(req);
  if (name !== undefined && name !== null && typeof name !== 'string') return res.status(400).json({ success: false, error: 'name must be a string', code: 'BAD_FIELD' });
  try {
    const project = projectManager.create({ name, folderPath, owner: ownerOf(req), canReuse: (p) => canSee(p, req) });
    res.json({ success: true, project });
  } catch (e) {
    const status = e.status || 500;
    logger.warn('Project create failed', { error: e.message });
    res.status(status).json({ success: false, error: e.message, code: e.code });
  }
});

app.get('/api/projects/:id', (req, res) => {
  const project = projectManager.get(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  res.json({ success: true, project: projectManager._public(project) });
});

app.post('/api/projects/:id/reindex', (req, res) => {
  const project = projectManager.reindex(req.params.id);
  if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
  res.json({ success: true, project });
});

app.delete('/api/projects/:id', (req, res) => {
  if (!projectManager.remove(req.params.id)) return res.status(404).json({ success: false, error: 'Project not found' });
  conversations.removeProject(req.params.id);
  res.json({ success: true });
});

app.get('/api/projects/:id/tree', (req, res) => {
  const tree = projectManager.getTree(req.params.id);
  res.json({ success: true, tree });
});

// The explorer: one folder at a time, with details (server/files.js).
function withProject(handler) {
  return async (req, res) => {
    const project = projectManager.get(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found' });
    try { res.json({ success: true, ...(await handler(project.folderPath, req)) }); } catch (e) {
      if (!e.status) logger.error('Project file request failed', { error: e.message });
      res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'Internal server error' });
    }
  };
}
app.get('/api/projects/:id/dir', withProject((root, req) => projectFiles.listDir(root, req.query.path || '')));
app.get('/api/projects/:id/stat', withProject(async (root, req) => ({ entry: await projectFiles.stat(root, req.query.path || '') })));
app.get('/api/projects/:id/summary', withProject((root, req) => projectFiles.summary(root, req.query.path || '')));
app.get('/api/projects/:id/find', withProject((root, req) => projectFiles.find(root, req.query.q || '')));
// Show a file or folder in Finder / File Explorer. Only from this computer: it opens a
// window on the machine running Swarm.
app.post('/api/projects/:id/reveal', withProject(async (root, req) => {
  if (!req.loopback) throw Object.assign(new Error('Only available on the computer running Swarm.'), { status: 403 });
  const full = projectFiles.resolveInside(root, requireString(bodyObject(req).path, 'path', { optional: true, allowEmpty: true }));
  if (!full || !fs.existsSync(full)) throw Object.assign(new Error('Not found.'), { status: 404 });
  const { execFile } = require('child_process');
  if (process.platform === 'darwin') execFile('open', ['-R', full]);
  // Explorer reads its own command line and wants the quotes around the path only.
  else if (process.platform === 'win32') execFile('explorer.exe', [`/select,"${full}"`], { windowsVerbatimArguments: true });
  else execFile('xdg-open', [fs.statSync(full).isDirectory() ? full : path.dirname(full)]);
  return {};
}));

// The path a request names, inside the project folder. A sibling folder like "<folder>-evil"
// and a link inside the project that points outside it are both refused (bug V-33): the
// deepest existing part of the path is resolved through links before it is compared.
function resolveProjectPath(project, relPath) {
  const base = path.resolve(project.folderPath);
  const full = path.resolve(base, relPath);
  return isInsideReal(base, full) ? full : null;
}

// File times are whole milliseconds, as in server/files.js, so a client can send one back.
const mtimeOf = (st) => Math.round(st.mtimeMs);

// The project and a safe full path for a file route, or an answer already sent.
function fileTarget(req, res, source) {
  const project = projectManager.get(req.params.id);
  if (!project) { res.status(404).json({ success: false, error: 'Project not found' }); return null; }
  const relPath = requireString(source.path, 'path');
  const fullPath = resolveProjectPath(project, relPath);
  if (!fullPath) { res.status(403).json({ success: false, error: 'Access denied' }); return null; }
  // `relPath` is the name every other route uses for this file ("./a//b.js" is "a/b.js").
  return { project, relPath: projectFiles.toRel(project.folderPath, fullPath), fullPath };
}

// Windows takes "notes: today.txt" as a hidden stream of a file called "notes", and cannot open
// names like "con" or "a." again. Refuse them before anything is written.
function badFileName(relPath) {
  if (process.platform !== 'win32') return null;
  const bad = relPath.split('/').find((n) => /[<>:"|?*]|[. ]$/.test(n) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n));
  return bad ? `Windows does not allow the name "${bad}"` : null;
}

const MAX_EDIT_BYTES = 5 * 1024 * 1024;

app.get('/api/projects/:id/file', (req, res) => {
  const t = fileTarget(req, res, req.query);
  if (!t) return;
  try {
    const st = fs.statSync(t.fullPath);
    if (st.isDirectory()) return res.status(400).json({ success: false, error: 'That is a folder, not a file', code: 'IS_DIR' });
    if (st.size > MAX_EDIT_BYTES) {
      return res.status(413).json({ success: false, error: `This file is too large for the editor (${Math.round(st.size / 1048576)} MB, the limit is 5 MB)`, code: 'TOO_LARGE' });
    }
    const file = decodeText(fs.readFileSync(t.fullPath));
    if (!file) return res.status(415).json({ success: false, error: 'This file is not text, so the editor cannot show it', code: 'BINARY' });
    res.json({ success: true, path: t.relPath, content: file.text, encoding: file.encoding, mtime: mtimeOf(st) });
  } catch (e) {
    const denied = e.code === 'EACCES' || e.code === 'EPERM';
    res.status(e.code === 'ENOENT' ? 404 : denied ? 403 : 500)
      .json({ success: false, error: e.code === 'ENOENT' ? 'File not found' : denied ? 'No permission to read this file' : 'Could not read the file' });
  }
});

// Save a file. `content` must be a string (a missing one used to empty the file). With
// `baseMtime` (the mtime the editor loaded) a file that changed since then answers 409.
app.put('/api/projects/:id/file', (req, res) => {
  const body = bodyObject(req);
  const t = fileTarget(req, res, body);
  if (!t) return;
  if (typeof body.content !== 'string') return res.status(400).json({ success: false, error: 'content must be a string', code: 'BAD_FIELD' });
  if (body.baseMtime !== undefined && body.baseMtime !== null && !Number.isFinite(body.baseMtime)) {
    return res.status(400).json({ success: false, error: 'baseMtime must be a number', code: 'BAD_FIELD' });
  }
  try {
    let current = null;
    let encoding = null;
    try {
      current = mtimeOf(fs.statSync(t.fullPath));
      encoding = detectEncoding(fs.readFileSync(t.fullPath));   // the file keeps the encoding it has
    } catch (e) { /* a new file */ }
    if (body.baseMtime != null && current !== null && current !== Math.round(body.baseMtime)) {
      return res.status(409).json({ success: false, error: 'The file changed on disk since you opened it', code: 'CONFLICT', mtime: current });
    }
    writeTextAtomic(t.fullPath, encodeText(body.content, encoding || 'utf8'));
    res.json({ success: true, mtime: mtimeOf(fs.statSync(t.fullPath)) });
  } catch (e) {
    res.status(e.code === 'ENOENT' ? 404 : 500).json({ success: false, error: e.code === 'ENOENT' ? 'Folder not found' : 'Could not save the file' });
  }
});

// Create a new file or directory (parents created as needed).
app.post('/api/projects/:id/file', (req, res) => {
  const body = bodyObject(req);
  const t = fileTarget(req, res, body);
  if (!t) return;
  if (body.content !== undefined && typeof body.content !== 'string') return res.status(400).json({ success: false, error: 'content must be a string', code: 'BAD_FIELD' });
  const badName = badFileName(t.relPath);
  if (badName) return res.status(400).json({ success: false, error: badName, code: 'BAD_NAME' });
  if (fs.existsSync(t.fullPath)) return res.status(409).json({ success: false, error: 'Already exists' });
  try {
    if (body.isDir) {
      fs.mkdirSync(t.fullPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(t.fullPath), { recursive: true });
      writeTextAtomic(t.fullPath, body.content || '');
    }
    res.json({ success: true, path: t.relPath });
  } catch (e) {
    res.status(500).json({ success: false, error: 'Could not create it' });
  }
});

// Rename or move a file/directory within the project.
app.patch('/api/projects/:id/file', (req, res) => {
  const body = bodyObject(req);
  const t = fileTarget(req, res, body);
  if (!t) return;
  const newFullPath = resolveProjectPath(t.project, requireString(body.newPath, 'newPath'));
  if (!newFullPath) return res.status(403).json({ success: false, error: 'Access denied' });
  const newRelPath = projectFiles.toRel(t.project.folderPath, newFullPath);
  const badName = badFileName(newRelPath);
  if (badName) return res.status(400).json({ success: false, error: badName, code: 'BAD_NAME' });
  // Where the disk ignores letter case, readme.md "exists" when README.md is renamed to it.
  const caseOnly = t.fullPath !== newFullPath && t.fullPath.toLowerCase() === newFullPath.toLowerCase() && realFolder(t.fullPath) === realFolder(newFullPath);
  if (fs.existsSync(newFullPath) && !caseOnly) return res.status(409).json({ success: false, error: 'Target already exists' });
  try {
    fs.mkdirSync(path.dirname(newFullPath), { recursive: true });
    fs.renameSync(t.fullPath, newFullPath);
    res.json({ success: true, path: newRelPath });
  } catch (e) {
    res.status(e.code === 'ENOENT' ? 404 : 500).json({ success: false, error: e.code === 'ENOENT' ? 'File not found' : 'Could not rename it' });
  }
});

app.delete('/api/projects/:id/file', (req, res) => {
  const t = fileTarget(req, res, req.query);
  if (!t) return;
  if (t.fullPath === path.resolve(t.project.folderPath)) {
    return res.status(403).json({ success: false, error: 'Access denied' });
  }
  try {
    fs.rmSync(t.fullPath, { recursive: true, force: true });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: 'Could not delete it' });
  }
});

app.get('/api/projects/:id/chats', (req, res) => {
  if (!projectManager.get(req.params.id)) return res.status(404).json({ success: false, error: 'Project not found' });
  res.json({ success: true, chats: projectManager.listChats(req.params.id) });
});

app.post('/api/projects/:id/chats', (req, res) => {
  const title = bodyObject(req).title;
  if (title !== undefined && title !== null && typeof title !== 'string') return res.status(400).json({ success: false, error: 'title must be a string', code: 'BAD_FIELD' });
  try {
    const chat = projectManager.createChat(req.params.id, { title });
    if (!chat) return res.status(404).json({ success: false, error: 'Project not found' });
    res.json({ success: true, chat });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message, code: e.code });
  }
});

app.get('/api/projects/:id/chats/:chatId', (req, res) => {
  const chat = projectManager.getChat(req.params.id, req.params.chatId);
  if (!chat) return res.status(404).json({ success: false, error: 'Chat not found' });
  res.json({ success: true, chat: { id: chat.id, title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, history: chat.history || [], lastCachedPlan: chat.lastCachedPlan } });
});

app.patch('/api/projects/:id/chats/:chatId', (req, res) => {
  const title = bodyObject(req).title;
  if (title !== undefined && title !== null && typeof title !== 'string') return res.status(400).json({ success: false, error: 'title must be a string', code: 'BAD_FIELD' });
  const updated = projectManager.renameChat(req.params.id, req.params.chatId, title);
  if (!updated) return res.status(404).json({ success: false, error: 'Chat not found' });
  res.json({ success: true, chat: updated });
});

app.post('/api/projects/:id/chats/:chatId/clear', (req, res) => {
  projectManager.clearChat(req.params.id, req.params.chatId);
  res.json({ success: true });
});

app.delete('/api/projects/:id/chats/:chatId', (req, res) => {
  if (!projectManager.deleteChat(req.params.id, req.params.chatId)) return res.status(404).json({ success: false, error: 'Chat not found' });
  res.json({ success: true });
});

// ─── Provider & Account Management (legacy endpoints; /api/keys is the new surface) ──
app.get('/api/providers/accounts', (req, res) => {
  res.json({ success: true, stats: providerRegistry.describe(req.owner) });
});

// Same rules as POST /api/keys: account vault when signed in, .env from this machine.
app.post('/api/providers/keys', account.addKeyHandler);

app.delete('/api/providers/keys/:id', (req, res) => {
  if (!req.query.provider) return res.status(400).json({ success: false, error: 'Missing provider' });
  req.params.provider = String(req.query.provider);
  account.deleteKeyHandler(req, res);
});

app.get('/api/providers/usage', (req, res) => {
  res.json({ success: true, usage: providerRegistry.getUsageSummary() });
});

// ─── Resource Settings ───────────────────────────────────────────────────────
// How much of this machine the IDE may use, owned by the user. See server/settings.js
// for why defaults are machine-derived and why `live: false` is surfaced honestly.
app.get('/api/settings', (req, res) => {
  res.json({ success: true, ...settings.describe() });
});

app.put('/api/settings', (req, res) => {
  const patch = bodyObject(req);
  const outOfRange = settings.rangeErrors(patch);
  if (Object.keys(outOfRange).length) {
    return res.status(400).json({ success: false, error: 'A setting is out of range', code: 'OUT_OF_RANGE', applied: {}, rejected: outOfRange });
  }
  const result = settings.set(patch);
  const rejectedKeys = Object.keys(result.rejected);
  res.status(rejectedKeys.length && !Object.keys(result.applied).length ? 400 : 200).json({
    success: rejectedKeys.length === 0,
    ...result,
    // Non-live keys are stored but cannot take effect until the process restarts. Saying
    // so is the difference between a settings screen people trust and one they don't.
    restartRequired: result.restartNeeded.length > 0,
    effective: settings.effective(),
    preset: settings.preset,
  });
});

app.post('/api/settings/preset', (req, res) => {
  const { preset } = req.body || {};
  const result = settings.applyPreset(preset);
  if (result.error) return res.status(400).json({ success: false, ...result });
  res.json({ success: true, ...result, restartRequired: true });
});

app.post('/api/settings/reset', (req, res) => {
  const { key } = req.body || {};
  res.json({ success: true, effective: settings.reset(key), preset: settings.preset });
});

// ─── Preferences ─────────────────────────────────────────────────────────────
// Theme, text sizes, editor, terminal and explorer options (server/preferences.js).
const preferences = require('./server/preferences');
app.get('/api/preferences', (req, res) => {
  res.json({ success: true, preferences: preferences.read(), defaults: preferences.defaults() });
});
app.put('/api/preferences', (req, res) => {
  res.json({ success: true, preferences: preferences.update(req.body || {}) });
});
app.post('/api/preferences/reset', (req, res) => {
  res.json({ success: true, preferences: preferences.reset() });
});

// ─── Routing Observability & Control ─────────────────────────────────────────
// Everything the router decided and why: live scores, circuit states, model lockouts
// and the last decisions taken. This is the debugging surface for "why did my request
// go to Cohere" — a question the old sort-by-two-fields router could not answer at all.
app.get('/api/routing', (req, res) => {
  res.json({
    success: true,
    routing: routingEngine.stats(),
    catalog: routingCatalog.all(),
    runtime: {
      pressure: macRuntime.snapshot().pressure,
      thermal: macRuntime.snapshot().thermal,
      load: macRuntime.snapshot().load,
      preferRemote: macRuntime.shouldPreferRemote(),
    },
  });
});

// Dry-run the router: score every provider for a hypothetical request and return the
// decision without spending a call. Useful for tuning strategies and for confirming a
// gate is doing what you think it is.
app.post('/api/routing/preview', (req, res) => {
  const { message = 'write a function', mode = 'build', model = 'auto', strategy } = req.body || {};
  const route = providerRouter.selectProvider(mode, message, model, { strategy });
  if (!route) return res.json({ success: false, error: 'No eligible provider', routing: routingEngine.stats() });
  res.json({
    success: true,
    provider: route.providerName,
    model: route.model,
    account: route.keyObj?.id,
    task: route.task,
    decision: route.decision,
    header: routingEngine.headerFor({ ...(route.decision || {}), model: route.model }),
  });
});

app.post('/api/routing/strategy', (req, res) => {
  const { strategy } = req.body || {};
  if (!STRATEGIES.includes(strategy)) {
    return res.status(400).json({ success: false, error: `Unknown strategy. Expected one of: ${STRATEGIES.join(', ')}` });
  }
  routingEngine.defaultStrategy = strategy;
  logger.info('Routing strategy changed', { strategy });
  res.json({ success: true, strategy });
});

app.get('/api/runtime', (req, res) => {
  const snapshot = macRuntime.snapshot();
  const concurrency = macRuntime.concurrency();
  res.json({
    success: true,
    state: snapshot,
    concurrency,
    advice: macRuntime.getOllamaAdvice(),
    // What the governor costs the machine, measured — so it can be held to account for
    // its own overhead rather than only reporting on everyone else's.
    sampler: macRuntime.samplerStats(),
    qos: {
      supported: snapshot.qosSupported,
      foreground: macRuntime.qosFor('foreground'),
      batch: macRuntime.qosFor('batch'),
      background: macRuntime.qosFor('background'),
    },
    containment: {
      supported: macRuntime.containmentSupported(),
      exec: macRuntime.containmentFor('exec'),
      background: macRuntime.containmentFor('background'),
      intern: macRuntime.containmentFor('intern'),
    },
    ollama: ollamaGovernor.stats(),
    connections: connectionPool.getStats(),
  });
});

// Local model residency. GET reports what is resident and what this machine should be
// running Ollama with; POST forces the eviction pass that pressure changes trigger.
app.get('/api/ollama/residency', asyncRoute(async (req, res) => {
  const [loaded, installed] = await Promise.all([ollamaGovernor.loaded(), ollamaGovernor.installed()]);
  res.json({
    success: true,
    reachable: loaded.reachable,
    resident: loaded.models,
    residentGb: Number(loaded.models.reduce((s, m) => s + m.sizeGb, 0).toFixed(2)),
    installed: installed.models,
    advice: macRuntime.getOllamaAdvice(loaded.models.map(m => m.name)),
    governor: ollamaGovernor.stats(),
    recommendedCommand: ollamaGovernor.recommendedCommand(),
  });
}));

app.post('/api/ollama/evict', asyncRoute(async (req, res) => {
  const { model } = bodyObject(req);
  if (model !== undefined && typeof model !== 'string') return res.status(400).json({ success: false, error: 'model must be a string', code: 'BAD_FIELD' });
  if (model) {
    const ok = await ollamaGovernor.evict(model, 'manual');
    return res.json({ success: ok, model });
  }
  res.json({ success: true, result: await ollamaGovernor.enforce('manual api call') });
}));


// ─── Dispatch (Mobile Remote Task Queue) ─────────────────────────────────────
const dispatchQueue = [];   // in-memory for simplicity; persists across requests, not restarts

app.post('/api/dispatch', refuseKeyIn('message'), async (req, res) => {
  const { message, mode = 'simple', model = 'auto' } = req.body || {};
  if (!message) return res.status(400).json({ success: false, error: 'Message required' });

  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const task = { id, owner: ownerOf(req), message, mode, model, status: 'queued', createdAt: Date.now(), result: null, reasoning: '' };
  dispatchQueue.unshift(task);
  if (dispatchQueue.length > 100) dispatchQueue.length = 100;

  res.json({ success: true, task: { id, status: 'queued' } });

  // Execute in background, through the same gateway as interactive chat — routing,
  // failover and usage accounting included (dispatch used to try one key and give up).
  task.status = 'running';
  const sysPrompt = SYSTEM_PROMPTS[mode] || SYSTEM_PROMPTS.simple;
  gateway.complete({
    mode, message, model, kind: 'dispatch', temperature: temperatureFor(mode),
    messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: message }],
    onEvent: (ev) => {
      if (ev.type === 'route') { task.provider = ev.provider; task.usedModel = ev.model; }
      else if (ev.type === 'reasoning') task.reasoning += ev.text;
    },
  }).then((out) => {
    task.status = 'done';
    task.result = out.text;
    task.finishedAt = Date.now();
    task.provider = out.provider;
    task.usedModel = out.model;
    task.ttftMs = out.ttftMs;
    task.tps = out.tps;
    task.durationMs = out.durationMs;
    task.totalTokens = out.usage ? out.usage.promptTokens + out.usage.completionTokens : null;
  }).catch((err) => {
    task.status = 'error';
    task.result = err.message;
    task.finishedAt = Date.now();
  });
});

app.get('/api/dispatch/history', (req, res) => {
  const tasks = dispatchQueue.filter((t) => canSee(t, req)).map(t => ({
    id: t.id,
    status: t.status,
    mode: t.mode,
    provider: t.provider || null,
    model: t.usedModel || t.model || null,
    prompt: (t.message || '').slice(0, 120),
    createdAt: t.createdAt,
    finishedAt: t.finishedAt || null,
    durationMs: t.durationMs || (t.finishedAt ? t.finishedAt - t.createdAt : null),
    ttftMs: t.ttftMs || null,
    tps: t.tps || null,
    totalTokens: t.totalTokens || null,
    hasReasoning: !!(t.reasoning && t.reasoning.length > 0),
  }));
  res.json({ success: true, tasks });
});

app.get('/api/dispatch/:id', (req, res) => {
  const task = dispatchQueue.find(t => t.id === req.params.id && canSee(t, req));
  if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
  res.json({ success: true, task: { ...task, owner: undefined, message: undefined } });
});


// ─── Start Server ────────────────────────────────────────────────────────────
// Loopback by default. LAN access (the phone dispatch app) is opt-in with
// BIND_HOST=0.0.0.0 — `npm run dev:lan` — and every LAN request must be signed in.
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';

function lanAddress() {
  for (const iface of Object.values(require('os').networkInterfaces())) {
    for (const addr of (iface || [])) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return null;
}

// Every error from a route above ends here as JSON, with no stack (bugs V-01, V-35).
app.use(jsonErrorHandler);

account.wire();
ledger.load();
providerRegistry.ensureLoaded();

const server = http.createServer(app);
workbench.attachTerminalSockets(server);
server.keepAliveTimeout = 65000;

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use — is Swarm IDE already running? Set PORT to use another.\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, BIND_HOST, () => {
  const lan = BIND_HOST === '0.0.0.0' ? lanAddress() : null;
  console.log('\n==================================================');
  console.log('  Swarm IDE');
  // The address it really listens on: `localhost` can resolve to IPv6 first and reach a
  // different app that has the same port there.
  console.log(`  Open:     http://127.0.0.1:${PORT}`);
  require('./server/auth/launch').announce({ port: PORT });
  if (lan) console.log(`  Mobile:   http://${lan}:${PORT}/mobile/  (sign in required)`);
  console.log(`  Data:     ${paths.DATA_DIR}`);
  console.log('==================================================\n');
  // Another app (a Next.js dev server, say) can hold the same port on IPv6. Browsers try
  // "localhost" as ::1 first and land on that app instead of this one, which looks like
  // Swarm is broken. Say so, once, rather than leave it to be guessed.
  if (BIND_HOST === '127.0.0.1') {
    const probe = require('net').connect({ host: '::1', port: PORT });
    probe.setTimeout(800, () => probe.destroy());
    probe.on('connect', () => {
      probe.destroy();
      logger.warn('Another app is listening on localhost:' + PORT + ' (IPv6). Open Swarm at http://127.0.0.1:' + PORT + ', or start it with another PORT.');
    });
    probe.on('error', () => {});
  }
  logger.info('Server started', { port: PORT, host: BIND_HOST, lanIp: lan, dataDir: paths.DATA_DIR });
  providerRouter.startHealthCheck();
  modelCatalog.start(providerRegistry);
  providerHealth.startMonitor();
  macRuntime.start();
  ollamaGovernor.attach();
  terminals.startReaper();
});

// Children (shells, Claude Code runs) must not outlive the server.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutting down', { signal, terminals: terminals.list().length });
  try { terminals.killAll(); } catch (e) { /* best effort */ }
  try { claudeAgents.stopAll(); } catch (e) { /* best effort */ }
  try { hub.stopAll(); } catch (e) { /* best effort */ }
  try { ledger.flush(); } catch (e) { /* best effort */ }
  try { memoryPipeline.flush(); } catch (e) { /* best effort */ }
  // Session and vector files are written in the background; wait for those writes (bug V-10).
  // process.exit() gets no argument, so an exit code set by a fatal error survives.
  const flushed = Promise.all([sessionManager.flush(), projectManager.flush()])
    .then((all) => logger.info(all.every(Boolean) ? 'State flushed' : 'State flush timed out', { signal }))
    .catch((e) => logger.error('State flush failed', { error: e.message }));
  const done = () => flushed.then(() => process.exit());
  server.close(done);
  server.closeIdleConnections();
  setTimeout(() => process.exit(), 5000).unref();
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => shutdown(sig));
// A throw that no route caught leaves the process in an unknown state: log it, flush, exit non-zero.
for (const ev of ['uncaughtException', 'unhandledRejection']) {
  process.on(ev, (err) => {
    logger.error('Fatal: ' + ev, { error: err && err.message, stack: err && err.stack });
    process.exitCode = 1;
    shutdown(ev);
  });
}

// When the desktop app embeds this server it passes its own pid. If that process goes
// away — including a crash, which sends no signal — the server and its shells go too.
if (process.env.SWARM_PARENT_PID) {
  const parent = Number(process.env.SWARM_PARENT_PID);
  setInterval(() => {
    // EPERM means the pid exists (just not ours to signal) — only ESRCH means it is gone.
    try { process.kill(parent, 0); } catch (e) { if (e.code !== 'EPERM') shutdown('parent-exited'); }
  }, 2000).unref();
}

module.exports = { app, server };

#!/usr/bin/env node
'use strict';

// ─── Workbench tests ─────────────────────────────────────────────────────────
// Keys, routing scopes, streaming, usage ledger, accounts and vaults, the request guard,
// and Claude Code event parsing and account switching. Everything runs against a
// throwaway data directory and a fake HOME — no network, no real keys, no real Claude
// login. Run with `npm run workbench:check`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-wb-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
process.env.SWARM_DATA_DIR = path.join(TMP, 'data');
process.env.HOME = HOME;
fs.mkdirSync(process.env.SWARM_DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.SWARM_DATA_DIR, '.env'), 'NIM_KEY_1=nvapi-test-0000000001\nHF_TOKEN=hf_test_00000000001\n');
// Variables that must NOT become providers, and two that must.
for (const k of Object.keys(process.env)) if (/_(API_KEY|TOKEN|KEY)(_\d+)?$/.test(k) || k.startsWith('NIM_KEY')) delete process.env[k];
process.env.GH_TOKEN = 'ghp_should_never_be_a_provider_123';
process.env.NPM_TOKEN = 'npm_should_never_be_a_provider_1234';
process.env.GROQ_API_KEY_1 = 'gsk_test_groq_key_000001';
process.env.OPENAI_API_KEY = 'sk-test-openai-key-000001';

let passed = 0; let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (t) => console.log(`\n${t}\n${'─'.repeat(70)}`);

async function main() {
  const context = require('../server/context');
  const registry = require('../server/providers/provider-registry');
  const { validKey } = registry;

  section('Key registry');
  registry.load(); registry.load();
  const nvidia = registry.accounts.nvidia || [];
  check('loading twice registers each key once', nvidia.length === 1 && (registry.accounts.groq || []).length === 1, `nvidia(${nvidia.length}) groq(${(registry.accounts.groq || []).length})`);
  check('unrelated *_TOKEN variables are never providers', !registry.accounts.gh && !registry.accounts.npm,
    Object.keys(registry.accounts).join(', '));
  check('known OpenAI-compatible providers are picked up', !!registry.accounts.openai && !!registry.accounts.hf);
  check('key validation rejects .env injection', !validKey('groq', 'abc123456\nNIM_KEY_9=evil') && !validKey('groq', 'short') && validKey('groq', 'gsk_abcdefghijkl'));
  const added = registry.addKey('hf', 'hf_second_key_000000002');
  const envText = fs.readFileSync(path.join(process.env.SWARM_DATA_DIR, '.env'), 'utf8');
  check('a machine key is written under the name detection reads back', /^HF_TOKEN_2=hf_second_key_000000002$/m.test(envText), added.account && added.account.envVar);
  registry.load();
  check('…and is found again after a reload', (registry.accounts.hf || []).length === 2);

  registry.attachOwnerKeys('user-a', [{ id: 'k1', provider: 'groq', key: 'gsk_owner_a_key_000001' }]);
  const asB = context.run({ owner: 'user-b' }, () => registry.describe());
  const asA = context.run({ owner: 'user-a' }, () => registry.describe());
  const anon = context.run({ owner: null }, () => registry.describe());
  check('account keys are visible to their owner only', asA.groq.length === 2 && asB.groq.length === 1 && anon.groq.length === 1,
    `owner ${asA.groq.length}, other user ${asB.groq.length}, anonymous ${anon.groq.length}`);
  registry.attachOwnerKeys('user-a', [{ id: 'k2', provider: 'groq', key: 'gsk_test_groq_key_000001' }]);
  const dupView = context.run({ owner: 'user-a' }, () => registry.describe());
  const anonView = context.run({ owner: null }, () => registry.describe());
  check('a key saved to the account hides its machine twin for that user', dupView.groq.length === 1 && dupView.groq[0].mine && anonView.groq.length === 1 && !anonView.groq[0].mine);
  registry.detachOwner('user-a');
  check('signing out removes the account keys', registry.accounts.groq.length === 1);

  const nimKey = registry.accounts.nvidia[0];
  registry.report('nvidia', nimKey.id, false, 404);
  check('a 404 (model problem) does not cool the key down', nimKey.cooldownUntil === 0);
  registry.report('nvidia', nimKey.id, false, 429);
  check('a 429 cools that key down', nimKey.cooldownUntil > Date.now());
  check('peekKey has no side effects on cooled pools', registry.peekKey('nvidia') === null && nimKey.cooldownUntil > Date.now());
  registry.report('nvidia', nimKey.id, true, 200);

  section('Model catalog');
  const catalog = require('../server/providers/model-catalog');
  check('explicit provider::model resolves exactly', JSON.stringify(catalog.resolve('groq::openai/gpt-oss-120b')) === JSON.stringify({ provider: 'groq', model: 'openai/gpt-oss-120b' }));
  check('legacy prefix forms resolve', catalog.resolve('ollama/qwen2.5-coder').provider === 'ollama');
  catalog._live.set('nvidia', { ids: new Set(['nvidia/nemotron-3-ultra-550b-a55b', 'whisper-large-v3']), at: Date.now() });
  check('curated ∩ live drops models the provider no longer lists', JSON.stringify(catalog.ids('nvidia')) === JSON.stringify(['nvidia/nemotron-3-ultra-550b-a55b']), catalog.ids('nvidia').join(','));
  catalog._live.set('together', { ids: new Set(['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'BAAI/bge-large-en-embed', 'openai/whisper-large-v3']), at: Date.now() });
  check('discovery keeps chat models and drops embeddings/audio', JSON.stringify(catalog.ids('together')) === JSON.stringify(['meta-llama/Llama-3.3-70B-Instruct-Turbo']), catalog.ids('together').join(','));

  section('Failure scopes');
  const { ModelLockout } = require('../server/routing/model-lockout');
  const lk = new ModelLockout();
  lk.lock('nvidia', 'dead-model', { statusCode: 410 });
  check('410 Gone retires a model for weeks', lk.remainingMs('nvidia', 'dead-model') > 29 * 24 * 3600e3);
  check('a 400 about the request is not blamed on the model', ModelLockout.classify(400, 'context length exceeded') === 'transient');
  check('a 400 naming the model is', ModelLockout.classify(400, 'The model foo does not exist') === 'rejected');
  const engine = require('../server/routing/engine');
  const breaker = require('../server/routing/circuit-breaker');
  for (let i = 0; i < 5; i++) engine.recordResult('groq', `m${i}`, { ok: false, statusCode: 404, error: 'model not found' });
  check('five dead models do not open the provider circuit', breaker.state('groq') === 'closed');
  for (let i = 0; i < 5; i++) engine.recordResult('cohere', 'x', { ok: false, statusCode: 429, scope: 'account' });
  check('rate limits on one key (with siblings left) do not open it either', breaker.state('cohere') === 'closed' && !require('../server/routing/model-lockout').isLocked('cohere', 'x'));
  for (let i = 0; i < 5; i++) engine.recordResult('hf', 'y', { ok: false, statusCode: 503 });
  check('real provider failures still do', breaker.state('hf') === 'open');

  section('Streaming transport (mock provider)');
  const endpoints = require('../server/providers/endpoints');
  const { streamChat, ThinkSplitter } = require('../server/llm/stream');
  let mode = 'ok';
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const j = JSON.parse(body);
      if (mode === 'reject-usage' && j.stream_options) { res.writeHead(400); return res.end('{"error":"unknown field stream_options"}'); }
      if (mode === 'stall') return;   // never answers
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ choices: [{ delta: { content: 'Hel' } }] });
      send({ choices: [{ delta: { content: 'lo <thi' } }] });
      send({ choices: [{ delta: { content: 'nk>pondering</think> world' } }] });
      if (j.stream_options) send({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 2 } } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  endpoints.ENDPOINTS.mock = { name: 'Mock', host: '127.0.0.1', port: srv.address().port, protocol: 'http', path: '/v1/chat/completions', auth: 'none', usage: true, models: [] };
  const acct = { id: 'MOCK_1', key: 'x' };
  let tokens = ''; let thought = '';
  const out = await streamChat({ provider: 'mock', account: acct, model: 'm', messages: [{ role: 'user', content: 'hi' }], onToken: (t) => { tokens += t; }, onReasoning: (t) => { thought += t; } });
  check('streams tokens and splits inline <think> across chunk boundaries', tokens === 'Hello  world' && thought === 'pondering', JSON.stringify({ tokens, thought }));
  check('exact usage comes from the stream when the provider sends it', out.usage.exact && out.usage.promptTokens === 11 && out.usage.completionTokens === 7 && out.usage.reasoningTokens === 2);
  mode = 'reject-usage';
  const out2 = await streamChat({ provider: 'mock', account: acct, model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  check('a provider that rejects stream_options is retried without it', out2.text.includes('world') && out2.usage.exact === false);
  mode = 'stall';
  const t0 = Date.now();
  const stalled = await streamChat({ provider: 'mock', account: acct, model: 'm', messages: [{ role: 'user', content: 'hi' }], ttftBudgetMs: 300 }).catch((e) => e);
  check('no first token within budget → 408 for failover', stalled.statusCode === 408 && Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const aborted = await streamChat({ provider: 'mock', account: acct, model: 'm', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal, ttftBudgetMs: 5000 }).catch((e) => e);
  check('a client disconnect aborts the upstream request', aborted.name === 'AbortError');
  srv.close();
  delete endpoints.ENDPOINTS.mock;
  const split = []; const ts = new ThinkSplitter((t) => split.push(['t', t]), (t) => split.push(['r', t]));
  ts.push('<thi'); ts.push('nk>a</th'); ts.push('ink>b'); ts.flush();
  check('think-tag splitter survives tags cut in half', JSON.stringify(split) === JSON.stringify([['r', 'a'], ['t', 'b']]), JSON.stringify(split));

  section('Usage ledger');
  const { UsageLedger } = require('../server/usage/ledger');
  const ledgerFile = path.join(TMP, 'ledger.jsonl');
  const L = new UsageLedger({ file: ledgerFile });
  L.load();
  L.record({ provider: 'groq', model: 'a', ok: true, exact: true, promptTokens: 100, completionTokens: 50, ttftMs: 400, tps: 300 });
  L.record({ provider: 'groq', model: 'a', ok: true, exact: true, promptTokens: 300, completionTokens: 150, ttftMs: 600, tps: 500 });
  L.record({ provider: 'nvidia', model: 'b', ok: false, status: 410, error: 'gone' });
  L.record({ provider: 'cache', model: 'a', ok: true, cached: true });
  const sum = L.summary({ range: '24h' });
  check('totals count only completed calls', sum.totals.totalTokens === 600 && sum.totals.completed === 3 && sum.totals.failed === 1);
  check('exact share and cache hit rate', Math.abs(sum.totals.exactShare - 2 / 3) < 1e-9 && Math.abs(sum.totals.cacheHitRate - 1 / 3) < 1e-9);
  check('latency percentiles ignore cached responses', sum.latency.ttftP50 === 400 && sum.latency.ttftP95 === 600, JSON.stringify(sum.latency));
  check('per-provider and per-model breakdowns', sum.byProvider[0].provider === 'groq' && sum.byProvider[0].totalTokens === 600 && sum.byModel.length >= 2);
  check('time series covers the range', sum.series.length === 24 && sum.series.reduce((s, b) => s + b.requests, 0) === 4);
  L.flush();
  const L2 = new UsageLedger({ file: ledgerFile }).load();
  check('records survive a restart', L2.records.length === 4);
  check('legacy /api/tokens/stats shape still works', L2.legacyStats().totalTokens === 600 && L2.legacyStats().providerBreakdown.groq.requests === 2);

  section('Accounts and key vault');
  const { Accounts } = require('../server/auth/accounts');
  const acctDir = path.join(TMP, 'accounts');
  const A = new Accounts({ dir: acctDir });
  await A.register({ username: 'raul', password: 'correct horse battery' });
  const lg = await A.login({ username: 'raul', password: 'correct horse battery', remember: true });
  const s1 = A.resolve(lg.token);
  check('register + login returns a working session', !!s1 && s1.username === 'raul');
  A.addKey(s1, { provider: 'gemini', key: 'AIzaTestKeyForVault0001' });
  const raw = fs.readFileSync(path.join(acctDir, `vault-${s1.userId}.json`), 'utf8');
  check('the vault on disk is ciphertext', !raw.includes('AIzaTestKeyForVault0001') && A.keys(s1)[0].key === 'AIzaTestKeyForVault0001');
  const wrong = await A.login({ username: 'raul', password: 'nope-nope-nope', ip: 'x' }).catch((e) => e);
  check('a wrong password is refused', wrong.status === 401);
  for (let i = 0; i < 5; i++) await A.login({ username: 'raul', password: 'nope-nope-nope', ip: 'y' }).catch(() => {});
  const throttled = await A.login({ username: 'raul', password: 'correct horse battery', ip: 'y' }).catch((e) => e);
  check('repeated failures are throttled', throttled.status === 429);
  const A2 = new Accounts({ dir: acctDir });   // a server restart
  const restored = A2.resolve(lg.token);
  check('"keep me signed in" survives a restart and unlocks the vault', !!restored && A2.keys(restored)[0].key === 'AIzaTestKeyForVault0001');
  const parts = lg.token.split('.');
  const forged = `${parts[0]}.${parts[1]}.${Buffer.alloc(32, 7).toString('base64url')}`;
  check('a forged device secret is rejected', new Accounts({ dir: acctDir }).resolve(forged) === null);
  await A2.changePassword(restored, { current: 'correct horse battery', next: 'new horse battery 2' });
  check('changing the password keeps the keys', A2.keys(restored)[0].key === 'AIzaTestKeyForVault0001');
  check('…and retires remembered devices', new Accounts({ dir: acctDir }).resolve(lg.token) === null);
  const after = await new Accounts({ dir: acctDir }).login({ username: 'raul', password: 'new horse battery 2' });
  check('the new password works', !!after.token);

  section('Request guard');
  const guard = require('../server/auth/guard');
  check('loopback hosts are allowed', guard.hostOk('localhost:3000') && guard.hostOk('127.0.0.1:3000') && guard.hostOk('[::1]:3000'));
  check('a rebinding hostname is not', !guard.hostOk('evil.example:3000'));
  check('same-origin passes the origin check', guard.originOk({ headers: { origin: 'http://localhost:3000', host: 'localhost:3000' } }));
  check('cross-site and opaque origins do not', !guard.originOk({ headers: { origin: 'https://evil.example', host: 'localhost:3000' } }) && !guard.originOk({ headers: { origin: 'null', host: 'localhost:3000' } }));

  section('Claude Code events and accounts');
  const cli = require('../server/claude/cli');
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'aaaaaaaa-0000-0000-0000-000000000001', model: 'claude-haiku-4-5', cwd: '/p', tools: ['Read', 'Write'], permissionMode: 'acceptEdits' },
    { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-haiku-4-5', usage: {} } }, ttft_ms: 820, parent_tool_use_id: null },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/p/a.txt' } }] }, parent_tool_use_id: null },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] }] }, parent_tool_use_id: null },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.1 } } } },
    { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'aaaaaaaa-0000-0000-0000-000000000001', total_cost_usd: 0.0123, num_turns: 2,
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens_details: { thinking_tokens: 5 } }, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }] },
  ];
  const evs = lines.flatMap((l) => cli.normalize(l));
  const types = evs.map((e) => e.type);
  check('stream-json normalises to UI events', JSON.stringify(types) === JSON.stringify(['init', 'message_start', 'text', 'tool_use', 'tool_result', 'rate_limit', 'result']), types.join(','));
  const res = evs.find((e) => e.type === 'result');
  check('result carries exact cost, usage and denials', res.costUsd === 0.0123 && res.permissionDenials[0].tool === 'Bash');
  const lu = cli.ledgerUsage(res);
  check('cache reads and writes count as processed input', lu.promptTokens === 350 && lu.cachedTokens === 300 && lu.cacheWriteTokens === 40 && lu.reasoningTokens === 5);
  process.env.CLAUDECODE = '1'; process.env.CLAUDE_CODE_SESSION_ID = 'x'; process.env.CLAUDE_CONFIG_DIR = '/somewhere';
  const envDefault = cli.cleanEnv(path.join(HOME, '.claude'));
  const envOther = cli.cleanEnv(path.join(HOME, '.claude-work'));
  check('child env drops parent-session linkage', !envDefault.CLAUDECODE && !envDefault.CLAUDE_CODE_SESSION_ID);
  check('default account unsets CLAUDE_CONFIG_DIR, others set it', envDefault.CLAUDE_CONFIG_DIR === undefined && envOther.CLAUDE_CONFIG_DIR === path.join(HOME, '.claude-work'));
  delete process.env.CLAUDECODE; delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.CLAUDE_CONFIG_DIR;

  const claudeAccounts = require('../server/claude/accounts');
  const work = claudeAccounts.add({ label: 'Work' });
  check('adding a Claude account creates its own config dir', fs.existsSync(work.dir) && work.dir === path.join(HOME, '.claude-work'));
  check('…which the registry picks up', (registry.accounts.claude || []).some((a) => a.key === work.dir));
  const sid = 'bbbbbbbb-1111-2222-3333-444444444444';
  const slug = '-repo-app';
  const srcProj = path.join(HOME, '.claude', 'projects', slug);
  fs.mkdirSync(path.join(srcProj, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(srcProj, `${sid}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Refactor the auth module' }, cwd: '/repo/app' })}\n`);
  fs.writeFileSync(path.join(srcProj, 'memory', 'MEMORY.md'), 'auth lives in server/auth');
  const moved = claudeAccounts.migrate(sid, path.join(HOME, '.claude'), work.dir);
  check('switching accounts carries the transcript to the same project path', moved.copied && fs.existsSync(path.join(work.dir, 'projects', slug, `${sid}.jsonl`)));
  check('…and the project memory with it', fs.readFileSync(path.join(work.dir, 'projects', slug, 'memory', 'MEMORY.md'), 'utf8') === 'auth lives in server/auth');
  const hist = claudeAccounts.history({ cwd: '/repo/app' });
  check('history lists sessions once across accounts, titled by the first request', hist.length === 1 && hist[0].title === 'Refactor the auth module', JSON.stringify(hist.map((h) => [h.sessionId.slice(0, 8), h.title])));

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n  ${passed}/${passed + failed} checks passed\n`);
  return failed === 0 ? 0 : 1;
}

main().then((c) => process.exit(c)).catch((e) => { console.error('test crashed:', e); process.exit(1); });

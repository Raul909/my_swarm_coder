// ═══ Swarm IDE Mobile Dispatch ═══
// From another device every API call must be signed in. Any 401 AUTH_REQUIRED shows a
// sign-in sheet; the session cookie it sets covers every later request.
const _fetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const res = await _fetch(...args);
  if (res.status === 401) {
    res.clone().json().then((j) => { if (j && j.code === 'AUTH_REQUIRED') showSignIn(j.error); }).catch(() => {});
  }
  return res;
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let signInShown = false;
function showSignIn(message) {
  if (signInShown) return;
  signInShown = true;
  const sheet = document.createElement('div');
  sheet.style.cssText = 'position:fixed;inset:0;z-index:1000;display:grid;place-items:center;padding:20px;background:#111110;color:#f3f2ee;font-family:-apple-system,system-ui,sans-serif';
  sheet.innerHTML = `<form style="width:100%;max-width:340px">
    <h2 style="margin:0 0 6px;font-size:20px">Sign in to Swarm</h2>
    <p style="margin:0 0 18px;color:#c3c2b7;font-size:14px">${esc(message || 'Sign in with the account you created on your computer.')}</p>
    <input name="u" autocomplete="username" autocapitalize="off" placeholder="Username" style="width:100%;height:44px;margin-bottom:10px;padding:0 12px;border-radius:10px;border:1px solid #444;background:#1a1a19;color:inherit;font-size:16px">
    <input name="p" type="password" autocomplete="current-password" placeholder="Password" style="width:100%;height:44px;margin-bottom:12px;padding:0 12px;border-radius:10px;border:1px solid #444;background:#1a1a19;color:inherit;font-size:16px">
    <p data-err style="color:#e05252;font-size:14px;min-height:18px;margin:0 0 8px"></p>
    <button style="width:100%;height:46px;border:0;border-radius:10px;background:#8ccf2e;color:#0b0d06;font-weight:600;font-size:16px">Sign in</button>
  </form>`;
  document.body.append(sheet);
  sheet.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const r = await _fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: f.u.value.trim(), password: f.p.value, remember: true }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.success) location.reload();
    else sheet.querySelector('[data-err]').textContent = j.error || 'Sign-in failed';
  });
}

document.addEventListener('DOMContentLoaded', () => {
  // Register Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/mobile/sw.js').catch(() => {});
  }

  // Markdown setup
  if (typeof marked !== 'undefined' && marked.setOptions) {
    marked.setOptions({
      highlight: (code, lang) => {
        if (lang && hljs.getLanguage(lang)) try { return hljs.highlight(code, { language: lang }).value; } catch (e) {}
        try { return hljs.highlightAuto(code).value; } catch (e) {}
        return code;
      },
      breaks: true,
    });
  }

  // Model output is untrusted: sanitise before it touches innerHTML.
  function md(text) {
    if (!text) return '';
    let html = '';
    try { if (typeof marked !== 'undefined') html = marked.parse(text); } catch (e) {}
    if (!html) return esc(text).replace(/\n/g, '<br>');
    return window.DOMPurify ? DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input'], FORBID_ATTR: ['style'] }) : esc(text);
  }

  // DOM
  const $ = (id) => document.getElementById(id);
  const messages = $('m-messages');
  const input = $('m-input');
  const sendBtn = $('m-send');
  const modelSelect = $('m-model');
  const connDot = $('conn-dot');
  const connLabel = $('conn-label');
  const tasksPanel = $('m-tasks-panel');
  const settingsPanel = $('m-settings-panel');

  // State
  let mode = 'simple';
  let generating = false;
  // A damaged value in localStorage must not stop the page from starting.
  let dispatched = [];
  try {
    const saved = JSON.parse(localStorage.getItem('swarm_dispatched') || '[]');
    if (Array.isArray(saved)) dispatched = saved.filter((t) => t && typeof t === 'object');
  } catch (e) { /* start with an empty list */ }

  // ═══ Navigation ═══
  const navBtns = document.querySelectorAll('.m-nav-btn');
  navBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      navBtns.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      messages.style.display = tab === 'chat' ? 'flex' : 'none';
      $('m-input-bar')?.style && ($('m-input-bar').style.display = tab === 'chat' ? 'block' : 'none');
      tasksPanel.classList.toggle('visible', tab === 'tasks');
      settingsPanel.classList.toggle('visible', tab === 'settings');
      if (tab === 'tasks') renderTasks();
      if (tab === 'settings') loadSettings();
    });
  });

  // ═══ Mode Toggle ═══
  document.querySelectorAll('.m-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.m-mode-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      mode = btn.dataset.mode;
    });
  });

  // ═══ Connection Check ═══
  let serverOk = false;
  async function checkConnection() {
    try {
      const res = await fetch('/api/tokens/stats', { signal: AbortSignal.timeout(5000) });
      if (res.status === 401) { serverOk = false; connDot.className = 'm-conn-dot fail'; connLabel.textContent = 'Sign in required'; return; }
      const data = await res.json();
      serverOk = !!data.success;
      connDot.className = `m-conn-dot ${serverOk ? 'ok' : 'fail'}`;
      connLabel.textContent = serverOk ? 'Connected' : 'Server error';
    } catch (e) {
      serverOk = false;
      connDot.className = 'm-conn-dot fail';
      connLabel.textContent = 'Offline';
    }
  }
  checkConnection();
  setInterval(checkConnection, 15000);

  // ═══ Model List (dynamic, mirrors desktop's /api/providers-driven picker) ═══
  async function loadModels() {
    try {
      // Real model ids per provider (provider::model). The old list offered provider
      // names as if they were models, which every provider rejected.
      const res = await fetch('/api/models');
      const data = await res.json();
      if (!data.success) return;
      const currentVal = modelSelect.value;
      let html = `<optgroup label="Auto"><option value="auto">Auto — best available</option></optgroup>`;
      for (const p of data.providers || []) {
        html += `<optgroup label="${esc(p.name)}">${p.models.map((m) => `<option value="${esc(m.value)}"${m.locked ? ' disabled' : ''}>${esc(m.id)}</option>`).join('')}</optgroup>`;
      }
      modelSelect.innerHTML = html;
      modelSelect.value = Array.from(modelSelect.options).some(o => o.value === currentVal) ? currentVal : 'auto';
    } catch (e) {}
  }
  loadModels();

  // ═══ Send Message ═══
  async function send() {
    const text = input.value.trim();
    if (!text || generating) return;

    generating = true;
    sendBtn.disabled = true;
    input.value = '';
    input.style.height = 'auto';

    // Remove welcome
    const welcome = messages.querySelector('.m-welcome');
    if (welcome) welcome.remove();

    // User message
    addMsg('user', text);

    // Track dispatch
    const taskId = Date.now().toString(36);
    dispatched.unshift({ id: taskId, prompt: text, status: 'running', startedAt: Date.now(), result: '' });
    localStorage.setItem('swarm_dispatched', JSON.stringify(dispatched.slice(0, 50)));

    if (mode === 'moa') {
      await streamMoA(text, taskId);
    } else {
      await streamSimple(text, taskId);
    }

    generating = false;
    sendBtn.disabled = false;
    input.focus();
  }

  // ═══ Simple Stream ═══
  async function streamSimple(message, taskId) {
    const el = addMsg('assistant', '', true);
    const body = el.querySelector('.m-msg-body');
    let metaEl = el.querySelector('.m-msg-meta');
    let fullText = '';
    let thinkingText = '';
    let thinkingEl = null;

    try {
      const res = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, mode: 'simple', model: modelSelect.value }),
      });
      if (!res.ok) throw new Error(await errorText(res));

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();

        for (const line of lines) {
          if (!line.trim().startsWith('data: ')) continue;
          try {
            const ev = JSON.parse(line.trim().substring(6));
            if (ev.type === 'meta') {
              if (metaEl) {
                metaEl.innerHTML = `<span class="m-provider-tag">${esc(ev.provider)}</span> <span>${esc(ev.model)}</span>`;
              }
            } else if (ev.type === 'reasoning_start') {
              thinkingEl = document.createElement('div');
              thinkingEl.className = 'm-thinking-block thinking-active';
              thinkingEl.innerHTML = `
                <div class="m-thinking-label"><i class="fa-solid fa-brain m-brain-icon"></i> Thinking...</div>
                <div class="m-thinking-content"></div>
              `;
              body.appendChild(thinkingEl);
            } else if (ev.type === 'reasoning_token') {
              thinkingText += ev.content;
              if (thinkingEl) {
                const tc = thinkingEl.querySelector('.m-thinking-content');
                if (tc) tc.textContent = thinkingText;
              }
            } else if (ev.type === 'reasoning_end') {
              if (thinkingEl) {
                thinkingEl.classList.remove('thinking-active');
                const label = thinkingEl.querySelector('.m-thinking-label');
                if (label) label.innerHTML = `<i class="fa-solid fa-brain"></i> Thought for ${ev.totalReasoningTokens || Math.ceil(thinkingText.length / 4)} tokens`;
                const tc = thinkingEl.querySelector('.m-thinking-content');
                if (tc && thinkingText.length > 200) {
                  tc.style.maxHeight = '60px';
                  tc.style.cursor = 'pointer';
                  tc.title = 'Click to expand';
                  tc.addEventListener('click', () => {
                    tc.style.maxHeight = tc.style.maxHeight === '60px' ? '300px' : '60px';
                  });
                }
              }
            } else if (ev.type === 'chunk') {
              fullText += ev.content;
              renderMobileContent(body, fullText, thinkingEl);
              scrollBottom();
            } else if (ev.type === 'done') {
              finishTask(taskId, fullText);
              if (metaEl && ev.stats) {
                const parts = [];
                if (ev.stats.ttftMs !== undefined) parts.push(`${ev.stats.ttftMs}ms TTFT`);
                if (ev.stats.tps) parts.push(`${ev.stats.tps} t/s`);
                if (parts.length > 0) {
                  const latSpan = document.createElement('span');
                  latSpan.className = 'm-latency-tag';
                  latSpan.innerHTML = `<i class="fa-solid fa-bolt"></i> ${parts.join(' · ')}`;
                  metaEl.appendChild(latSpan);
                }
              }
            } else if (ev.error) {
              body.innerHTML = `<span style="color:var(--red);">${esc(ev.error)}</span>`;
              finishTask(taskId, '', 'error');
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      body.innerHTML = `<span style="color:var(--red);">Error: ${esc(err.message)}</span>`;
      finishTask(taskId, '', 'error');
    }

    if (fullText) {
      renderMobileContent(body, fullText, thinkingEl);
      addCopyButtons(body);
    } else if (body.querySelector('.m-typing')) {
      body.innerHTML = '<span style="color:var(--text-3);">No answer came back.</span>';
    }
    finishTask(taskId, fullText, fullText ? 'done' : 'error');    // no-op if already settled
    scrollBottom();
  }

  function renderMobileContent(bodyEl, text, thinkingEl) {
    if (thinkingEl && thinkingEl.parentNode === bodyEl) {
      const children = Array.from(bodyEl.childNodes);
      children.forEach(c => { if (c !== thinkingEl) c.remove(); });
      const mdDiv = document.createElement('div');
      mdDiv.innerHTML = md(text);
      bodyEl.appendChild(mdDiv);
    } else {
      bodyEl.innerHTML = md(text);
    }
  }

  // ═══ MoA Stream ═══
  async function streamMoA(message, taskId) {
    let el = null, body = null, fullText = '';

    try {
      const res = await fetch('/api/moa/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, model: modelSelect.value, speed: 'quality' }),
      });
      if (!res.ok) throw new Error(await errorText(res));

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();

        for (const line of lines) {
          if (!line.trim().startsWith('data: ')) continue;
          try {
            const ev = JSON.parse(line.trim().substring(6));
            if (ev.type === 'moa_status') {
              addStatus(ev.stage, ev.message);
            } else if (ev.type === 'moa_final_chunk') {
              if (!el) {
                el = addMsg('assistant', '', true);
                body = el.querySelector('.m-msg-body');
                const meta = el.querySelector('.m-msg-meta');
                if (meta) meta.innerHTML = '<span class="m-provider-tag">MoA</span> Pipeline';
              }
              fullText += ev.content;
              body.innerHTML = md(fullText);
              scrollBottom();
            } else if (ev.type === 'moa_done') {
              if (ev.finalResult && !el) {
                el = addMsg('assistant', '', false);
                body = el.querySelector('.m-msg-body');
                fullText = ev.finalResult;
                body.innerHTML = md(fullText);
              }
              finishTask(taskId, fullText);
            } else if (ev.type === 'moa_error') {
              addStatus('error', ev.error);
              finishTask(taskId, '', 'error');
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      addStatus('error', err.message);
      finishTask(taskId, '', 'error');
    }

    if (body && fullText) addCopyButtons(body);
    finishTask(taskId, fullText, fullText ? 'done' : 'error');    // no-op if already settled
    scrollBottom();
  }

  // ═══ Helpers ═══
  // The server's own words for a failed request (401 also opens the sign-in sheet).
  async function errorText(res) {
    const j = await res.clone().json().catch(() => null);
    return (j && j.error) || `The server answered ${res.status}.`;
  }

  function addMsg(role, content, streaming = false) {
    const el = document.createElement('div');
    el.className = `m-msg ${role}`;
    if (role === 'user') {
      el.innerHTML = `<div class="m-msg-body">${esc(content)}</div>`;
    } else {
      el.innerHTML = `
        <div class="m-msg-meta"></div>
        <div class="m-msg-body">${content ? md(content) : '<div class="m-typing"><span class="m-typing-dot"></span><span class="m-typing-dot"></span><span class="m-typing-dot"></span></div>'}</div>
      `;
    }
    messages.appendChild(el);
    scrollBottom();
    return el;
  }

  function addStatus(stage, message) {
    const el = document.createElement('div');
    el.className = 'm-status-card';
    const isErr = stage === 'error';
    if (isErr) { el.style.borderColor = 'rgba(248,113,113,0.2)'; el.style.color = 'var(--red)'; }
    el.innerHTML = `<i class="fa-solid fa-${isErr ? 'circle-exclamation' : 'circle-info'}"></i> <b>${esc(stage)}</b> ${esc(message || '')}`;
    messages.appendChild(el);
    scrollBottom();
  }

  function addCopyButtons(container) {
    container.querySelectorAll('pre code').forEach(block => {
      try { hljs.highlightElement(block); } catch (e) {}
    });
  }

  // Settles a task once: the first outcome (done event, error, end of stream) wins.
  function finishTask(taskId, result, status = 'done') {
    const task = dispatched.find(t => t.id === taskId);
    if (!task || task.status !== 'running') return;
    task.status = status;
    task.result = (result || '').slice(0, 500);
    task.finishedAt = Date.now();
    localStorage.setItem('swarm_dispatched', JSON.stringify(dispatched.slice(0, 50)));
  }

  function scrollBottom() {
    requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; });
  }

  // ═══ Tasks Panel ═══
  async function renderTasks() {
    let serverTasks = [];
    try {
      const res = await fetch('/api/dispatch/history');
      const data = await res.json();
      if (data.success && Array.isArray(data.tasks)) {
        serverTasks = data.tasks;
      }
    } catch (e) {}

    // Merge server tasks and local tasks
    const map = new Map();
    dispatched.forEach(t => map.set(t.id, { ...t, source: 'client' }));
    serverTasks.forEach(st => {
      const existing = map.get(st.id);
      map.set(st.id, {
        id: st.id,
        prompt: st.prompt || existing?.prompt || 'Dispatched Task',
        status: st.status,
        startedAt: st.createdAt,
        finishedAt: st.finishedAt,
        durationMs: st.durationMs,
        ttftMs: st.ttftMs,
        tps: st.tps,
        provider: st.provider,
        model: st.model,
        hasReasoning: st.hasReasoning,
        result: existing?.result || st.result || null,
        source: 'server',
      });
    });

    const allTasks = Array.from(map.values()).sort((a, b) => b.startedAt - a.startedAt);

    if (!allTasks.length) {
      tasksPanel.innerHTML = '<div style="color:var(--text-3);text-align:center;padding:40px 0;font-size:0.85rem;">No dispatched tasks yet.</div>';
      return;
    }

    tasksPanel.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;padding:0 2px;">
        <span style="font-size:0.75rem;font-weight:600;color:var(--text-3);text-transform:uppercase;">Dispatched Queue (${allTasks.length})</span>
        <button id="m-btn-refresh-tasks" style="background:transparent;border:none;color:var(--accent);font-size:0.78rem;cursor:pointer;display:flex;align-items:center;gap:4px;">
          <i class="fa-solid fa-arrows-rotate"></i> Refresh
        </button>
      </div>
      <div class="m-tasks-list"></div>
    `;

    const listEl = tasksPanel.querySelector('.m-tasks-list');
    $('m-btn-refresh-tasks')?.addEventListener('click', () => renderTasks());

    allTasks.forEach(t => {
      const el = document.createElement('div');
      el.className = 'm-task-item';
      const dur = t.durationMs ? (t.durationMs / 1000).toFixed(1) + 's' : (t.finishedAt ? ((t.finishedAt - t.startedAt) / 1000).toFixed(1) + 's' : 'running...');
      const latBadge = t.ttftMs ? ` · ${t.ttftMs}ms` : '';
      const provBadge = t.provider ? `<span class="m-provider-tag">${esc(t.provider)}</span>` : '';

      el.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="m-task-status ${t.status}">${t.status}</span>
            ${provBadge}
          </div>
          <span style="font-size:0.72rem;color:var(--text-3);">${dur}${latBadge}</span>
        </div>
        <div style="font-size:0.82rem;color:var(--text);margin-bottom:4px;font-weight:500;">${esc(t.prompt)}</div>
        <div class="m-task-detail" id="task-detail-${t.id}" style="display:none;margin-top:8px;padding-top:8px;border-top:1px solid var(--border);font-size:0.78rem;color:var(--text-2);">
          <div class="m-task-detail-content">Loading result...</div>
        </div>
      `;

      el.addEventListener('click', async () => {
        const detailEl = el.querySelector(`#task-detail-${t.id}`);
        if (!detailEl) return;
        const isShown = detailEl.style.display !== 'none';
        detailEl.style.display = isShown ? 'none' : 'block';
        if (!isShown) {
          const contentEl = detailEl.querySelector('.m-task-detail-content');
          try {
            const res = await fetch(`/api/dispatch/${t.id}`);
            const data = await res.json();
            if (data.success && data.task) {
              const taskObj = data.task;
              let html = '';
              if (taskObj.reasoning) {
                html += `<div style="font-size:0.72rem;color:var(--blue);margin-bottom:4px;"><i class="fa-solid fa-brain"></i> <b>Reasoning:</b></div><div style="white-space:pre-wrap;background:rgba(0,0,0,0.3);padding:6px;border-radius:4px;margin-bottom:6px;max-height:120px;overflow-y:auto;">${esc(taskObj.reasoning)}</div>`;
              }
              if (taskObj.result) {
                html += `<div style="font-size:0.72rem;color:var(--emerald);margin-bottom:4px;"><i class="fa-solid fa-check"></i> <b>Result:</b></div><div style="white-space:pre-wrap;background:rgba(0,0,0,0.3);padding:6px;border-radius:4px;max-height:200px;overflow-y:auto;">${esc(taskObj.result)}</div>`;
              }
              contentEl.innerHTML = html || 'No result output available.';
            } else {
              contentEl.textContent = t.result || 'No details stored.';
            }
          } catch (e) {
            contentEl.textContent = t.result || 'Failed to load task details.';
          }
        }
      });

      listEl.appendChild(el);
    });
  }

  // ═══ Settings Panel ═══
  async function loadSettings() {
    $('m-server-url').textContent = window.location.origin;
    $('m-server-status').textContent = serverOk ? 'Connected' : 'Offline';
    $('m-server-status').style.color = serverOk ? 'var(--emerald)' : 'var(--red)';

    try {
      const [tokRes, provRes] = await Promise.all([
        fetch('/api/tokens/stats').then(r => r.json()),
        fetch('/api/providers').then(r => r.json()),
      ]);
      const s = tokRes.stats || {};
      $('m-stat-tokens').textContent = s.totalTokens || 0;
      $('m-stat-requests').textContent = s.totalRequests || 0;
      $('m-stat-saved').textContent = '$' + (s.costUsd || 0).toFixed(s.costUsd && s.costUsd < 1 ? 4 : 2);

      const provList = $('m-providers-list');
      const providers = provRes.providers?.providers || {};
      provList.innerHTML = Object.entries(providers).map(([n, p]) =>
        `<div style="display:flex;justify-content:space-between;padding:4px 0;">
          <span>${n}</span>
          <span style="color:${p.status === 'healthy' ? 'var(--emerald)' : p.status === 'degraded' ? 'var(--amber)' : 'var(--red)'};">${p.status}</span>
        </div>`
      ).join('');
    } catch (e) {}
  }

  // ═══ Quick Prompts ═══
  document.querySelectorAll('.m-chip[data-prompt]').forEach(chip => {
    chip.addEventListener('click', () => {
      input.value = chip.dataset.prompt;
      send();
    });
  });

  // ═══ Input ═══
  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 100) + 'px';
  });
});

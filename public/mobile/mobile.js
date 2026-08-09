// ═══ Swarm IDE Mobile Dispatch ═══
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

  function md(text) {
    if (!text) return '';
    try { if (typeof marked !== 'undefined') return marked.parse(text); } catch (e) {}
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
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
  let dispatched = JSON.parse(localStorage.getItem('swarm_dispatched') || '[]');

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
      const data = await res.json();
      serverOk = data.success;
      connDot.className = 'm-conn-dot ok';
      connLabel.textContent = 'Connected';
    } catch (e) {
      serverOk = false;
      connDot.className = 'm-conn-dot fail';
      connLabel.textContent = 'Offline';
    }
  }
  checkConnection();
  setInterval(checkConnection, 15000);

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
    let fullText = '';

    try {
      const res = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, mode: 'simple', model: modelSelect.value }),
      });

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
              const meta = el.querySelector('.m-msg-meta');
              if (meta) meta.innerHTML = `<span class="m-provider-tag">${ev.provider || ''}</span> ${ev.model || ''}`;
            } else if (ev.type === 'chunk') {
              fullText += ev.content;
              body.innerHTML = md(fullText);
              scrollBottom();
            } else if (ev.type === 'done') {
              finishTask(taskId, fullText);
            } else if (ev.error) {
              body.innerHTML = `<span style="color:var(--red);">${ev.error}</span>`;
              finishTask(taskId, '', 'error');
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      body.innerHTML = `<span style="color:var(--red);">Error: ${err.message}</span>`;
      finishTask(taskId, '', 'error');
    }

    if (fullText) {
      body.innerHTML = md(fullText);
      addCopyButtons(body);
    }
    scrollBottom();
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
                if (meta) meta.innerHTML = '<span class="m-provider-tag">MOA</span> Pipeline';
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
    scrollBottom();
  }

  // ═══ Helpers ═══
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
    el.innerHTML = `<i class="fa-solid fa-${isErr ? 'circle-exclamation' : 'circle-info'}"></i> <b>${stage}</b> ${message || ''}`;
    messages.appendChild(el);
    scrollBottom();
  }

  function addCopyButtons(container) {
    container.querySelectorAll('pre code').forEach(block => {
      try { hljs.highlightElement(block); } catch (e) {}
    });
  }

  function finishTask(taskId, result, status = 'done') {
    const task = dispatched.find(t => t.id === taskId);
    if (task) {
      task.status = status;
      task.result = (result || '').slice(0, 500);
      task.finishedAt = Date.now();
      localStorage.setItem('swarm_dispatched', JSON.stringify(dispatched.slice(0, 50)));
    }
  }

  function scrollBottom() {
    requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; });
  }

  function esc(text) {
    const d = document.createElement('div');
    d.textContent = text;
    return d.innerHTML;
  }

  // ═══ Tasks Panel ═══
  function renderTasks() {
    if (!dispatched.length) {
      tasksPanel.innerHTML = '<div style="color:var(--text-3);text-align:center;padding:40px 0;font-size:0.85rem;">No dispatched tasks yet.</div>';
      return;
    }
    tasksPanel.innerHTML = '';
    dispatched.forEach(t => {
      const el = document.createElement('div');
      el.className = 'm-task-item';
      const elapsed = t.finishedAt ? ((t.finishedAt - t.startedAt) / 1000).toFixed(1) + 's' : 'running...';
      el.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
          <span class="m-task-status ${t.status}">${t.status}</span>
          <span style="font-size:0.7rem;color:var(--text-3);">${elapsed}</span>
        </div>
        <div style="font-size:0.8rem;color:var(--text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.prompt)}</div>
      `;
      tasksPanel.appendChild(el);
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
      $('m-stat-saved').textContent = '$' + (s.estimatedSavingsUsd || 0).toFixed(2);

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

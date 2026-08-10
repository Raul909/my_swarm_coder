document.addEventListener('DOMContentLoaded', () => {
  // ═══ DOM Elements ═══
  const $ = (id) => document.getElementById(id);
  const userInput = $('user-input');
  const sendBtn = $('send-btn');
  const messagesContainer = $('messages-container');
  const modelSelect = $('model-select');
  const activeAgentLabel = $('active-agent-label');
  const activeProvider = $('active-provider');
  const statusIndicator = $('status-indicator');

  // HUD
  const hudTps = $('hud-tps');
  const hudTtft = $('hud-ttft');
  const hudTotalTokens = $('hud-total-tokens');
  const hudSavings = $('hud-savings');

  // Sidebar
  const sidebar = $('sidebar');
  const sidebarOverlay = $('sidebar-overlay');
  const btnSidebar = $('btn-sidebar');
  const keyPoolList = $('key-pool-list');
  const keyCountBadge = $('key-count-badge');
  const projectSelect = $('project-select');

  // Modals
  const keyModal = $('key-modal');
  const closeModal = $('close-modal');
  const statsModal = $('stats-modal');
  const closeStatsModal = $('close-stats-modal');

  // ═══ State ═══
  let activeMode = 'simple';
  let isGenerating = false;
  let sessionId = localStorage.getItem('swarm_session_id');
  let activeProjectId = null;
  let activeChatId = null;

  // ═══ Markdown Renderer ═══
  if (typeof marked !== 'undefined' && marked.setOptions) {
    marked.setOptions({
      highlight: (code, lang) => {
        if (lang && hljs.getLanguage(lang)) {
          try { return hljs.highlight(code, { language: lang }).value; } catch (e) {}
        }
        try { return hljs.highlightAuto(code).value; } catch (e) {}
        return code;
      },
      breaks: true,
    });
  }

  function renderMarkdown(text) {
    if (!text) return '';
    try {
      if (typeof marked !== 'undefined' && typeof marked.parse === 'function') {
        return marked.parse(text);
      }
    } catch (e) {}
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  }

  // ═══ Sidebar Toggle ═══
  const isMobile = () => window.innerWidth <= 768;

  function toggleSidebar() {
    if (isMobile()) {
      sidebar.classList.toggle('open');
      sidebarOverlay.classList.toggle('open');
    } else {
      sidebar.classList.toggle('hidden');
    }
  }

  btnSidebar.addEventListener('click', toggleSidebar);
  sidebarOverlay.addEventListener('click', () => {
    sidebar.classList.remove('open');
    sidebarOverlay.classList.remove('open');
  });

  // Touch: swipe right from left edge to open sidebar
  let touchStartX = 0;
  document.addEventListener('touchstart', (e) => {
    touchStartX = e.touches[0].clientX;
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    const dx = e.changedTouches[0].clientX - touchStartX;
    if (touchStartX < 30 && dx > 60 && isMobile()) {
      sidebar.classList.add('open');
      sidebarOverlay.classList.add('open');
    }
  }, { passive: true });

  // Keyboard: Cmd+B toggle sidebar
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'b') { e.preventDefault(); toggleSidebar(); }
    // Escape closes whatever overlay is open. Every modal could already be dismissed by
    // clicking the backdrop or the X, but not by the key people actually reach for.
    if (e.key === 'Escape') {
      const open = [...document.querySelectorAll('.modal-overlay')]
        .filter(m => m.style.display && m.style.display !== 'none');
      if (open.length) { e.preventDefault(); open[open.length - 1].style.display = 'none'; return; }
      if (isMobile() && sidebar.classList.contains('open')) sidebar.classList.remove('open');
    }
  });

  // ═══ Mode Selector ═══
  const modeBtns = document.querySelectorAll('.mode-btn[data-mode]');
  const fastToggle = $('fast-toggle');

  modeBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      modeBtns.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeMode = btn.dataset.mode;
      fastToggle.style.display = activeMode === 'moa' ? 'flex' : 'none';
      updateAgentLabel();
      // Close sidebar on mobile after selecting
      if (isMobile()) {
        sidebar.classList.remove('open');
        sidebarOverlay.classList.remove('open');
      }
    });
  });

  function updateAgentLabel() {
    const modelName = modelSelect.options[modelSelect.selectedIndex]?.text || 'Auto';
    if (activeMode === 'moa') {
      activeAgentLabel.textContent = `MoA Pipeline — ${modelName}`;
    } else {
      activeAgentLabel.textContent = `Simple Mode — ${modelName}`;
    }
  }

  modelSelect.addEventListener('change', updateAgentLabel);
  updateAgentLabel();

  // ═══ Session Init ═══
  async function initSession() {
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: activeMode, model: modelSelect.value }),
      });
      const data = await res.json();
      if (data.success && data.session) {
        sessionId = data.session.id;
        localStorage.setItem('swarm_session_id', sessionId);
      }
    } catch (e) {
      console.warn('Session init failed:', e);
    }
  }

  if (!sessionId) initSession();

  // ═══ Send Message ═══
  function getHeaders() {
    const h = { 'Content-Type': 'application/json' };
    if (activeProjectId && activeChatId) {
      h['x-project-id'] = activeProjectId;
      h['x-chat-id'] = activeChatId;
    } else if (sessionId) {
      h['x-session-id'] = sessionId;
    }
    return h;
  }

  async function sendMessage() {
    const message = userInput.value.trim();
    if (!message || isGenerating) return;

    isGenerating = true;
    sendBtn.disabled = true;
    userInput.value = '';
    userInput.style.height = 'auto';

    // Remove welcome
    const welcome = messagesContainer.querySelector('.welcome');
    if (welcome) welcome.remove();

    // Add user message
    addMessage('user', message);

    // Status
    setStatus('streaming', 'Generating...');

    if (activeMode === 'moa') {
      await streamMoA(message);
    } else {
      await streamSimple(message);
    }

    isGenerating = false;
    sendBtn.disabled = false;
    setStatus('ready', 'Ready');
    userInput.focus();
  }

  // ═══ Simple Chat Stream ═══
  async function streamSimple(message) {
    const assistantEl = addMessage('assistant', '', { streaming: true });
    const bodyEl = assistantEl.querySelector('.msg-body');
    const metaEl = assistantEl.querySelector('.msg-meta');
    let fullText = '';
    let thinkingText = '';
    let thinkingEl = null;

    try {
      const res = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          message,
          mode: activeMode === 'moa' ? 'simple' : activeMode,
          model: modelSelect.value,
        }),
      });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const dataStr = trimmed.substring(6);
          if (dataStr === '[DONE]') continue;

          try {
            const event = JSON.parse(dataStr);

            if (event.type === 'meta') {
              if (metaEl) {
                metaEl.innerHTML = `
                  <span class="provider-tag">${event.provider || ''}</span>
                  <span>${event.model || ''}</span>
                `;
              }
              if (activeProvider) activeProvider.textContent = event.provider || '';
            } else if (event.type === 'reasoning_start') {
              thinkingEl = document.createElement('div');
              thinkingEl.className = 'thinking-block thinking-active';
              thinkingEl.innerHTML = `
                <div class="thinking-label"><i class="fa-solid fa-brain"></i> Thinking...</div>
                <div class="thinking-content"></div>
              `;
              bodyEl.appendChild(thinkingEl);
            } else if (event.type === 'reasoning_token') {
              thinkingText += event.content;
              if (thinkingEl) {
                thinkingEl.querySelector('.thinking-content').textContent = thinkingText;
              }
            } else if (event.type === 'reasoning_end') {
              // Collapse thinking & update label
              if (thinkingEl) {
                thinkingEl.classList.remove('thinking-active');
                const label = thinkingEl.querySelector('.thinking-label');
                if (label) label.innerHTML = `<i class="fa-solid fa-brain"></i> Thought for ${event.totalReasoningTokens || Math.ceil(thinkingText.length / 4)} tokens`;
                const tc = thinkingEl.querySelector('.thinking-content');
                if (tc && thinkingText.length > 300) {
                  tc.style.maxHeight = '80px';
                  tc.style.cursor = 'pointer';
                  tc.title = 'Click to expand';
                  tc.addEventListener('click', () => {
                    tc.style.maxHeight = tc.style.maxHeight === '80px' ? '400px' : '80px';
                  });
                }
              }
            } else if (event.type === 'chunk') {
              fullText += event.content;
              renderStreamingContent(bodyEl, fullText, thinkingEl);
              scrollToBottom();
            } else if (event.type === 'done') {
              updateHUD(event.stats);
              if (metaEl && event.stats) {
                const parts = [];
                if (event.stats.ttftMs !== undefined) parts.push(`${event.stats.ttftMs}ms TTFT`);
                if (event.stats.tps) parts.push(`${event.stats.tps} t/s`);
                if (parts.length > 0) {
                  const latSpan = document.createElement('span');
                  latSpan.className = 'msg-latency-tag';
                  latSpan.innerHTML = `<i class="fa-solid fa-bolt"></i> ${parts.join(' · ')}`;
                  metaEl.appendChild(latSpan);
                }
              }
            } else if (event.type === 'info') {
              // Failover info — show inline
              addInlineStatus(event.message, 'info');
            } else if (event.error) {
              bodyEl.innerHTML = `<span style="color:var(--red);">${event.error}</span>`;
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      bodyEl.innerHTML = `<span style="color:var(--red);">Connection error: ${err.message}</span>`;
    }

    // Final render
    if (fullText) {
      renderFinalContent(bodyEl, fullText, thinkingEl);
    }
    assistantEl.classList.remove('streaming');
    scrollToBottom();
  }

  // ═══ MoA Pipeline Stream ═══
  async function streamMoA(message) {
    const speed = $('fast-mode-toggle')?.checked ? 'fast' : 'quality';
    let finalText = '';
    let assistantEl = null;
    let bodyEl = null;

    try {
      const res = await fetch('/api/moa/stream', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          message,
          model: modelSelect.value,
          speed,
        }),
      });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;

          try {
            const event = JSON.parse(trimmed.substring(6));

            if (event.type === 'moa_status') {
              addMoAStatus(event.stage, event.message, event.model);
            } else if (event.type === 'moa_plan') {
              const taskCount = (event.tasks || []).length;
              addMoAStatus('planning', `Planned ${taskCount} task${taskCount !== 1 ? 's' : ''}`);
            } else if (event.type === 'moa_final_chunk') {
              if (!assistantEl) {
                assistantEl = addMessage('assistant', '', { streaming: true });
                bodyEl = assistantEl.querySelector('.msg-body');
                const metaEl = assistantEl.querySelector('.msg-meta');
                if (metaEl) metaEl.innerHTML = '<span class="provider-tag">MOA</span> <span>Multi-Agent Pipeline</span>';
              }
              finalText += event.content;
              renderStreamingContent(bodyEl, finalText, null);
              scrollToBottom();
            } else if (event.type === 'moa_chunk') {
              // Agent intermediate output — skip or show subtly
            } else if (event.type === 'moa_done') {
              if (event.finalResult && !assistantEl) {
                assistantEl = addMessage('assistant', '', { streaming: false });
                bodyEl = assistantEl.querySelector('.msg-body');
                finalText = event.finalResult;
              }
              if (event.stats) updateHUD(event.stats);
            } else if (event.type === 'moa_error') {
              addInlineStatus(`Pipeline error: ${event.error}`, 'error');
            } else if (event.type === 'moa_heartbeat') {
              // Keep connection alive — no UI action
            }
          } catch (e) {}
        }
      }
    } catch (err) {
      addInlineStatus(`Connection error: ${err.message}`, 'error');
    }

    if (assistantEl && finalText) {
      renderFinalContent(bodyEl, finalText, null);
      assistantEl.classList.remove('streaming');
    }
    scrollToBottom();
  }

  // ═══ Message Rendering ═══
  function addMessage(role, content, opts = {}) {
    const el = document.createElement('div');
    el.className = `msg ${role}`;
    if (opts.streaming) el.classList.add('streaming');

    if (role === 'user') {
      el.innerHTML = `<div class="msg-body">${escapeHtml(content)}</div>`;
    } else {
      el.innerHTML = `
        <div class="msg-meta"></div>
        <div class="msg-body">${content ? renderMarkdown(content) : '<div class="typing-indicator"><span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span></div>'}</div>
      `;
    }

    messagesContainer.appendChild(el);
    scrollToBottom();
    return el;
  }

  function renderStreamingContent(bodyEl, text, thinkingEl) {
    if (!bodyEl) return;
    const rendered = renderMarkdown(text);
    // Preserve thinking block if it exists
    if (thinkingEl && thinkingEl.parentNode === bodyEl) {
      // Remove all children except thinking, then re-add
      const children = Array.from(bodyEl.children);
      children.forEach(c => { if (c !== thinkingEl) c.remove(); });
      const wrapper = document.createElement('div');
      wrapper.innerHTML = rendered;
      while (wrapper.firstChild) bodyEl.appendChild(wrapper.firstChild);
    } else {
      bodyEl.innerHTML = rendered;
    }
  }

  function renderFinalContent(bodyEl, text, thinkingEl) {
    if (!bodyEl) return;
    const rendered = renderMarkdown(text);

    if (thinkingEl && thinkingEl.parentNode === bodyEl) {
      const children = Array.from(bodyEl.children);
      children.forEach(c => { if (c !== thinkingEl) c.remove(); });
      const wrapper = document.createElement('div');
      wrapper.innerHTML = rendered;
      while (wrapper.firstChild) bodyEl.appendChild(wrapper.firstChild);
    } else {
      bodyEl.innerHTML = rendered;
    }

    // Add copy buttons to code blocks
    bodyEl.querySelectorAll('pre').forEach(pre => {
      if (pre.querySelector('.code-header')) return;
      const code = pre.querySelector('code');
      const lang = (code?.className?.match(/language-(\w+)/) || [])[1] || '';

      const header = document.createElement('div');
      header.className = 'code-header';
      header.innerHTML = `<span>${lang}</span><button class="copy-btn" title="Copy code"><i class="fa-regular fa-copy"></i> Copy</button>`;
      header.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(code?.textContent || '');
        header.querySelector('.copy-btn').innerHTML = '<i class="fa-solid fa-check"></i> Copied';
        setTimeout(() => { header.querySelector('.copy-btn').innerHTML = '<i class="fa-regular fa-copy"></i> Copy'; }, 2000);
      });
      pre.insertBefore(header, pre.firstChild);
    });

    // Try highlighting
    bodyEl.querySelectorAll('pre code').forEach(block => {
      try { hljs.highlightElement(block); } catch (e) {}
    });

    // Check for live-previewable HTML
    checkForPreview(text);
  }

  function addMoAStatus(stage, message, model) {
    const el = document.createElement('div');
    el.className = 'moa-status-card';
    const icons = {
      planning: 'fa-sitemap', knowledge: 'fa-database', research: 'fa-magnifying-glass',
      coding: 'fa-code', math: 'fa-calculator', critic: 'fa-clipboard-check',
      aggregating: 'fa-layer-group', cache: 'fa-bolt', revision: 'fa-rotate',
    };
    const icon = icons[stage] || 'fa-circle-info';
    el.innerHTML = `
      <i class="fa-solid ${icon}"></i>
      <div>
        <span class="moa-stage-name">${stage}</span>
        <span class="moa-detail">${message || ''}${model ? ` · ${model}` : ''}</span>
      </div>
    `;
    messagesContainer.appendChild(el);
    scrollToBottom();
  }

  function addInlineStatus(message, level = 'info') {
    const el = document.createElement('div');
    el.className = 'moa-status-card';
    el.style.borderColor = level === 'error' ? 'rgba(248,113,113,0.2)' : 'rgba(251,191,36,0.2)';
    el.style.color = level === 'error' ? 'var(--red)' : 'var(--amber)';
    el.innerHTML = `<i class="fa-solid fa-${level === 'error' ? 'circle-exclamation' : 'circle-info'}"></i> <span>${message}</span>`;
    messagesContainer.appendChild(el);
    scrollToBottom();
  }

  // ═══ Live Preview ═══
  const previewPanel = $('preview-panel');
  let lastPreviewCode = '';

  function checkForPreview(text) {
    const htmlMatch = text.match(/```html\s*\n([\s\S]*?)```/);
    if (htmlMatch && htmlMatch[1].includes('<') && htmlMatch[1].length > 60) {
      const code = htmlMatch[1].trim();
      if (code !== lastPreviewCode) {
        lastPreviewCode = code;
        showPreview(code);
      }
    }
  }

  function showPreview(code) {
    previewPanel.style.display = 'flex';
    const frame = $('preview-frame');
    frame.srcdoc = code;
    $('preview-code').querySelector('code').textContent = code;
    try { hljs.highlightElement($('preview-code').querySelector('code')); } catch (e) {}
  }

  $('preview-close')?.addEventListener('click', () => { previewPanel.style.display = 'none'; });

  // Preview tabs
  const previewTabRender = $('preview-tab-render');
  const previewTabCode = $('preview-tab-code');
  const previewTabOutput = $('preview-tab-output');

  function setPreviewTab(tab) {
    [previewTabRender, previewTabCode, previewTabOutput].forEach(t => t?.classList.remove('active'));
    $('preview-frame').style.display = tab === 'render' ? 'block' : 'none';
    $('preview-code').style.display = tab === 'code' ? 'block' : 'none';
    $('preview-output').style.display = tab === 'output' ? 'block' : 'none';
    if (tab === 'render') previewTabRender?.classList.add('active');
    if (tab === 'code') previewTabCode?.classList.add('active');
    if (tab === 'output') previewTabOutput?.classList.add('active');
  }

  previewTabRender?.addEventListener('click', () => setPreviewTab('render'));
  previewTabCode?.addEventListener('click', () => setPreviewTab('code'));
  previewTabOutput?.addEventListener('click', () => setPreviewTab('output'));

  // ═══ HUD Updates ═══
  function updateHUD(stats) {
    if (!stats) return;
    if (stats.tps) hudTps.textContent = stats.tps;
    if (stats.ttftMs !== undefined) hudTtft.textContent = stats.ttftMs + 'ms';
    // Fetch full stats periodically
    fetchTokenStats();
  }

  async function fetchTokenStats() {
    try {
      const res = await fetch('/api/tokens/stats');
      const data = await res.json();
      if (data.success && data.stats) {
        const s = data.stats;
        hudTotalTokens.textContent = formatNumber(s.totalTokens || 0);
        hudSavings.textContent = '$' + (s.estimatedSavingsUsd || 0).toFixed(2);
        if (s.lastTps) hudTps.textContent = s.lastTps;
        if (s.lastTtftMs) hudTtft.textContent = s.lastTtftMs + 'ms';
      }
    } catch (e) {}
  }

  function formatNumber(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
  }

  // ═══ Key Pool ═══
  // Adds a class when a scroller actually overflows, so the fade hint only appears when
  // there is genuinely more content below.
  function markScrollable(el) {
    if (!el) return;
    requestAnimationFrame(() => {
      el.classList.toggle('is-scrollable', el.scrollHeight > el.clientHeight + 2);
    });
  }

  async function loadKeyPool() {
    try {
      const res = await fetch('/api/keys/stats');
      const data = await res.json();
      if (!data.success || !data.keys) return;

      keyPoolList.innerHTML = '';
      // Marked after render below — the list scrolls, but macOS hides overlay scrollbars,
      // so a row clipped mid-text reads as broken rather than as "there is more".
      keyCountBadge.textContent = data.keys.length;

      data.keys.forEach(k => {
        const el = document.createElement('div');
        el.className = 'key-item';
        el.innerHTML = `
          <span class="key-dot ${k.status || 'unknown'}"></span>
          <span class="key-name">${k.name || k.id}</span>
          <span class="key-provider">${k.provider}</span>
        `;
        keyPoolList.appendChild(el);
      });
    } catch (e) {
      keyPoolList.innerHTML = '<div style="font-size:0.75rem;color:var(--text-3);">Unable to load</div>';
    }
    markScrollable(keyPoolList);
  }

  // ═══ Key Sync (Modal) ═══
  $('btn-sync')?.addEventListener('click', async () => {
    keyModal.style.display = 'flex';
    const btn = $('btn-sync');
    btn.classList.add('spinning');

    const resultsTable = $('sync-results-table');
    resultsTable.innerHTML = '<div style="color:var(--text-3);font-size:0.8rem;padding:10px;">Verifying all provider keys...</div>';

    try {
      const res = await fetch('/api/keys/health');
      const data = await res.json();

      resultsTable.innerHTML = '';
      if (data.success && data.keys) {
        data.keys.forEach(k => {
          const row = document.createElement('div');
          row.className = 'sync-row';
          const color = k.status === 'healthy' ? 'var(--emerald)' : k.status === 'cooldown' ? 'var(--amber)' : 'var(--red)';
          row.innerHTML = `
            <span class="sync-status" style="background:${color};"></span>
            <span class="sync-name">${k.name || k.id}</span>
            <span class="sync-provider">${k.provider}</span>
            <span class="sync-latency">${k.latencyMs ? k.latencyMs + 'ms' : '--'}</span>
          `;
          resultsTable.appendChild(row);
        });
      }
    } catch (e) {
      resultsTable.innerHTML = `<div style="color:var(--red);font-size:0.8rem;padding:10px;">Error: ${e.message}</div>`;
    }

    btn.classList.remove('spinning');
    loadKeyPool();
  });

  closeModal?.addEventListener('click', () => { keyModal.style.display = 'none'; });
  keyModal?.addEventListener('click', (e) => { if (e.target === keyModal) keyModal.style.display = 'none'; });

  // Add key
  $('btn-add-key')?.addEventListener('click', async () => {
    const provider = $('new-key-provider').value;
    const key = $('new-key-value').value.trim();
    const statusEl = $('add-key-status');
    if (!key) { statusEl.textContent = 'Please enter a key.'; statusEl.style.color = 'var(--red)'; return; }

    try {
      const res = await fetch('/api/providers/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, key }),
      });
      const data = await res.json();
      if (data.success) {
        statusEl.textContent = `✓ Added ${provider} key`;
        statusEl.style.color = 'var(--emerald)';
        $('new-key-value').value = '';
        loadKeyPool();
      } else {
        statusEl.textContent = data.error || 'Failed to add key';
        statusEl.style.color = 'var(--red)';
      }
    } catch (e) {
      statusEl.textContent = 'Network error';
      statusEl.style.color = 'var(--red)';
    }
  });

  // ═══ Stats Modal ═══
  $('btn-stats')?.addEventListener('click', async () => {
    statsModal.style.display = 'flex';
    const body = $('stats-modal-body');
    body.innerHTML = '<p style="color:var(--text-3);">Loading...</p>';

    try {
      const [tokRes, provRes, cacheRes] = await Promise.all([
        fetch('/api/tokens/stats').then(r => r.json()),
        fetch('/api/providers').then(r => r.json()),
        fetch('/api/cache/stats').then(r => r.json()),
      ]);

      const s = tokRes.stats || {};
      const providers = provRes.providers?.providers || {};
      const cache = cacheRes.stats || {};

      body.innerHTML = `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:16px;">
          <div class="stat-item"><span class="stat-label">Total Tokens</span><span class="stat-value">${formatNumber(s.totalTokens || 0)}</span></div>
          <div class="stat-item"><span class="stat-label">Requests</span><span class="stat-value">${s.totalRequests || 0}</span></div>
          <div class="stat-item"><span class="stat-label">Cached</span><span class="stat-value">${s.totalCachedRequests || 0}</span></div>
          <div class="stat-item"><span class="stat-label">Failovers</span><span class="stat-value">${s.totalFailovers || 0}</span></div>
          <div class="stat-item"><span class="stat-label">Saved</span><span class="stat-value green">$${(s.estimatedSavingsUsd || 0).toFixed(2)}</span></div>
          <div class="stat-item"><span class="stat-label">Cache Hit</span><span class="stat-value">${cache.hitRate || '0'}%</span></div>
        </div>
        <div class="sb-title">Provider Status</div>
        <div style="display:flex;flex-direction:column;gap:4px;">
          ${Object.entries(providers).map(([name, p]) => `
            <div class="sync-row">
              <span class="sync-status" style="background:${p.status === 'healthy' ? 'var(--emerald)' : p.status === 'degraded' ? 'var(--amber)' : 'var(--red)'};"></span>
              <span class="sync-name">${name}</span>
              <span class="sync-latency">${p.latencyMs ? p.latencyMs + 'ms' : '--'}</span>
            </div>
          `).join('')}
        </div>
        ${Object.keys(s.providerBreakdown || {}).length ? `
          <div class="sb-title" style="margin-top:14px;">Per-Provider Usage</div>
          <div style="display:flex;flex-direction:column;gap:4px;">
            ${Object.entries(s.providerBreakdown).map(([p, v]) => `
              <div class="sync-row">
                <span class="sync-name">${p}</span>
                <span class="sync-latency">${v.requests} reqs · ${formatNumber(v.tokens || 0)} tok</span>
              </div>
            `).join('')}
          </div>
        ` : ''}
      `;
    } catch (e) {
      body.innerHTML = `<p style="color:var(--red);">Error loading stats: ${e.message}</p>`;
    }
  });

  closeStatsModal?.addEventListener('click', () => { statsModal.style.display = 'none'; });
  statsModal?.addEventListener('click', (e) => { if (e.target === statsModal) statsModal.style.display = 'none'; });

  // ═══ Projects ═══
  async function loadProjects() {
    try {
      const res = await fetch('/api/projects');
      const data = await res.json();
      if (!data.success) return;

      projectSelect.innerHTML = '<option value="">No workspace — global session</option>';
      (data.projects || []).forEach(p => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name || p.folderPath;
        projectSelect.appendChild(opt);
      });

      if (activeProjectId) projectSelect.value = activeProjectId;
    } catch (e) {}
  }

  projectSelect.addEventListener('change', () => {
    activeProjectId = projectSelect.value || null;
    activeChatId = null;
    if (activeProjectId) loadChats(activeProjectId);
    else $('chats-block').style.display = 'none';
  });

  // New project
  $('btn-new-project')?.addEventListener('click', () => {
    $('new-project-form').style.display = $('new-project-form').style.display === 'none' ? 'flex' : 'none';
  });
  $('np-cancel')?.addEventListener('click', () => { $('new-project-form').style.display = 'none'; });

  $('btn-native-finder')?.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.success && data.folderPath) {
        $('np-path').value = data.folderPath;
        $('new-project-form').style.display = 'flex';
      }
    } catch (e) {}
  });

  $('btn-open-finder-modal')?.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.success && data.folderPath) $('np-path').value = data.folderPath;
    } catch (e) {}
  });

  $('np-create')?.addEventListener('click', async () => {
    const folderPath = $('np-path').value.trim();
    const errEl = $('np-error');
    if (!folderPath) { errEl.textContent = 'Enter a folder path'; errEl.style.display = 'block'; return; }

    try {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath, name: folderPath.split('/').pop() }),
      });
      const data = await res.json();
      if (data.success) {
        $('new-project-form').style.display = 'none';
        errEl.style.display = 'none';
        activeProjectId = data.project.id;
        await loadProjects();
        projectSelect.value = activeProjectId;
        loadChats(activeProjectId);
        // Trigger reindex
        fetch(`/api/projects/${activeProjectId}/reindex`, { method: 'POST' });
      } else {
        errEl.textContent = data.error || 'Failed';
        errEl.style.display = 'block';
      }
    } catch (e) {
      errEl.textContent = e.message;
      errEl.style.display = 'block';
    }
  });

  // ═══ Chats ═══
  async function loadChats(projectId) {
    const block = $('chats-block');
    const list = $('chats-list');
    if (!projectId) { block.style.display = 'none'; return; }

    try {
      const res = await fetch(`/api/projects/${projectId}/chats`);
      const data = await res.json();
      if (!data.success) return;

      block.style.display = 'block';
      list.innerHTML = '';
      (data.chats || []).forEach(c => {
        const el = document.createElement('div');
        el.className = `chat-item${c.id === activeChatId ? ' active' : ''}`;
        el.textContent = c.title || 'Untitled';
        el.addEventListener('click', () => {
          activeChatId = c.id;
          list.querySelectorAll('.chat-item').forEach(i => i.classList.remove('active'));
          el.classList.add('active');
          loadChatHistory(projectId, c.id);
        });
        list.appendChild(el);
      });
    } catch (e) {}
  }

  async function loadChatHistory(projectId, chatId) {
    try {
      const res = await fetch(`/api/projects/${projectId}/chats/${chatId}`);
      const data = await res.json();
      if (!data.success || !data.chat) return;

      messagesContainer.innerHTML = '';
      (data.chat.history || []).forEach(h => {
        addMessage(h.role, h.content);
      });
      scrollToBottom();
    } catch (e) {}
  }

  $('btn-new-chat')?.addEventListener('click', async () => {
    if (!activeProjectId) return;
    try {
      const res = await fetch(`/api/projects/${activeProjectId}/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'New Chat' }),
      });
      const data = await res.json();
      if (data.success) {
        activeChatId = data.chat.id;
        loadChats(activeProjectId);
        messagesContainer.innerHTML = '';
      }
    } catch (e) {}
  });

  // ═══ Clear Session ═══
  $('btn-clear-session')?.addEventListener('click', async () => {
    try {
      await fetch('/api/chat/session/clear', {
        method: 'POST',
        headers: getHeaders(),
      });
    } catch (e) {}
    messagesContainer.innerHTML = `
      <div class="welcome">
        <div class="welcome-icon"><i class="fa-solid fa-bolt"></i></div>
        <h2>Swarm IDE</h2>
        <p>Session cleared. Start a new conversation.</p>
      </div>
    `;
  });

  // ═══ Quick Prompts ═══
  document.querySelectorAll('.chip[data-prompt]').forEach(chip => {
    chip.addEventListener('click', () => {
      userInput.value = chip.dataset.prompt;
      sendMessage();
    });
  });

  // ═══ Input Handling ═══
  sendBtn.addEventListener('click', sendMessage);

  userInput.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      sendMessage();
    }
  });

  // Auto-resize textarea
  userInput.addEventListener('input', () => {
    userInput.style.height = 'auto';
    userInput.style.height = Math.min(userInput.scrollHeight, 150) + 'px';
  });

  // ═══ Utilities ═══
  function scrollToBottom() {
    requestAnimationFrame(() => {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    });
  }

  function setStatus(type, text) {
    statusIndicator.className = `status ${type}`;
    statusIndicator.innerHTML = `<i class="fa-solid fa-${type === 'streaming' ? 'circle-notch fa-spin' : type === 'error' ? 'circle-exclamation' : 'circle-check'}"></i> ${text}`;
  }

  function escapeHtml(text) {
    const el = document.createElement('div');
    el.textContent = text;
    return el.innerHTML;
  }

  // ═══ Init ═══
  loadKeyPool();
  loadProjects();
  fetchTokenStats();

  // Periodic stats refresh
  setInterval(fetchTokenStats, 15000);
  setInterval(loadKeyPool, 30000);

  // ═══ Resource Settings ══════════════════════════════════════════════════
  // Renders straight from the server's schema rather than duplicating it here, so adding
  // a setting in server/settings.js makes it appear in the UI with its own range, help
  // text and provenance badge — there is no second list to keep in sync.
  const settingsModal = $('settings-modal');
  let settingsDoc = null;
  let settingsSaveTimer = null;

  const GROUP_META = {
    memory:  { label: 'Memory',        icon: 'fa-memory' },
    cpu:     { label: 'CPU & workers', icon: 'fa-microchip' },
    thermal: { label: 'Pressure & heat', icon: 'fa-temperature-half' },
    local:   { label: 'Local models',  icon: 'fa-server' },
    network: { label: 'Network',       icon: 'fa-tower-broadcast' },
    context: { label: 'Context & routing', icon: 'fa-route' },
  };

  const fmtValue = (s) => {
    if (s.type === 'bool') return s.value ? 'on' : 'off';
    if (s.type === 'enum') return String(s.value);
    if (s.unit === 'ms' && s.value >= 1000) return (s.value / 1000) + 's';
    return `${s.value}${s.unit ? ' ' + s.unit : ''}`;
  };

  function setSettingsStatus(msg, kind) {
    const el = $('settings-status');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'settings-status' + (kind ? ' ' + kind : '');
  }

  function renderSettings(doc) {
    settingsDoc = doc;
    const m = doc.machine;
    $('settings-machine').textContent =
      `${m.totalGb}GB unified memory · ${m.performanceCores}P + ${m.efficiencyCores}E cores · ${m.arch}. `
      + 'Defaults are derived from this machine — changes apply immediately unless marked otherwise.';

    $('settings-presets').innerHTML = doc.presets.map(p => `
      <button class="preset-btn ${doc.preset === p.key ? 'active' : ''}" data-preset="${p.key}">
        <span class="pb-label">${p.label}</span>
        <span class="pb-desc">${p.description}</span>
      </button>`).join('')
      + (doc.preset === 'custom' ? '<button class="preset-btn active" disabled><span class="pb-label">Custom</span><span class="pb-desc">Your own mix of the values below.</span></button>' : '');

    $('settings-groups').innerHTML = Object.entries(doc.groups).map(([g, items]) => {
      const meta = GROUP_META[g] || { label: g, icon: 'fa-gear' };
      return `<div class="settings-group">
        <h4><i class="fa-solid ${meta.icon}"></i> ${meta.label}</h4>
        ${items.map(s => `
          <div class="setting-row">
            <div>
              <div class="setting-name">
                ${s.label}
                ${s.source === 'env' ? `<span class="setting-tag env" title="Set by ${s.env}">env</span>` : ''}
                ${s.source === 'user' ? '<span class="setting-tag user">custom</span>' : ''}
                ${s.live ? '' : '<span class="setting-tag restart">restart</span>'}
              </div>
              <div class="setting-help">${s.help}</div>
            </div>
            <div class="setting-control" data-key="${s.key}">
              ${renderControl(s)}
            </div>
          </div>`).join('')}
      </div>`;
    }).join('');

    settingsModal.querySelectorAll('[data-preset]').forEach(b => {
      b.addEventListener('click', () => applyPreset(b.dataset.preset));
    });
    settingsModal.querySelectorAll('.setting-control input, .setting-control select').forEach(bindControl);
  }

  function renderControl(s) {
    if (s.type === 'bool') {
      return `<input type="checkbox" ${s.value ? 'checked' : ''}>`;
    }
    if (s.type === 'enum') {
      return `<select>${s.options.map(o => `<option value="${o}" ${o === s.value ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
    }
    return `<input type="range" min="${s.min}" max="${s.max}" step="${s.step || 1}" value="${s.value}">
            <span class="setting-value">${fmtValue(s)}</span>`;
  }

  function bindControl(el) {
    const key = el.closest('.setting-control').dataset.key;
    const spec = Object.values(settingsDoc.groups).flat().find(s => s.key === key);

    const read = () => {
      if (spec.type === 'bool') return el.checked;
      if (spec.type === 'enum') return el.value;
      return spec.type === 'float' ? parseFloat(el.value) : parseInt(el.value, 10);
    };

    // Sliders update their readout on every drag but only save when you let go, so a
    // drag across the range does not fire fifty writes.
    if (el.type === 'range') {
      el.addEventListener('input', () => {
        const label = el.parentElement.querySelector('.setting-value');
        if (label) label.textContent = fmtValue({ ...spec, value: read() });
      });
      el.addEventListener('change', () => saveSetting(key, read()));
    } else {
      el.addEventListener('change', () => saveSetting(key, read()));
    }
  }

  async function saveSetting(key, value) {
    clearTimeout(settingsSaveTimer);
    setSettingsStatus('Saving…');
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: value }),
      });
      const j = await res.json();
      const rejected = Object.entries(j.rejected || {});
      if (rejected.length) {
        setSettingsStatus(`${rejected[0][0]}: ${rejected[0][1]}`, 'err');
      } else {
        const applied = j.applied[key];
        // The server clamps to what this machine can honour, so echo back what was
        // actually stored rather than what was asked for.
        setSettingsStatus(applied !== value ? `Clamped to ${applied}` : 'Saved', 'ok');
        if (j.restartRequired) $('settings-restart').style.display = 'flex';
      }
      await loadSettings({ keepStatus: true });
    } catch (e) {
      setSettingsStatus('Could not save: ' + e.message, 'err');
    }
  }

  async function applyPreset(preset) {
    setSettingsStatus('Applying…');
    try {
      await fetch('/api/settings/preset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset }),
      });
      $('settings-restart').style.display = 'flex';
      await loadSettings({ keepStatus: true });
      setSettingsStatus('Preset applied', 'ok');
    } catch (e) {
      setSettingsStatus('Could not apply preset: ' + e.message, 'err');
    }
  }

  async function loadSettings(opts = {}) {
    try {
      const doc = await (await fetch('/api/settings')).json();
      renderSettings(doc);
      if (!opts.keepStatus) setSettingsStatus('');
    } catch (e) {
      $('settings-groups').innerHTML = `<p class="modal-desc">Could not load settings: ${e.message}</p>`;
    }
  }

  $('btn-settings')?.addEventListener('click', async () => {
    settingsModal.style.display = 'flex';
    $('settings-restart').style.display = 'none';
    await loadSettings();
  });
  $('close-settings-modal')?.addEventListener('click', () => { settingsModal.style.display = 'none'; });
  settingsModal?.addEventListener('click', (e) => { if (e.target === settingsModal) settingsModal.style.display = 'none'; });
  $('settings-reset')?.addEventListener('click', async () => {
    await fetch('/api/settings/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    $('settings-restart').style.display = 'flex';
    await loadSettings({ keepStatus: true });
    setSettingsStatus('Reset to machine defaults', 'ok');
  });

  // Focus input
  userInput.focus();
});

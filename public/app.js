document.addEventListener('DOMContentLoaded', () => {
  // DOM Elements
  const userInput = document.getElementById('user-input');
  const sendBtn = document.getElementById('send-btn');
  const messagesContainer = document.getElementById('messages-container');
  const modelSelect = document.getElementById('model-select');
  const activeAgentLabel = document.getElementById('active-agent-label');
  const liveStreamStats = document.getElementById('live-stream-stats');
  const currentKeyName = document.getElementById('current-key-name');
  const currentTtft = document.getElementById('current-ttft');
  const currentTps = document.getElementById('current-tps');

  // Token HUD
  const hudTps = document.getElementById('hud-tps');
  const hudTtft = document.getElementById('hud-ttft');
  const hudTotalTokens = document.getElementById('hud-total-tokens');
  const hudSavings = document.getElementById('hud-savings');

  // Sidebar & Modals
  const btnSyncKeys = document.getElementById('btn-sync-keys');
  const btnClearSession = document.getElementById('btn-clear-session');
  const keyModal = document.getElementById('key-modal');
  const closeModal = document.getElementById('close-modal');
  const syncResultsTable = document.getElementById('sync-results-table');
  const addKeyBtn = document.getElementById('btn-add-key');
  const addKeyProvider = document.getElementById('new-key-provider');
  const addKeyValue = document.getElementById('new-key-value');
  const addKeyStatus = document.getElementById('add-key-status');
  const keyPoolList = document.getElementById('key-pool-list');
  const keyCountBadge = document.getElementById('key-count-badge');
  const memPlanStatus = document.getElementById('mem-plan-status');
  const memTasks = document.getElementById('mem-tasks');

  // Viewport Tabs & Terminal Elements
  const tabChat = document.getElementById('tab-chat');
  const tabTerminal = document.getElementById('tab-terminal');
  const chatContainer = document.getElementById('chat-viewport-container');
  const terminalViewport = document.getElementById('terminal-viewport');
  const terminalBody = document.getElementById('terminal-body');
  const termInput = document.getElementById('term-input');

  // State Variables — two modes: 'simple' (fast agentic coder) and 'moa' (pipeline)
  let activeMode = 'simple';
  let isGenerating = false;
  let activeCachedPlan = null;
  let isMoaMode = false;

  // Mode-Specific Chat Histories (plan/build/swarm kept for the CLI)
  const modeHistories = {
    simple: [],
    plan: [],
    build: [],
    swarm: [],
    moa: []
  };

  // Session Management
  let sessionId = localStorage.getItem('swarm_session_id');
  let serverSession = null;

  // Initialize Marked Renderer safely
  if (typeof marked !== 'undefined' && marked.setOptions) {
    marked.setOptions({
      highlight: function(code, lang) {
        if (lang && hljs.getLanguage(lang)) {
          try {
            return hljs.highlight(code, { language: lang }).value;
          } catch (e) {}
        }
        try {
          return hljs.highlightAuto(code).value;
        } catch (e) {
          return code;
        }
      },
      breaks: true
    });
  }

  function safeRenderMarkdown(text) {
    if (!text) return '';
    try {
      if (typeof marked !== 'undefined' && typeof marked.parse === 'function') {
        const parsed = marked.parse(text);
        if (typeof parsed === 'string') return parsed;
      }
    } catch (e) {
      console.warn("Markdown parsing fallback:", e);
    }
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');
  }

  // ── Live Code Preview (Claude-artifacts style) ────────────────────────────
  const previewPanel = document.getElementById('preview-panel');
  let lastPreviewCode = '';

  function isPreviewable(lang, code) {
    const l = (lang || '').toLowerCase();
    if (/(html|xml|svg|markup)/.test(l)) return true;
    if (/^(css|scss)$/.test(l)) return true;
    if (/(javascript|js|jsx|typescript|tsx)/.test(l) && /document\.|innerHTML|querySelector|<[a-z]/i.test(code)) return true;
    // Untagged block that clearly contains HTML
    if (!l && /<(!doctype|html|body|div|h[1-6]|section|canvas|svg|button|p|ul|table)[\s>]/i.test(code)) return true;
    return false;
  }

  function buildPreviewDoc(code, lang) {
    const l = (lang || '').toLowerCase();
    const looksFullDoc = /<!doctype|<html[\s>]/i.test(code);
    if (looksFullDoc) return code;
    if (/^(css|scss)$/.test(l)) {
      return `<!doctype html><html><head><meta charset="utf-8"><style>${code}</style></head><body><div class="preview-demo"><h1>Heading</h1><p>Sample paragraph with a <a href="#">link</a> and a <button>button</button>.</p><div class="box">Box</div></div></body></html>`;
    }
    if (/(javascript|js|jsx|typescript|tsx)/.test(l) && !/<[a-z]/i.test(code)) {
      return `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:system-ui;padding:16px;color:#e2e8f0;background:#0b1120}</style></head><body><div id="app"></div><script>${code}<\/script></body></html>`;
    }
    // HTML fragment → wrap with a sensible dark-friendly shell
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>${code}</body></html>`;
  }

  function openPreview(code, lang, title) {
    if (!previewPanel) return;
    lastPreviewCode = code;
    const frame = document.getElementById('preview-frame');
    const codeEl = document.querySelector('#preview-code code');
    document.getElementById('preview-title-text').textContent = title || 'Live Preview';
    frame.srcdoc = buildPreviewDoc(code, lang);
    if (codeEl) { codeEl.textContent = code; try { hljs.highlightElement(codeEl); } catch (e) {} }
    previewPanel.style.display = 'flex';
    document.body.classList.add('preview-open');
    document.getElementById('preview-tab-output').style.display = 'none';  // HTML preview, no exec output
    showPreviewTab('render');
  }

  function closePreview() {
    if (!previewPanel) return;
    previewPanel.style.display = 'none';
    document.body.classList.remove('preview-open');
    const frame = document.getElementById('preview-frame');
    if (frame) frame.srcdoc = '';
  }

  // Add a Copy + (when previewable) Preview toolbar to each code block in a message.
  function enhanceCodeBlocks(container) {
    if (!container) return;
    container.querySelectorAll('pre > code').forEach(codeEl => {
      const pre = codeEl.parentElement;
      if (pre.dataset.enhanced) return;
      pre.dataset.enhanced = '1';
      const langClass = [...codeEl.classList].find(c => c.startsWith('language-')) || '';
      const lang = langClass.replace('language-', '');
      const code = codeEl.textContent || '';
      const bar = document.createElement('div');
      bar.className = 'code-toolbar';
      const previewable = isPreviewable(lang, code);
      const runnable = isRunnable(lang);
      bar.innerHTML = `
        ${lang ? `<span class="code-lang">${lang}</span>` : '<span class="code-lang">code</span>'}
        <span class="code-actions">
          ${previewable ? `<button class="code-btn code-preview-btn"><i class="fa-solid fa-eye"></i> Preview</button>` : ''}
          ${runnable ? `<button class="code-btn code-run-btn"><i class="fa-solid fa-play"></i> Run</button>` : ''}
          <button class="code-btn code-copy-btn"><i class="fa-regular fa-copy"></i> Copy</button>
        </span>`;
      pre.style.position = 'relative';
      pre.insertBefore(bar, pre.firstChild);
      const copyBtn = bar.querySelector('.code-copy-btn');
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(code).then(() => {
          copyBtn.innerHTML = '<i class="fa-solid fa-check"></i> Copied';
          setTimeout(() => { copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i> Copy'; }, 1500);
        }).catch(() => {});
      });
      const pv = bar.querySelector('.code-preview-btn');
      if (pv) pv.addEventListener('click', () => openPreview(code, lang, 'Live Preview'));
      const rn = bar.querySelector('.code-run-btn');
      if (rn) rn.addEventListener('click', () => runCode(code, lang));
    });
  }

  function isRunnable(lang) {
    return /^(python|py|javascript|js|node)$/.test((lang || '').toLowerCase());
  }

  // Execute code server-side and show stdout/stderr + rendered images in the panel.
  async function runCode(code, lang) {
    if (!previewPanel) return;
    const langName = /^(py|python)$/i.test(lang) ? 'Python' : 'JavaScript';
    document.getElementById('preview-title-text').textContent = `Run · ${langName}`;
    document.getElementById('preview-tab-output').style.display = '';
    previewPanel.style.display = 'flex';
    document.body.classList.add('preview-open');
    showPreviewTab('output');
    const out = document.getElementById('preview-output');
    out.innerHTML = `<div class="exec-status"><span class="moa-orbit" style="width:14px;height:14px;"></span> Executing ${langName}…</div>`;
    try {
      const res = await fetch('/api/execute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: lang, code }),
      });
      const data = await res.json();
      renderExecOutput(data.result || { error: data.error || 'Execution failed' });
    } catch (e) {
      out.innerHTML = `<div class="exec-block exec-err">Request failed: ${e.message}</div>`;
    }
  }

  function renderExecOutput(r) {
    const out = document.getElementById('preview-output');
    if (!out) return;
    const esc = (s) => (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let html = '';
    if (r.unsupported) html += `<div class="exec-block exec-warn">${esc(r.error)}</div>`;
    if (r.images && r.images.length) {
      html += `<div class="exec-images">` + r.images.map(src => `<img src="${src}" alt="figure" />`).join('') + `</div>`;
    }
    if (r.stdout && r.stdout.trim()) html += `<div class="exec-label">stdout</div><pre class="exec-block">${esc(r.stdout)}</pre>`;
    if (r.error) html += `<div class="exec-block exec-err"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(r.error)}</div>`;
    if (r.stderr && r.stderr.trim()) html += `<div class="exec-label">stderr</div><pre class="exec-block exec-stderr">${esc(r.stderr)}</pre>`;
    if (!html) html = `<div class="exec-block">(no output)</div>`;
    if (r.ok && r.images && r.images.length) html = `<div class="exec-ok"><i class="fa-solid fa-circle-check"></i> Ran successfully · ${r.images.length} figure${r.images.length > 1 ? 's' : ''}</div>` + html;
    out.innerHTML = html;
  }

  // Single source of truth for which preview view is shown.
  function showPreviewTab(name) {
    const frame = document.getElementById('preview-frame');
    const code = document.getElementById('preview-code');
    const output = document.getElementById('preview-output');
    const tabs = { render: 'preview-tab-render', code: 'preview-tab-code', output: 'preview-tab-output' };
    Object.entries(tabs).forEach(([k, id]) => {
      const btn = document.getElementById(id);
      if (btn) btn.classList.toggle('active', k === name);
    });
    if (frame) frame.style.display = name === 'render' ? '' : 'none';
    if (code) code.style.display = name === 'code' ? 'block' : 'none';
    if (output) output.style.display = name === 'output' ? 'block' : 'none';
  }

  if (previewPanel) {
    document.getElementById('preview-close').addEventListener('click', closePreview);
    document.getElementById('preview-tab-render').addEventListener('click', () => showPreviewTab('render'));
    document.getElementById('preview-tab-code').addEventListener('click', () => showPreviewTab('code'));
    document.getElementById('preview-tab-output').addEventListener('click', () => showPreviewTab('output'));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePreview(); });
  }

  // 1. Viewport Tab Switcher (Chat vs Terminal)
  if (tabChat && tabTerminal) {
    tabChat.addEventListener('click', () => {
      tabChat.classList.add('active');
      tabTerminal.classList.remove('active');
      chatContainer.style.display = 'flex';
      terminalViewport.style.display = 'none';
    });

    tabTerminal.addEventListener('click', () => {
      tabTerminal.classList.add('active');
      tabChat.classList.remove('active');
      terminalViewport.style.display = 'flex';
      chatContainer.style.display = 'none';
      if (termInput) termInput.focus();
    });
  }

  // 2. Fetch ALL installed Ollama models dynamically (with retry — Ollama may
  //    start after the page loads). Shows every model when up, an honest
  //    "offline" note otherwise (instead of misleading hardcoded placeholders).
  async function loadOllamaModels(attempt = 0) {
    const group = Array.from(modelSelect.querySelectorAll('optgroup')).find(g => g.label.includes('Ollama'));
    if (!group) return;
    try {
      const res = await fetch('/api/ollama/models');
      const data = await res.json();
      if (data.success && data.models && data.models.length > 0) {
        group.label = `Ollama Local (${data.models.length} installed)`;
        group.innerHTML = data.models.map(m =>
          `<option value="${m.value}">Ollama: ${m.name}${m.size ? ` (${(m.size / (1024*1024*1024)).toFixed(1)}GB)` : ''}</option>`
        ).join('');
        return;
      }
      // Offline / no models — be honest, and keep retrying a few times.
      group.label = 'Ollama Local (offline)';
      group.innerHTML = `<option value="" disabled>Ollama offline — run "ollama serve"</option>`;
      if (attempt < 4) setTimeout(() => loadOllamaModels(attempt + 1), 4000);
    } catch (e) {
      group.label = 'Ollama Local (unreachable)';
      group.innerHTML = `<option value="" disabled>Ollama unreachable</option>`;
      if (attempt < 4) setTimeout(() => loadOllamaModels(attempt + 1), 4000);
    }
  }

  // 3a. Session Initialization & Restore
  async function initSession() {
    const statusEl = document.getElementById('session-status');
    if (!statusEl) return;

    if (sessionId) {
      try {
        const res = await fetch(`/api/session/${sessionId}`);
        if (!res.ok) throw new Error('Session expired');
        const data = await res.json();
        if (data.success) {
          serverSession = data.session;
          statusEl.innerHTML = `<span style="color:var(--nvidia-green);">${data.session.id.slice(0, 8)}...</span>`;
          if (data.session.history && data.session.history.length > 0) {
            modeHistories.simple = []; modeHistories.plan = []; modeHistories.build = []; modeHistories.swarm = []; modeHistories.moa = [];
            for (const msg of data.session.history) {
              const mode = msg.mode || 'plan';
              if (!modeHistories[mode]) modeHistories[mode] = [];
              modeHistories[mode].push({ role: msg.role, content: msg.content, meta: msg.meta || '' });
            }
            if (data.session.lastCachedPlan) {
              activeCachedPlan = data.session.lastCachedPlan;
            }
            renderChatViewport();
          }
          updateCacheAndSessionStats();
          return;
        }
      } catch (e) {
        console.warn('Session expired or invalid, creating new...');
      }
      localStorage.removeItem('swarm_session_id');
      sessionId = null;
    }

    try {
      const res = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: activeMode }) });
      const data = await res.json();
      if (data.success) {
        sessionId = data.session.id;
        localStorage.setItem('swarm_session_id', sessionId);
        statusEl.innerHTML = `<span style="color:var(--nvidia-green);">${sessionId.slice(0, 8)}...</span>`;
      }
    } catch (e) {
      console.warn('Session init failed, running stateless');
      statusEl.innerHTML = `<span style="color:var(--yellow-accent);">Offline</span>`;
    }
    updateCacheAndSessionStats();
  }

  // ── 3a2. Workspace / Projects (Antigravity-style local folders + multi-chat) ──
  let activeProjectId = localStorage.getItem('swarm_project_id') || '';
  let activeChatId = localStorage.getItem('swarm_chat_id') || '';
  let projectPollTimer = null;
  let globalBackup = null;   // saved global-session histories while inside a project

  const projectSelect = document.getElementById('project-select');
  const newProjectForm = document.getElementById('new-project-form');
  const npPath = document.getElementById('np-path');
  const npName = document.getElementById('np-name');
  const npError = document.getElementById('np-error');
  const projIndexStatus = document.getElementById('project-index-status');
  const chatsBlock = document.getElementById('chats-block');
  const chatsList = document.getElementById('chats-list');

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Route requests to the right backing store: a project chat, else the global session.
  function convoHeaders() {
    const h = {};
    if (activeProjectId && activeChatId) {
      h['x-project-id'] = activeProjectId;
      h['x-chat-id'] = activeChatId;
    } else if (sessionId) {
      h['x-session-id'] = sessionId;
    }
    return h;
  }

  async function loadProjects(selectAfter) {
    if (!projectSelect) return [];
    try {
      const res = await fetch('/api/projects');
      const data = await res.json();
      if (!data.success) return [];
      const projects = data.projects || [];
      projectSelect.innerHTML = '<option value="">No workspace · global session</option>' +
        projects.map(p => `<option value="${p.id}">${escapeHtml(p.name)}${p.index && p.index.status === 'indexing' ? ' · indexing…' : ''}</option>`).join('');
      const wanted = selectAfter || activeProjectId;
      if (wanted && projects.some(p => p.id === wanted)) {
        projectSelect.value = wanted;
        renderProjectStatus(projects.find(p => p.id === wanted));
      } else if (activeProjectId && !projects.some(p => p.id === activeProjectId)) {
        await selectProject('');
      }
      return projects;
    } catch (e) { return []; }
  }

  function renderProjectStatus(proj) {
    if (!proj) { projIndexStatus.style.display = 'none'; return; }
    const ix = proj.index || {};
    const st = ix.status || 'unknown';
    const dot = st === 'ready' ? 'ready' : st === 'indexing' ? 'indexing' : st === 'pending' ? 'pending' : 'error';
    const label = st === 'ready' ? `Indexed · ${ix.files || 0} files · ${ix.chunks || 0} chunks`
      : st === 'indexing' ? `Indexing… ${ix.files || 0} files · ${ix.chunks || 0} chunks`
      : st === 'pending' ? 'Queued for indexing…' : 'Index status unknown';
    projIndexStatus.style.display = 'flex';
    projIndexStatus.innerHTML = `<span class="pi-dot ${dot}"></span><span>${label}</span>` +
      `<button class="btn-mini pi-reindex" id="pi-reindex" title="Re-scan folder"><i class="fa-solid fa-arrows-rotate"></i></button>`;
    const rb = document.getElementById('pi-reindex');
    if (rb) rb.onclick = async () => { await fetch(`/api/projects/${proj.id}/reindex`, { method: 'POST' }); startProjectPoll(); };
  }

  function startProjectPoll() {
    stopProjectPoll();
    projectPollTimer = setInterval(async () => {
      if (!activeProjectId) return stopProjectPoll();
      try {
        const res = await fetch(`/api/projects/${activeProjectId}`);
        const data = await res.json();
        if (data.success) {
          renderProjectStatus(data.project);
          if (data.project.index && data.project.index.status === 'ready') { stopProjectPoll(); loadProjects(); }
        }
      } catch (e) {}
    }, 2500);
  }
  function stopProjectPoll() { if (projectPollTimer) { clearInterval(projectPollTimer); projectPollTimer = null; } }

  async function triggerNativeFinderPicker() {
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.success && data.folderPath) {
        npPath.value = data.folderPath;
        await createProjectFromForm();
      }
    } catch (e) {
      console.warn('Native finder picker cancelled or failed', e);
    }
  }

  async function loadWorkspaceFileTree(projectId) {
    const treeContainer = document.getElementById('workspace-file-tree-container');
    const treeEl = document.getElementById('workspace-file-tree');
    if (!treeContainer || !treeEl) return;
    if (!projectId) { treeContainer.style.display = 'none'; return; }

    try {
      const res = await fetch(`/api/projects/${projectId}/tree`);
      const data = await res.json();
      if (!data.success || !data.tree) return;
      treeContainer.style.display = 'block';

      const renderNode = (nodes) => {
        return (nodes || []).map(item => {
          if (item.type === 'directory') {
            return `
              <div class="tree-dir">
                <div class="tree-item"><i class="fa-solid fa-folder"></i> <span>${escapeHtml(item.name)}</span></div>
                <div style="padding-left:10px;">${renderNode(item.children)}</div>
              </div>`;
          }
          return `<div class="tree-item tree-file" data-path="${escapeHtml(item.path)}"><i class="fa-solid fa-file-code"></i> <span>${escapeHtml(item.name)}</span></div>`;
        }).join('');
      };

      treeEl.innerHTML = renderNode(data.tree) || `<div style="font-size:0.7rem;color:var(--text-dim);">Empty directory</div>`;

      treeEl.querySelectorAll('.tree-file').forEach(el => {
        el.addEventListener('click', () => openFileInEditor(projectId, el.dataset.path));
      });
    } catch (e) {
      treeContainer.style.display = 'none';
    }
  }

  async function openFileInEditor(projectId, relPath) {
    try {
      const res = await fetch(`/api/projects/${projectId}/file?path=${encodeURIComponent(relPath)}`);
      const data = await res.json();
      if (!data.success) return;

      const fileNameEl = document.getElementById('current-file-name');
      if (fileNameEl) fileNameEl.textContent = relPath;

      const codeBody = document.getElementById('editor-code-body');
      if (codeBody) {
        codeBody.textContent = data.content;
        try { hljs.highlightElement(codeBody); } catch (e) {}
      }

      switchIdeTab('editor');
    } catch (e) {}
  }

  function switchIdeTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tabName));
    const ed = document.getElementById('editor-viewport'); if (ed) ed.style.display = tabName === 'editor' ? 'flex' : 'none';
    const ch = document.getElementById('chat-viewport-container'); if (ch) ch.style.display = tabName === 'chat' ? 'flex' : 'none';
    const pl = document.getElementById('plan-viewport'); if (pl) pl.style.display = tabName === 'plan' ? 'flex' : 'none';
    const tm = document.getElementById('terminal-viewport'); if (tm) tm.style.display = tabName === 'terminal' ? 'flex' : 'none';
    if (tabName === 'plan' && activeCachedPlan) {
      const pb = document.getElementById('plan-body');
      if (pb) pb.textContent = activeCachedPlan.planText;
    }
  }

  async function loadChats(autoSelect) {
    if (!activeProjectId) return;
    try {
      const res = await fetch(`/api/projects/${activeProjectId}/chats`);
      const data = await res.json();
      if (!data.success) return;
      let chats = data.chats || [];
      if (chats.length === 0 && autoSelect) {
        const created = await createChat(false);
        chats = created ? [created] : [];
      }
      renderChats(chats);
      if (autoSelect) {
        const wanted = (activeChatId && chats.some(c => c.id === activeChatId)) ? activeChatId : (chats[0] && chats[0].id);
        if (wanted) await selectChat(wanted);
      }
    } catch (e) {}
  }

  function renderChats(chats) {
    chatsList.innerHTML = (chats || []).map(c => `
      <div class="chat-row ${c.id === activeChatId ? 'active' : ''}" data-id="${c.id}">
        <i class="fa-solid fa-comment-dots chat-ico"></i>
        <span class="chat-title" title="${escapeHtml(c.title)}">${escapeHtml(c.title || 'New chat')}</span>
        <span class="chat-count">${c.messageCount || 0}</span>
        <button class="chat-del" title="Delete chat"><i class="fa-solid fa-trash-can"></i></button>
      </div>`).join('') || `<div style="font-size:0.72rem;color:var(--text-dim);padding:4px;">No chats yet</div>`;
    chatsList.querySelectorAll('.chat-row').forEach(row => {
      const id = row.dataset.id;
      row.addEventListener('click', (e) => { if (e.target.closest('.chat-del')) return; selectChat(id); });
      const del = row.querySelector('.chat-del');
      if (del) del.addEventListener('click', async (e) => { e.stopPropagation(); await deleteChat(id); });
    });
  }

  async function selectChat(chatId) {
    if (isGenerating) return;
    activeChatId = chatId;
    localStorage.setItem('swarm_chat_id', chatId);
    try {
      const res = await fetch(`/api/projects/${activeProjectId}/chats/${chatId}`);
      const data = await res.json();
      const hist = (data.success && data.chat.history) ? data.chat.history : [];
      const thread = hist.filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ role: m.role, content: m.content, meta: '' }));
      modeHistories.simple = thread;
      modeHistories.moa = thread;
    } catch (e) {
      modeHistories.simple = [];
      modeHistories.moa = modeHistories.simple;
    }
    chatsList.querySelectorAll('.chat-row').forEach(r => r.classList.toggle('active', r.dataset.id === chatId));
    renderChatViewport();
  }

  async function createChat(select = true) {
    if (!activeProjectId) return null;
    try {
      const res = await fetch(`/api/projects/${activeProjectId}/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      const data = await res.json();
      if (!data.success) return null;
      await loadChats(false);
      if (select) await selectChat(data.chat.id);
      return data.chat;
    } catch (e) { return null; }
  }

  async function deleteChat(chatId) {
    if (!activeProjectId) return;
    await fetch(`/api/projects/${activeProjectId}/chats/${chatId}`, { method: 'DELETE' });
    if (chatId === activeChatId) { activeChatId = ''; localStorage.removeItem('swarm_chat_id'); }
    await loadChats(true);
  }

  async function createProjectFromForm() {
    const folderPath = npPath.value.trim();
    npError.style.display = 'none';
    if (!folderPath) { npError.textContent = 'Enter an absolute folder path.'; npError.style.display = 'block'; return; }
    const btn = document.getElementById('np-create');
    const orig = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creating…';
    try {
      const res = await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderPath, name: npName.value.trim() }) });
      const data = await res.json();
      if (!data.success) { npError.textContent = data.error || 'Failed to create project.'; npError.style.display = 'block'; return; }
      newProjectForm.style.display = 'none';
      npPath.value = ''; npName.value = '';
      activeChatId = ''; localStorage.removeItem('swarm_chat_id');
      await loadProjects(data.project.id);
      await selectProject(data.project.id);
    } catch (e) {
      npError.textContent = e.message; npError.style.display = 'block';
    } finally { btn.disabled = false; btn.innerHTML = orig; }
  }

  async function selectProject(id) {
    if (isGenerating) return;
    activeProjectId = id || '';
    localStorage.setItem('swarm_project_id', activeProjectId);
    if (projectSelect) projectSelect.value = activeProjectId;

    if (!activeProjectId) {
      activeChatId = '';
      localStorage.removeItem('swarm_chat_id');
      chatsBlock.style.display = 'none';
      projIndexStatus.style.display = 'none';
      stopProjectPoll();
      loadWorkspaceFileTree('');
      if (globalBackup) { modeHistories.simple = globalBackup.simple; modeHistories.moa = globalBackup.moa; globalBackup = null; }
      renderChatViewport();
      return;
    }

    if (!globalBackup) globalBackup = { simple: modeHistories.simple, moa: modeHistories.moa };
    chatsBlock.style.display = '';
    try {
      const res = await fetch(`/api/projects/${activeProjectId}`);
      const data = await res.json();
      if (data.success) { renderProjectStatus(data.project); if (!(data.project.index && data.project.index.status === 'ready')) startProjectPoll(); }
    } catch (e) {}
    await loadChats(true);
    loadWorkspaceFileTree(activeProjectId);
  }

  function initWorkspace() {
    if (!projectSelect) return;
    
    // 3-Panel Retractable Toggles
    const sidebar = document.getElementById('left-sidebar');
    const drawer = document.getElementById('right-drawer');

    const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
    if (btnToggleSidebar) btnToggleSidebar.addEventListener('click', () => sidebar.classList.toggle('collapsed'));

    const logo = document.getElementById('brand-logo');
    if (logo) logo.addEventListener('click', () => sidebar.classList.toggle('collapsed'));

    const btnToggleDrawer = document.getElementById('btn-toggle-drawer');
    if (btnToggleDrawer) btnToggleDrawer.addEventListener('click', () => drawer.classList.toggle('collapsed'));

    const btnCloseDrawer = document.getElementById('btn-close-drawer');
    if (btnCloseDrawer) btnCloseDrawer.addEventListener('click', () => drawer.classList.add('collapsed'));

    // Viewport Tabs
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => switchIdeTab(btn.dataset.tab));
    });

    // Native Finder Picker & File Upload
    const btnNativeFinder = document.getElementById('btn-native-finder');
    if (btnNativeFinder) btnNativeFinder.addEventListener('click', triggerNativeFinderPicker);

    const btnOpenFinderModal = document.getElementById('btn-open-finder-modal');
    if (btnOpenFinderModal) btnOpenFinderModal.addEventListener('click', triggerNativeFinderPicker);

    document.getElementById('btn-new-project').addEventListener('click', () => {
      newProjectForm.style.display = newProjectForm.style.display === 'none' ? 'flex' : 'none';
      if (newProjectForm.style.display === 'flex') npPath.focus();
    });
    document.getElementById('np-cancel').addEventListener('click', () => { newProjectForm.style.display = 'none'; npError.style.display = 'none'; });
    document.getElementById('np-create').addEventListener('click', createProjectFromForm);
    npPath.addEventListener('keydown', (e) => { if (e.key === 'Enter') createProjectFromForm(); });
    document.getElementById('btn-new-chat').addEventListener('click', () => createChat(true));
    projectSelect.addEventListener('change', () => selectProject(projectSelect.value));
    loadProjects().then(() => { if (activeProjectId) selectProject(activeProjectId); });
  }

  // 3b. Cache & Session Stats Polling
  async function updateCacheAndSessionStats() {
    try {
      const res = await fetch('/api/cache/stats');
      const data = await res.json();
      if (data.success) {
        document.getElementById('cache-status').innerHTML = `<span style="color:var(--nvidia-green);">${data.stats.size}/${data.stats.maxSize}</span>`;
        document.getElementById('cache-hitrate').innerHTML = `<span style="color:${data.stats.hitRate > 30 ? 'var(--nvidia-green)' : 'var(--yellow-accent)'};">${data.stats.hitRate}%</span>`;
      }
    } catch (e) {}
    updateProviderStatus();
  }

  // 3b2. Provider Status Polling
  // Reflect the NIM→Ollama auto-switch state in the UI.
  async function updateSwitchStatus() {
    const el = document.getElementById('active-provider');
    if (!el) return;
    try {
      const res = await fetch('/api/health/switch');
      const data = await res.json();
      if (!data.success) return;
      const h = data.health;
      if (h.switched) {
        el.innerHTML = `<span style="color:var(--ollama-teal, #14b8a6);">⚡ Local</span> <span style="color:var(--text-dim);font-size:0.85em;">(NIM ${h.nim.status})</span>`;
      } else {
        const c = h.nim.status === 'healthy' ? 'var(--nvidia-green)' : h.nim.status === 'slow' ? 'var(--yellow-accent)' : 'var(--danger-accent)';
        el.innerHTML = `<span style="color:${c};">NIM</span>${h.nim.avgLatencyMs ? ` <span style="color:var(--text-dim);font-size:0.85em;">${h.nim.avgLatencyMs}ms</span>` : ''}`;
      }
    } catch (e) {}
  }

  async function updateProviderStatus() {
    const list = document.getElementById('provider-status-list');
    if (!list) return;
    try {
      const res = await fetch('/api/providers');
      const data = await res.json();
      if (!data.success) return;
      const providers = data.providers.providers || data.providers;
      list.innerHTML = Object.entries(providers).map(([name, p]) => {
        const dotClass = p.status === 'healthy' ? 'dot-healthy' : p.status === 'degraded' ? 'dot-cooldown' : 'dot-error';
        const statusLabel = p.status === 'healthy' ? 'Healthy' : p.status === 'degraded' ? 'Degraded' : 'Down';
        const latency = p.latencyMs ? `${p.latencyMs}ms` : '';
        return `<div class="key-item" style="font-size:0.72rem;">
          <div style="display:flex; flex-direction:column; gap:1px;">
            <span style="font-weight:600; color:#fff;">${name}</span>
            <span style="font-size:0.65em; color:var(--text-dim);">${Object.keys(p.models || {}).slice(0,2).join(', ')}${latency ? ' • '+latency : ''}</span>
          </div>
          <span class="key-status-dot ${dotClass}" title="${statusLabel}"></span>
        </div>`;
      }).join('');
    } catch (e) {
      list.innerHTML = `<div class="key-item">Provider check failed</div>`;
    }
  }

  // 3c. Thinking Panel UI Builder
  function createThinkingPanel(container) {
    const panel = document.createElement('div');
    panel.className = 'thinking-panel';
    panel.innerHTML = `
      <div class="thinking-header" onclick="this.parentElement.classList.toggle('collapsed')">
        <span class="thinking-icon"><i class="fa-solid fa-brain"></i></span>
        <span class="thinking-label">Thinking...</span>
        <span class="thinking-stats"></span>
        <span class="thinking-toggle"><i class="fa-solid fa-chevron-down"></i></span>
      </div>
      <div class="thinking-body">
        <div class="thinking-tokens"></div>
        <div class="thinking-speed"></div>
      </div>
    `;
    container.insertBefore(panel, container.firstChild);
    return {
      panel,
      header: panel.querySelector('.thinking-header'),
      label: panel.querySelector('.thinking-label'),
      tokensEl: panel.querySelector('.thinking-tokens'),
      speedEl: panel.querySelector('.thinking-speed'),
      statsEl: panel.querySelector('.thinking-stats'),
      toggle: panel.querySelector('.thinking-toggle'),
    };
  }

  // 3d. Mode Switcher Handler
  function switchMode(targetMode) {
    if (isGenerating) return;

    activeMode = targetMode;
    isMoaMode = targetMode === 'moa';
    document.querySelectorAll('.mode-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === activeMode);
    });

    const labels = {
      simple: 'Simple Execute (Fast Agentic Coder)',
      plan: 'Plan Mode (Tier 2 Architect)',
      build: 'Build Mode (Tier 1 Fast Code)',
      swarm: 'Dual Swarm Mode (Auto Plan + Build)',
      moa: 'MoA Pipeline (Multi-Agent Orchestration)'
    };
    activeAgentLabel.textContent = labels[activeMode] || 'Simple Execute (Fast Agentic Coder)';

    const vis = document.getElementById('moa-pipeline-vis');
    if (vis) vis.style.display = activeMode === 'moa' ? 'block' : 'none';
    const fastRow = document.getElementById('fast-toggle-row');
    if (fastRow) fastRow.style.display = activeMode === 'moa' ? 'block' : 'none';

    renderChatViewport();
  }

  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mode));
  });

  // Shift+Tab cycles between the two execution modes (Claude Code / Antigravity feel).
  document.addEventListener('keydown', (e) => {
    if (e.shiftKey && e.key === 'Tab') {
      const activeEl = document.activeElement;
      const inTerminal = activeEl && (activeEl.id === 'term-input');
      if (inTerminal) return; // terminal has its own plan/build toggle
      e.preventDefault();
      switchMode(activeMode === 'moa' ? 'simple' : 'moa');
    }
  });

  // MoA Pipeline Visual Highlight
  function setMoaStage(stage) {
    document.querySelectorAll('.moa-step').forEach(el => {
      el.classList.toggle('active', el.dataset.step === stage);
      if (el.dataset.step === stage) {
        el.classList.add('pulse');
      } else {
        el.classList.remove('pulse');
      }
    });
  }

  function resetMoaPipeline() {
    document.querySelectorAll('.moa-step').forEach(el => {
      el.classList.remove('active', 'pulse', 'done');
    });
  }

  function markMoaStepDone(stage) {
    document.querySelectorAll('.moa-step').forEach(el => {
      if (el.dataset.step === stage) {
        el.classList.remove('active', 'pulse');
        el.classList.add('done');
      }
    });
  }

  // 4. Render Active Mode Messages
  function renderChatViewport() {
    messagesContainer.innerHTML = '';

    // Render Active Plan Banner in Build Mode if Plan exists
    if (activeMode === 'build' && activeCachedPlan) {
      const planBanner = document.createElement('div');
      planBanner.className = 'plan-active-banner';
      planBanner.style.cssText = 'background:rgba(16,185,129,0.12); border:1px solid rgba(16,185,129,0.3); border-radius:8px; padding:12px 16px; margin-bottom:16px; display:flex; align-items:center; justify-content:space-between; color:#a7f3d0; font-size:0.85em;';
      planBanner.innerHTML = `
        <div style="display:flex; align-items:center; gap:10px;">
          <i class="fa-solid fa-file-signature" style="font-size:1.4em; color:var(--nvidia-green)"></i>
          <div>
            <strong style="color:#fff;">Active Plan Loaded in Build Context</strong>
            <div style="font-size:0.85em; opacity:0.85;">Build Mode will execute code implementation directly against this cached plan.</div>
          </div>
        </div>
        <button id="btn-view-plan" style="background:rgba(255,255,255,0.1); border:1px solid rgba(255,255,255,0.2); color:#fff; padding:4px 10px; border-radius:4px; font-size:0.8em; cursor:pointer;">
          <i class="fa-solid fa-eye"></i> View Plan
        </button>
      `;
      messagesContainer.appendChild(planBanner);

      const btnViewPlan = planBanner.querySelector('#btn-view-plan');
      if (btnViewPlan) {
        btnViewPlan.addEventListener('click', () => {
          alert("=== ACTIVE CACHED PLAN ===\n\n" + activeCachedPlan.planText.substring(0, 2000));
        });
      }
    }

    const currentHistory = modeHistories[activeMode] || [];
    if (currentHistory.length === 0) {
      const welcome = document.createElement('div');
      welcome.className = 'welcome-banner';
      const modeTitles = {
        simple: 'Simple Execute (Fast Agentic Coder)',
        moa: 'MoA Pipeline (Multi-Agent Orchestration)',
        plan: 'Plan Mode (Tier 2 Architect)',
        build: 'Build Mode (Tier 1 Fast Code)',
        swarm: 'Dual Swarm Mode (Auto Plan + Build)'
      };
      welcome.innerHTML = `
        <div class="welcome-icon"><i class="fa-solid fa-layer-group"></i></div>
        <h2>${modeTitles[activeMode]}</h2>
        <p>Select your prompt or type below. Responses stream live with sub-second latency.</p>
      `;
      messagesContainer.appendChild(welcome);
    } else {
      currentHistory.forEach(msg => appendMessageDOM(msg.role, msg.content, msg.meta));
    }

    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  // 5. Load Keys & Key Pool Status
  async function loadKeysStatus() {
    try {
      const res = await fetch('/api/keys/stats');
      const data = await res.json();
      if (data.success) {
        renderKeyPoolList(data.keys);
      }
    } catch (e) {
      console.error("Error loading keys:", e);
    }
  }

  function renderKeyPoolList(keys) {
    keyCountBadge.textContent = `${keys.length} Instances`;
    if (keys.length === 0) {
      keyPoolList.innerHTML = `<div class="key-item">No keys configured</div>`;
      return;
    }
    keyPoolList.innerHTML = keys.map(k => `
      <div class="key-item" title="${k.capability || 'General Workload'}">
        <div style="display:flex; flex-direction:column; gap:2px;">
          <span style="font-weight:600; color:#fff;">${k.id}: ${k.name || k.id}</span>
          <span style="font-size:0.68em; color:var(--text-dim);">${k.capability || 'General Workload'}</span>
        </div>
        <span class="key-status-dot dot-${k.status}" title="Status: ${k.status}"></span>
      </div>
    `).join('');
  }

  // 6. Poll Memory & Token Stats
  async function updateMemoryAndTokenStats() {
    try {
      const [tokRes, memRes, moaRes] = await Promise.all([
        fetch('/api/tokens/stats'),
        fetch('/api/memory'),
        fetch('/api/moa/stats').catch(() => null),
      ]);

      if (moaRes && moaRes.ok) {
        const moaData = await moaRes.json();
        if (moaData.success) {
          // Knowledge-base document count belongs to its own stat — do NOT clobber the
          // live "Agents" counter that the running pipeline owns.
          const kbEl = document.getElementById('moa-kb-docs');
          if (kbEl) kbEl.textContent = moaData.stats.knowledge?.documents || '0';
        }
      }

      const tokData = await tokRes.json();
      if (tokData.success && tokData.stats) {
        const s = tokData.stats;
        hudTps.textContent = s.lastTps || 0;
        hudTtft.textContent = `${s.lastTtftMs || 0}ms`;
        hudTotalTokens.textContent = s.totalTokens.toLocaleString();
        hudSavings.textContent = `$${s.estimatedSavingsUsd.toFixed(2)}`;
      }

      const memData = await memRes.json();
      if (memData.success && memData.memory) {
        const m = memData.memory;
        memTasks.textContent = (m.taskHistory || []).length;
        if (m.lastCachedPlan && m.lastCachedPlan.planText) {
          activeCachedPlan = m.lastCachedPlan;
          memPlanStatus.innerHTML = `<span style="color:var(--nvidia-green); font-weight:600;"><i class="fa-solid fa-check"></i> Plan Cached</span>`;
        } else {
          activeCachedPlan = null;
          memPlanStatus.innerHTML = `<span style="color:var(--text-dim);">No Plan Cached</span>`;
        }
      }
    } catch (e) {
      // Ignore polling errors
    }
  }

  // 7. Reset Session Handler
  if (btnClearSession) {
    btnClearSession.addEventListener('click', async () => {
      try {
        const headers = {};
        if (sessionId) headers['x-session-id'] = sessionId;
        await fetch('/api/chat/session/clear', { method: 'POST', headers });
        modeHistories.plan = [];
        modeHistories.build = [];
        modeHistories.swarm = [];
        activeCachedPlan = null;
        renderChatViewport();
        updateMemoryAndTokenStats();
        updateCacheAndSessionStats();
      } catch (err) {
        console.error("Error resetting session:", err);
      }
    });
  }

  // 8. Key Health Sync Modal Logic
  btnSyncKeys.addEventListener('click', async () => {
    keyModal.style.display = 'flex';
    syncResultsTable.innerHTML = `<div style="text-align:center; padding:20px;"><i class="fa-solid fa-spinner fa-spin"></i> Ping testing all API keys across NIM, OpenRouter & Ollama...</div>`;
    
    try {
      const res = await fetch('/api/keys/health');
      const data = await res.json();
      if (data.success) {
        syncResultsTable.innerHTML = data.keys.map(k => `
          <div class="sync-row">
            <div>
              <strong>${k.id} (${k.name || k.id})</strong>
              <div style="font-size:0.75em; color:var(--nvidia-green);">${k.capability || 'General'}</div>
              <div style="font-size:0.7em; color:#9ca3af;">Model: ${k.recommendedModel} | ${k.masked}</div>
            </div>
            <div style="text-align:right;">
              <span class="key-status-dot dot-${k.status}"></span> ${k.httpCode} ${k.message}
              <div style="font-size:0.7em; color:#9ca3af;">${k.latencyMs}ms</div>
            </div>
          </div>
        `).join('');
        loadKeysStatus();
      }
    } catch (err) {
      syncResultsTable.innerHTML = `<div style="color:var(--danger-accent)">Error syncing keys: ${err.message}</div>`;
    }
  });

  closeModal.addEventListener('click', () => {
    keyModal.style.display = 'none';
  });

  // 9. Send Message & SSE Streaming (Chat Canvas)
  async function sendMessage(overrideText = '') {
    const text = (overrideText || userInput.value).trim();
    if (!text || isGenerating) return;

    const welcome = document.querySelector('.welcome-banner');
    if (welcome) welcome.remove();

    if (!Array.isArray(modeHistories[activeMode])) modeHistories[activeMode] = [];
    const historyToSend = [...modeHistories[activeMode]];

    appendMessageDOM('user', text);
    modeHistories[activeMode].push({ role: 'user', content: text });

    if (!overrideText) {
      userInput.value = '';
      userInput.style.height = 'auto';
    }

    const assistantBubble = appendMessageDOM('assistant', '<i class="fa-solid fa-circle-notch fa-spin"></i> Initializing Swarm stream...');
    const assistantContent = assistantBubble.querySelector('.msg-content');
    const msgMeta = assistantBubble.querySelector('.msg-meta');

    isGenerating = true;
    sendBtn.disabled = true;
    liveStreamStats.style.display = 'flex';

    let fullText = '';
    let ttftRecorded = false;
    let thinkingUI = null;
    let isCachedResponse = false;
    let reasoningActive = false;

    if (isMoaMode) {
      await sendMoaMessage(text, assistantContent, msgMeta, historyToSend);
      return;
    }

    try {
      const headers = { 'Content-Type': 'application/json', ...convoHeaders() };

      const body = {
        message: text,
        mode: activeMode,
        model: modelSelect.value,
        history: historyToSend
      };

      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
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
          if (trimmed.startsWith('data: ')) {
            const jsonStr = trimmed.substring(6);
            try {
              const data = JSON.parse(jsonStr);

              if (data.type === 'meta') {
                if (data.cached) {
                  isCachedResponse = true;
                  currentKeyName.textContent = `💚 Cached`;
                } else {
                  const modeBadge = data.autoMode ? `<span style="color:var(--nvidia-green);font-weight:600;">⚡Auto</span> ` : '';
                  const taskBadge = data.taskType ? `<span style="color:#38bdf8;font-size:0.85em;">[${data.taskType}]</span> ` : '';
                  currentKeyName.textContent = `${modeBadge}${taskBadge}${data.keyId} (${data.keyName || data.keyId})`;
                }
                // NOTE: do NOT hide the answer here. A model that *can* reason may
                // not actually emit reasoning (e.g. nemotron-super without "detailed
                // thinking on"), which would leave the answer invisible. We hide the
                // content only once reasoning actually starts (below).
              } else if (data.type === 'reasoning_start') {
                if (!thinkingUI) thinkingUI = createThinkingPanel(assistantBubble);
                assistantBubble.querySelector('.msg-content').style.display = 'none';
                thinkingUI.panel.classList.remove('collapsed');
                thinkingUI.label.textContent = 'Reasoning...';
                reasoningActive = true;
              } else if (data.type === 'reasoning_token') {
                if (!ttftRecorded) {
                  ttftRecorded = true;
                  currentTtft.textContent = `${data.ttftMs}ms`;
                }
                if (thinkingUI) {
                  const tokenSpan = document.createElement('span');
                  tokenSpan.className = 'thinking-token';
                  tokenSpan.textContent = data.content;
                  thinkingUI.tokensEl.appendChild(tokenSpan);
                  thinkingUI.tokensEl.scrollTop = thinkingUI.tokensEl.scrollHeight;
                  thinkingUI.statsEl.textContent = `${thinkingUI.tokensEl.children.length} tokens`;
                }
              } else if (data.type === 'reasoning_end') {
                reasoningActive = false;
                if (thinkingUI) {
                  thinkingUI.label.textContent = 'Thinking trace';
                  thinkingUI.panel.classList.add('completed');
                  assistantBubble.querySelector('.msg-content').style.display = '';
                }
              } else if (data.type === 'chunk') {
                if (!ttftRecorded && !isCachedResponse) {
                  ttftRecorded = true;
                  currentTtft.textContent = `${data.ttftMs}ms`;
                }
                if (thinkingUI && reasoningActive) {
                  const tokenSpan = document.createElement('span');
                  tokenSpan.className = 'thinking-token';
                  tokenSpan.textContent = data.content;
                  thinkingUI.tokensEl.appendChild(tokenSpan);
                  thinkingUI.tokensEl.scrollTop = thinkingUI.tokensEl.scrollHeight;
                  thinkingUI.statsEl.textContent = `${thinkingUI.tokensEl.children.length} tokens`;
                }
                fullText += data.content;
                assistantContent.innerHTML = safeRenderMarkdown(fullText);
                assistantContent.querySelectorAll('pre code').forEach((el) => {
                  try { hljs.highlightElement(el); } catch (e) {}
                });
                messagesContainer.scrollTop = messagesContainer.scrollHeight;
              } else if (data.type === 'info') {
                msgMeta.innerHTML = `<span style="color:var(--yellow-accent)"><i class="fa-solid fa-triangle-exclamation"></i> ${data.message}</span>`;
              } else if (data.type === 'done') {
                if (thinkingUI && reasoningActive) {
                  thinkingUI.label.textContent = 'Thinking trace';
                  thinkingUI.panel.classList.add('completed');
                  assistantBubble.querySelector('.msg-content').style.display = '';
                }

                if (data.cached) {
                  currentTps.textContent = `Cached`;
                  const metaText = `<i class="fa-solid fa-database" style="color:var(--nvidia-green);"></i> Cached Response • ${fullText.length} chars`;
                  msgMeta.innerHTML = metaText;
                } else {
                  currentTps.textContent = `${data.stats.tps} TPS`;
                  const metaText = `<i class="fa-solid fa-bolt"></i> Key: ${currentKeyName.textContent} • TTFT: ${data.stats.ttftMs}ms • Speed: ${data.stats.tps} TPS`;
                  msgMeta.innerHTML = metaText;
                }

                enhanceCodeBlocks(assistantContent);

                if (activeMode === 'plan' && fullText) {
                  const execBtnWrapper = document.createElement('div');
                  execBtnWrapper.style.marginTop = '12px';
                  execBtnWrapper.innerHTML = `
                    <button class="btn-exec-plan" style="background:linear-gradient(135deg, #10b981 0%, #059669 100%); border:none; color:#fff; font-weight:600; padding:8px 14px; border-radius:6px; font-size:0.82em; cursor:pointer; display:flex; align-items:center; gap:6px; box-shadow:0 2px 8px rgba(16,185,129,0.3);">
                      <i class="fa-solid fa-code"></i> Switch to Build Mode & Execute Plan
                    </button>
                  `;
                  assistantContent.appendChild(execBtnWrapper);

                  const btnExec = execBtnWrapper.querySelector('.btn-exec-plan');
                  btnExec.addEventListener('click', () => {
                    switchMode('build');
                    sendMessage("Execute the complete production implementation code following the active execution plan.");
                  });
                }
              } else if (data.error) {
                assistantContent.innerHTML = `<span style="color:var(--danger-accent)"><i class="fa-solid fa-triangle-exclamation"></i> ${data.error}</span>`;
              }
            } catch (e) {
              // Ignore partial JSON
            }
          }
        }
      }

      if (fullText) {
        modeHistories[activeMode].push({ role: 'assistant', content: fullText, meta: msgMeta.innerHTML });
        if (activeMode === 'plan' || activeMode === 'swarm') {
          activeCachedPlan = { timestamp: new Date().toISOString(), planText: fullText };
        }
      }

    } catch (err) {
      assistantContent.innerHTML = `<span style="color:var(--danger-accent)"><i class="fa-solid fa-circle-exclamation"></i> Connection Error: ${err.message}</span>`;
    } finally {
      isGenerating = false;
      sendBtn.disabled = false;
      updateMemoryAndTokenStats();
      updateCacheAndSessionStats();
      loadKeysStatus();
    }
  }

  // 9b. MoA Pipeline SSE Streaming — live "think out loud" multi-agent view
  const AGENT_META = {
    planner:    { icon: 'fa-sitemap',            label: 'Planner',    color: '#8b5cf6' },
    knowledge:  { icon: 'fa-database',           label: 'Knowledge',  color: '#22d3ee' },
    research:   { icon: 'fa-magnifying-glass',   label: 'Research',   color: '#38bdf8' },
    coding:     { icon: 'fa-code',               label: 'Coding',     color: '#10b981' },
    math:       { icon: 'fa-calculator',         label: 'Reasoning',  color: '#f59e0b' },
    critic:     { icon: 'fa-clipboard-check',    label: 'Critic',     color: '#f472b6' },
    aggregating:{ icon: 'fa-merge',              label: 'Synthesis',  color: '#8b5cf6' },
  };

  // Builds a collapsible live-streaming panel for a single agent (think out loud).
  // Has TWO tracks: a chain-of-thought "reasoning" stream and the visible output stream.
  function createAgentPanel(host, stage, titleText, badge) {
    const meta = AGENT_META[stage] || { icon: 'fa-robot', label: stage, color: '#8b5cf6' };
    const panel = document.createElement('div');
    panel.className = 'moa-agent-panel';
    panel.style.setProperty('--agent-color', meta.color);
    const badgeHtml = badge ? `<span class="moa-agent-badge">${String(badge).replace(/</g,'&lt;')}</span>` : '';
    panel.innerHTML = `
      <div class="moa-agent-header" onclick="this.parentElement.classList.toggle('collapsed')">
        <span class="moa-agent-icon"><i class="fa-solid ${meta.icon}"></i></span>
        <span class="moa-agent-label">${meta.label}</span>
        <span class="moa-agent-task">${(titleText || '').replace(/</g, '&lt;')}</span>
        ${badgeHtml}
        <span class="moa-agent-stats"><span class="moa-dots"><i></i><i></i><i></i></span></span>
        <span class="moa-agent-toggle"><i class="fa-solid fa-chevron-down"></i></span>
      </div>
      <div class="moa-agent-body">
        <div class="moa-agent-reason" style="display:none;"><span class="moa-reason-tag"><i class="fa-solid fa-brain"></i> thinking</span><span class="moa-reason-text"></span></div>
        <div class="moa-agent-stream"></div>
      </div>
    `;
    host.appendChild(panel);
    return {
      panel,
      label: panel.querySelector('.moa-agent-label'),
      stream: panel.querySelector('.moa-agent-stream'),
      reasonWrap: panel.querySelector('.moa-agent-reason'),
      reasonEl: panel.querySelector('.moa-reason-text'),
      badgeEl: panel.querySelector('.moa-agent-badge'),
      stats: panel.querySelector('.moa-agent-stats'),
      text: '',
      reasonText: '',
      append(chunk) {
        this.text += chunk;
        this.stream.textContent = this.text;
        this.stream.scrollTop = this.stream.scrollHeight;
      },
      reason(chunk) {
        this.reasonText += chunk;
        this.reasonWrap.style.display = '';
        this.reasonEl.textContent = this.reasonText;
        this.reasonWrap.scrollTop = this.reasonWrap.scrollHeight;
      },
      setBadge(txt) { if (this.badgeEl) this.badgeEl.textContent = txt; },
      done(note) {
        panel.classList.add('done', 'collapsed');
        this.stats.innerHTML = note || `<i class="fa-solid fa-check"></i> ${this.text.length} chars`;
      },
    };
  }

  // Short model label for the agent badge (drops the vendor prefix).
  function modelBadge(model, provider) {
    if (!model) return provider || '';
    const short = String(model).split('/').pop().replace(':latest', '');
    return short;
  }

  async function sendMoaMessage(text, assistantContent, msgMeta, history = []) {
    resetMoaPipeline();
    liveStreamStats.style.display = 'none';  // per-token HUD is N/A for multi-agent pipeline
    document.getElementById('moa-status').textContent = 'Running';
    document.getElementById('moa-agents').textContent = '0';
    document.getElementById('moa-stage').textContent = 'Planning';
    setMoaStage('planner');

    // Scaffold: an always-moving status rail (so silent stages never look frozen),
    // a stack of live agent panels, and the streaming final answer.
    assistantContent.innerHTML = `
      <div class="moa-live">
        <div class="moa-rail">
          <span class="moa-orbit" aria-hidden="true"></span>
          <span class="moa-rail-text">Spinning up the multi-agent pipeline…</span>
          <span class="moa-elapsed">0.0s</span>
        </div>
      </div>
      <div class="moa-final"></div>
    `;
    const liveHost = assistantContent.querySelector('.moa-live');
    const finalHost = assistantContent.querySelector('.moa-final');
    const rail = liveHost.querySelector('.moa-rail');
    const railText = liveHost.querySelector('.moa-rail-text');
    const elapsedEl = liveHost.querySelector('.moa-elapsed');

    const panels = {};                 // taskId -> agent panel
    let plannerPanel = null;
    let finalText = '';
    let finalStreaming = false;

    // Smooth client-side elapsed clock — independent of network events, so the UI
    // keeps ticking and animating even while an agent is silently thinking.
    const startedAt = Date.now();
    const elapsedTimer = setInterval(() => {
      elapsedEl.textContent = ((Date.now() - startedAt) / 1000).toFixed(1) + 's';
    }, 100);

    const setRail = (message, opts = {}) => {
      railText.textContent = message;
      rail.classList.toggle('warn', opts.level === 'warn');
    };

    try {
      const selModel = modelSelect.value;
      const selProvider = selModel && selModel.startsWith('ollama/') ? 'ollama'
        : (selModel && selModel.startsWith('groq/')) ? 'groq'
        : (selModel && selModel.startsWith('gemini')) ? 'gemini'
        : (selModel && selModel.startsWith('openrouter/')) ? 'openrouter'
        : (selModel && selModel !== 'auto') ? 'nvidia' : undefined;
      const fastMode = !!(document.getElementById('fast-mode-toggle') && document.getElementById('fast-mode-toggle').checked);
      const response = await fetch('/api/moa/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...convoHeaders() },
        body: JSON.stringify({ message: text, history, model: selModel, provider: selProvider, speed: fastMode ? 'fast' : 'quality' }),
      });

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data: ')) continue;
          try {
            const data = JSON.parse(t.substring(6));

            if (data.type === 'moa_status') {
              const stage = data.stage;
              document.getElementById('moa-stage').textContent = stage.charAt(0).toUpperCase() + stage.slice(1);
              const stageMap = { planning: 'planner', knowledge: 'knowledge', research: 'research', coding: 'coding', math: 'math', critic: 'critic', aggregating: 'aggregator' };
              if (stageMap[stage]) setMoaStage(stageMap[stage]);

              if (data.message) setRail(data.message);

              if (stage === 'planning' && !plannerPanel) {
                plannerPanel = createAgentPanel(liveHost, 'planner', 'Decomposing your request into agent tasks…');
                plannerPanel.panel.classList.add('thinking-live');
              } else if (['research', 'coding', 'math'].includes(stage) && data.taskId) {
                // A specialist agent is starting — spin up its own live panel.
                if (!panels[data.taskId]) {
                  const title = (data.message || '').replace(/^[^:]*:\s*/, '');
                  panels[data.taskId] = createAgentPanel(liveHost, stage, title, modelBadge(data.model, data.provider));
                  panels[data.taskId].panel.classList.add('thinking-live');
                }
              }
            } else if (data.type === 'moa_reasoning') {
              // Chain-of-thought stream (deepseek-r1) → show in the agent's thinking track.
              const p = panels[data.taskId];
              if (p && data.content) { p.reason(data.content); messagesContainer.scrollTop = messagesContainer.scrollHeight; }
            } else if (data.type === 'moa_heartbeat') {
              // Keep-alive from the server during a silent stage — confirm we're alive.
              rail.classList.add('alive');
            } else if (data.type === 'moa_notice') {
              setRail(data.message, { level: data.level });
              const chip = document.createElement('div');
              chip.className = `moa-notice ${data.level || 'info'}`;
              chip.innerHTML = `<i class="fa-solid ${data.level === 'warn' ? 'fa-clock' : 'fa-circle-info'}"></i> ${(data.message || '').replace(/</g, '&lt;')}`;
              liveHost.appendChild(chip);
            } else if (data.type === 'moa_plan') {
              document.getElementById('moa-agents').textContent = data.tasks.length;
              if (plannerPanel) {
                const taskList = (data.tasks || []).map(tk =>
                  `• [${(tk.agent || '?').toUpperCase()}] ${tk.description}`).join('\n');
                plannerPanel.stream.textContent = (data.thinking ? data.thinking + '\n\n' : '') + taskList;
                plannerPanel.done(`<i class="fa-solid fa-check"></i> ${data.tasks.length} tasks`);
                plannerPanel.panel.classList.remove('thinking-live');
              }
              markMoaStepDone('planner');
            } else if (data.type === 'moa_knowledge') {
              // Knowledge Retrieval (RAG) stage — show what was pulled from the codebase/KB.
              markMoaStepDone('planner');
              if (data.count > 0) {
                const kp = createAgentPanel(liveHost, 'knowledge', `Retrieved ${data.count} relevant snippet${data.count === 1 ? '' : 's'} (RAG)`);
                const lines = (data.sources || []).map(s => {
                  const tag = s.scope === 'code' ? '📄 ' + (s.label || 'code') : '📚 ' + (s.label || 'kb');
                  return `${tag}${s.score != null ? `  ·  ${s.score}` : ''}`;
                }).join('\n');
                kp.stream.textContent = lines || 'No indexed context matched this query.';
                kp.done(`<i class="fa-solid fa-check"></i> ${data.count} source${data.count === 1 ? '' : 's'}`);
              }
              markMoaStepDone('knowledge');
            } else if (data.type === 'moa_chunk') {
              // The heart of "think out loud": stream each agent's tokens live.
              const p = panels[data.taskId];
              if (p) {
                p.append(data.content);
                messagesContainer.scrollTop = messagesContainer.scrollHeight;
              }
            } else if (data.type === 'moa_task_done') {
              const p = panels[data.taskId];
              if (p) { p.done(); p.panel.classList.remove('thinking-live'); }
              if (data.stage) markMoaStepDone(data.stage);
            } else if (data.type === 'moa_critic_review') {
              const el = document.getElementById('moa-agents');
              const base = parseInt(el.textContent) || 0;
              el.textContent = `${base}✓`;
              let critic = liveHost.querySelector('.moa-critic-panel');
              if (!critic) {
                critic = createAgentPanel(liveHost, 'critic', 'Reviewing agent outputs');
                critic.panel.classList.add('moa-critic-panel');
              }
              const verdictColor = data.verdict === 'approved' ? '#10b981' : data.verdict === 'rejected' ? '#ef4444' : '#f59e0b';
              critic.append(`[${(data.agent || '').toUpperCase()}] → ${data.verdict || 'reviewed'}\n`);
              critic.stats.innerHTML = `<span style="color:${verdictColor}">●</span> reviewing`;
            } else if (data.type === 'moa_final_chunk') {
              if (!finalStreaming) {
                finalStreaming = true;
                // Hand the stage over to the final answer; dim the working panels.
                liveHost.classList.add('done');
                setRail('Synthesizing the final answer…');
                finalHost.classList.add('moa-streaming');
                setMoaStage('aggregator');
              }
              finalText += data.content;
              finalHost.innerHTML = safeRenderMarkdown(finalText);
              finalHost.querySelectorAll('pre code').forEach(el => {
                try { hljs.highlightElement(el); } catch (e) {}
              });
              messagesContainer.scrollTop = messagesContainer.scrollHeight;
            } else if (data.type === 'moa_done') {
              if (!finalText) finalText = data.finalResult || '';
              if (finalText) {
                if (!Array.isArray(modeHistories[activeMode])) modeHistories[activeMode] = [];
                modeHistories[activeMode].push({ role: 'assistant', content: finalText });
              }
              markMoaStepDone('aggregator');
              clearInterval(elapsedTimer);
              // Dim the working panels so the final answer is the focus (covers the
              // single-task fast path where the aggregator is skipped / not streamed).
              liveHost.classList.add('done');
              finalHost.classList.remove('moa-streaming');
              finalHost.innerHTML = safeRenderMarkdown(finalText);
              finalHost.querySelectorAll('pre code').forEach(el => {
                try { hljs.highlightElement(el); } catch (e) {}
              });
              enhanceCodeBlocks(finalHost);
              // Collapse the live rail into a compact "completed" summary.
              const secs = ((data.elapsedMs || (Date.now() - startedAt)) / 1000).toFixed(1);
              liveHost.classList.add('finished');
              const railLabel = data.cached
                ? `⚡ Instant replay from cache · ${secs}s`
                : `Pipeline complete · ${data.taskCount} agent${data.taskCount === 1 ? '' : 's'}`;
              rail.innerHTML = `<span class="moa-orbit done" aria-hidden="true"></span><span class="moa-rail-text">${railLabel}</span><span class="moa-elapsed">${secs}s</span>`;
              const st = data.stats || {};
              const tokTxt = st.totalTokens ? ` • ${st.totalTokens.toLocaleString()} tok • ${st.tps} TPS` : '';
              msgMeta.innerHTML = data.cached
                ? `<i class="fa-solid fa-bolt" style="color:var(--nvidia-green);"></i> MoA Pipeline • ⚡ cached • ${secs}s`
                : `<i class="fa-solid fa-diagram-project" style="color:var(--nvidia-green);"></i> MoA Pipeline • ${data.taskCount} agents • ${secs}s${tokTxt}`;
              // Reflect this run in the top HUD immediately.
              if (st.tps != null && typeof hudTps !== 'undefined') hudTps.textContent = st.tps;
              if (st.ttftMs != null && typeof hudTtft !== 'undefined') hudTtft.textContent = `${st.ttftMs}ms`;
              document.getElementById('moa-status').textContent = 'Done';
              liveStreamStats.style.display = 'none';
            } else if (data.type === 'moa_error') {
              clearInterval(elapsedTimer);
              liveHost.classList.add('finished');
              setRail('Pipeline error', { level: 'warn' });
              finalHost.innerHTML = `<span style="color:var(--danger-accent)"><i class="fa-solid fa-triangle-exclamation"></i> MoA Error: ${data.error}</span>`;
              document.getElementById('moa-status').textContent = 'Error';
            }
          } catch (e) {}
        }
      }

      if (finalText) {
        modeHistories[activeMode].push({ role: 'assistant', content: finalText, meta: msgMeta.innerHTML });
      }

    } catch (err) {
      finalHost.innerHTML = `<span style="color:var(--danger-accent)"><i class="fa-solid fa-circle-exclamation"></i> MoA Connection Error: ${err.message}</span>`;
      document.getElementById('moa-status').textContent = 'Error';
    } finally {
      clearInterval(elapsedTimer);
      isGenerating = false;
      sendBtn.disabled = false;
      updateMemoryAndTokenStats();
      loadKeysStatus();
    }
  }

  function appendMessageDOM(role, content, metaText = '') {
    const msgDiv = document.createElement('div');
    msgDiv.className = `chat-msg ${role}`;

    const icon = role === 'user' ? '<i class="fa-solid fa-user"></i>' : '<i class="fa-solid fa-robot"></i>';

    msgDiv.innerHTML = `
      <div class="msg-avatar">${icon}</div>
      <div class="msg-bubble">
        <div class="msg-content">${safeRenderMarkdown(content)}</div>
        <div class="msg-meta">${metaText}</div>
      </div>
    `;

    messagesContainer.appendChild(msgDiv);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
    return msgDiv;
  }

  // 10. Agent CLI Terminal Engine (Claude Code & Command Code Interface)
  function appendTermLine(text, color = '#e2e8f0') {
    const div = document.createElement('div');
    div.className = 'term-line';
    div.style.color = color;
    div.style.whiteSpace = 'pre-wrap';
    div.innerHTML = text;
    terminalBody.appendChild(div);
    terminalBody.scrollTop = terminalBody.scrollHeight;
    return div;
  }

  // Terminal palette — shades of green (Claude-code/Kiro feel, our green identity).
  const T = { head: '#6ee7b7', cmd: '#34d399', ok: '#10b981', accent: 'var(--nvidia-green)', dim: '#5b7c6a', warn: '#f59e0b', err: '#ef4444' };
  let termMode = 'build';  // toggled with Shift+Tab

  function updateTermPrompt() {
    const p = document.querySelector('.term-prompt');
    if (p) p.innerHTML = `swarm:<span style="color:${T.cmd}">${termMode}</span> ❯`;
  }
  updateTermPrompt();

  async function streamModeToTerminal(promptText, mode) {
    appendTermLine(`<span style="color:${T.head};font-weight:600;">▶ ${mode.toUpperCase()}</span> <span style="color:${T.dim};">${promptText.replace(/</g,'&lt;')}</span>`);
    const outputLine = appendTermLine(``, `#d1fae5`);
    try {
      const response = await fetch('/api/chat/stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...convoHeaders() },
        body: JSON.stringify({ message: promptText, mode, model: modelSelect.value, history: modeHistories[mode] || [] })
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '', streamText = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data: ')) continue;
          try {
            const data = JSON.parse(t.substring(6));
            if (data.type === 'meta') appendTermLine(`  <span style="color:${T.ok};">✔ ${data.keyId || 'routed'}${data.keyName ? ' · ' + data.keyName : ''}</span>`, T.ok);
            else if (data.type === 'chunk') { streamText += data.content; outputLine.innerHTML = safeRenderMarkdown(streamText); terminalBody.scrollTop = terminalBody.scrollHeight; }
            else if (data.type === 'done') appendTermLine(`  <span style="color:${T.ok};">✔ done · ${data.stats ? data.stats.ttftMs + 'ms TTFT · ' + data.stats.tps + ' TPS' : ''}</span>`, T.ok);
            else if (data.error) appendTermLine(`  ✖ ${data.error}`, T.err);
          } catch (e) {}
        }
      }
    } catch (err) { appendTermLine(`  ✖ ${err.message}`, T.err); }
  }

  async function streamMoaToTerminal(promptText) {
    appendTermLine(`<span style="color:${T.head};font-weight:600;">◆ MoA PIPELINE</span> <span style="color:${T.dim};">${promptText.replace(/</g,'&lt;')}</span>`);
    const out = appendTermLine(``, `#d1fae5`);
    let finalText = '';
    try {
      const fastMode = !!(document.getElementById('fast-mode-toggle') && document.getElementById('fast-mode-toggle').checked);
      const response = await fetch('/api/moa/stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...convoHeaders() },
        body: JSON.stringify({ message: promptText, history: [], model: modelSelect.value, speed: fastMode ? 'fast' : 'quality' })
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data: ')) continue;
          try {
            const d = JSON.parse(t.substring(6));
            if (d.type === 'moa_status' && d.message) appendTermLine(`  <span style="color:${T.cmd};">◇ ${d.stage}</span> <span style="color:${T.dim};">${d.message}</span>`);
            else if (d.type === 'moa_plan') appendTermLine(`  <span style="color:${T.ok};">✔ plan · ${d.tasks.length} task(s)</span>`);
            else if (d.type === 'moa_critic_review') appendTermLine(`  <span style="color:${T.cmd};">◈ critic[${d.agent}] → ${d.verdict}</span>`);
            else if (d.type === 'moa_final_chunk') { finalText += d.content; out.innerHTML = safeRenderMarkdown(finalText); terminalBody.scrollTop = terminalBody.scrollHeight; }
            else if (d.type === 'moa_done') { if (!finalText) { finalText = d.finalResult || ''; out.innerHTML = safeRenderMarkdown(finalText); } appendTermLine(`  <span style="color:${T.ok};">✔ complete · ${d.taskCount} agents${d.stats ? ' · ' + d.stats.totalTokens + ' tok' : ''}</span>`); }
            else if (d.type === 'moa_error') appendTermLine(`  ✖ ${d.error}`, T.err);
          } catch (e) {}
        }
      }
    } catch (err) { appendTermLine(`  ✖ ${err.message}`, T.err); }
  }

  async function executeTermCommand(rawInput) {
    const input = rawInput.trim();
    if (!input) return;

    appendTermLine(`<span style="color:${T.accent}; font-weight:600;">swarm:${termMode} ❯</span> ${input.replace(/</g,'&lt;')}`);

    let parts = input.split(' ');
    let mainCmd = parts[0].toLowerCase();
    // Allow both "swarm <cmd>" and bare "<cmd>".
    if (mainCmd === 'swarm') { parts = parts.slice(1); mainCmd = (parts[0] || '').toLowerCase(); }
    const arg = parts.slice(1).join(' ').trim();
    const subCmd = mainCmd; // back-compat alias used below
    const query = arg;

    if (mainCmd === 'clear') {
      terminalBody.innerHTML = `
        <div class="term-line" style="color:var(--nvidia-green); font-weight:600; white-space:pre;">
   ____                    ____          _       ____                          
  / __ \____  ___  ____   / __ \____  __| |___  / __/      ______ __________ __
 / / / / __ \/ _ \/ __ \ / / / / __ \/ _  / _ \/ /_/ | /| / / __ `/ ___/ __ `__ \
/ /_/ / /_/ /  __/ / / // /_/ / /_/ / /_/ /  __/ __/| |/ |/ / /_/ / /  / / / / / /
\____/ .___/\___/_/ /_(_)____/\____/\__,_/\___/_/   |__/|__/\__,_/_/  /_/ /_/ /_/ 
    /_/                                                                            
        </div>
      `;
      return;
    }

    if (mainCmd === 'help') {
      appendTermLine(`<span style="color:${T.head}; font-weight:600;">Swarm CLI — commands (the 'swarm' prefix is optional):</span>`);
      appendTermLine(`  <span style="color:${T.cmd};">run &lt;query&gt;</span>     Fast agentic answer (Simple mode)`);
      appendTermLine(`  <span style="color:${T.cmd};">moa &lt;query&gt;</span>     Full multi-agent MoA pipeline`);
      appendTermLine(`  <span style="color:${T.cmd};">plan &lt;query&gt;</span>    Architect / plan mode`);
      appendTermLine(`  <span style="color:${T.cmd};">build &lt;query&gt;</span>   Fast coder / build mode`);
      appendTermLine(`  <span style="color:${T.cmd};">models</span>          List NIM · OpenRouter · Ollama models`);
      appendTermLine(`  <span style="color:${T.cmd};">status</span>          Tokens · speed · TTFT · credits saved`);
      appendTermLine(`  <span style="color:${T.cmd};">sync</span>            Health-check all API keys`);
      appendTermLine(`  <span style="color:${T.cmd};">memory</span>          Inspect session memory &amp; cached plan`);
      appendTermLine(`  <span style="color:${T.cmd};">clear</span>           Clear the screen`);
      appendTermLine(`  <span style="color:${T.dim};">tip:</span> just type any prompt to run it · <span style="color:${T.cmd};">Shift+Tab</span> toggles plan/build\n`);
      return;
    }

    if (mainCmd === 'status') {
      try {
        const res = await fetch('/api/tokens/stats');
        const data = await res.json();
        if (data.success && data.stats) {
          const s = data.stats;
          appendTermLine(`<span style="color:${T.head}; font-weight:600;">Token &amp; Performance Metrics:</span>`);
          appendTermLine(`  • Total Tokens   : ${s.totalTokens.toLocaleString()}`);
          appendTermLine(`  • Speed          : <span style="color:${T.ok};">${s.lastTps || 0} TPS</span>`);
          appendTermLine(`  • TTFT           : <span style="color:${T.cmd};">${s.lastTtftMs || 0} ms</span>`);
          appendTermLine(`  • Credits Saved  : <span style="color:${T.ok};">$${s.estimatedSavingsUsd.toFixed(2)}</span>`);
          appendTermLine(`  • Requests       : ${s.totalRequests}`);
        }
      } catch (e) { appendTermLine(`✖ ${e.message}`, T.err); }
      return;
    }

    if (mainCmd === 'sync' || mainCmd === 'keys') {
      appendTermLine(`⚡ Ping-testing all API keys across NIM · OpenRouter · Ollama...`, T.cmd);
      try {
        const res = await fetch('/api/keys/health');
        const data = await res.json();
        if (data.success) {
          appendTermLine(`<span style="color:${T.head}; font-weight:600;">Key Health (${data.count} instances):</span>`);
          data.keys.forEach(k => {
            const col = k.status === 'healthy' ? T.ok : T.warn;
            appendTermLine(`  • ${k.id.padEnd(14)} | ${k.name.padEnd(26)} | <span style="color:${col};">${k.status.toUpperCase()}</span> | ${k.latencyMs}ms`);
          });
        }
      } catch (e) { appendTermLine(`✖ ${e.message}`, T.err); }
      return;
    }

    if (mainCmd === 'models') {
      try {
        const res = await fetch('/api/ollama/models');
        const data = await res.json();
        appendTermLine(`<span style="color:${T.head}; font-weight:600;">LLM Providers &amp; Models:</span>`);
        appendTermLine(`  <span style="color:${T.cmd};">[NIM]</span>       nemotron-super-49b · llama-3.1-70b · llama-3.1-8b`);
        appendTermLine(`  <span style="color:${T.cmd};">[OpenRouter]</span> openrouter/auto · deepseek-coder · claude-3.5-sonnet`);
        if (data.success && data.models && data.models.length) {
          appendTermLine(`  <span style="color:${T.cmd};">[Ollama]</span>    ${data.models.map(m => m.name).join(' · ')}`);
        } else {
          appendTermLine(`  <span style="color:${T.dim};">[Ollama]</span>    (offline)`);
        }
      } catch (e) { appendTermLine(`✖ ${e.message}`, T.err); }
      return;
    }

    if (mainCmd === 'memory') {
      try {
        const res = await fetch('/api/memory');
        const data = await res.json();
        if (data.success && data.memory) {
          const m = data.memory;
          appendTermLine(`<span style="color:${T.head}; font-weight:600;">Memory Pipeline:</span>`);
          appendTermLine(`  • Workspace   : ${m.projectContext.workspace}`);
          appendTermLine(`  • Conventions : ${m.projectContext.conventions.join('; ')}`);
          appendTermLine(`  • Tasks       : ${m.taskHistory.length}`);
          appendTermLine(`  • Cached Plan : ${m.lastCachedPlan ? 'Active (' + new Date(m.lastCachedPlan.timestamp).toLocaleTimeString() + ')' : 'None'}`);
        }
      } catch (e) { appendTermLine(`✖ ${e.message}`, T.err); }
      return;
    }

    if (mainCmd === 'moa') {
      if (!arg) { appendTermLine(`Usage: moa <query>`, T.warn); return; }
      await streamMoaToTerminal(arg);
      return;
    }

    if (mainCmd === 'plan' || mainCmd === 'build' || mainCmd === 'run' || mainCmd === 'simple') {
      if (!arg) { appendTermLine(`Usage: ${mainCmd} <query>`, T.warn); return; }
      const mode = mainCmd === 'run' ? 'simple' : mainCmd;
      await streamModeToTerminal(arg, mode);
      return;
    }

    // Type-anything: treat the whole line as a prompt in the current mode (Claude-code feel).
    if (mainCmd && !['help', 'clear'].includes(mainCmd)) {
      await streamModeToTerminal(input, termMode === 'plan' ? 'plan' : 'build');
      return;
    }

    appendTermLine(`Unknown command: '${input.replace(/</g,'&lt;')}'. Type 'help'.`, T.warn);
  }

  if (termInput) {
    termInput.addEventListener('keydown', (e) => {
      // Shift+Tab toggles plan/build in the terminal (like Claude Code).
      if (e.shiftKey && e.key === 'Tab') {
        e.preventDefault();
        termMode = termMode === 'build' ? 'plan' : 'build';
        updateTermPrompt();
        appendTermLine(`<span style="color:${T.dim};">mode → </span><span style="color:${T.cmd};">${termMode}</span>`);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const val = termInput.value;
        termInput.value = '';
        executeTermCommand(val);
      }
    });
  }

  // Event Listeners
  sendBtn.addEventListener('click', () => sendMessage());

  userInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendMessage();
    }
  });

  userInput.addEventListener('input', () => {
    userInput.style.height = 'auto';
    userInput.style.height = Math.min(180, userInput.scrollHeight) + 'px';
  });

  // Quick Prompt Chips
  document.querySelectorAll('.prompt-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      userInput.value = chip.dataset.prompt;
      sendMessage();
    });
  });

  // Initial Load & Interval Polling
  loadOllamaModels();
  loadKeysStatus();
  initSession().then(() => { updateMemoryAndTokenStats(); initWorkspace(); });
  updateCacheAndSessionStats();
  setInterval(updateMemoryAndTokenStats, 4000);
  setInterval(updateCacheAndSessionStats, 10000);
  setInterval(updateProviderStatus, 15000);
  updateSwitchStatus();
  setInterval(updateSwitchStatus, 8000);
});

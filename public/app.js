// ─── Swarm IDE — entry ───────────────────────────────────────────────────────
// Boots the workbench: layout, account, projects, chat, Claude Code, terminal, usage,
// keys and resource settings (the settings panel talks to '/api/settings',
// '/api/settings/preset' and '/api/settings/reset' — see js/settings.js).

import { api, state, on, emit } from './js/api.js';
import { $, storage } from './js/ui.js';
import { initLayout, setPage } from './js/layout.js';
import { loadAuth } from './js/auth.js';
import { initWorkspace, loadProjects, loadChats, ensureGlobalSession } from './js/workspace.js';
import { initExplorer, loadTree } from './js/explorer.js';
import { initChat, loadModels } from './js/chat.js';
import { initClaude, loadClaude } from './js/claude.js';
import { initAgents, loadAgents } from './js/agents.js';
import { initSettingsPage } from './js/settings-page.js';
import { initTerminal } from './js/terminal.js';
import { initUsage } from './js/usage.js';
import { initKeys } from './js/keys.js';
import { initSettings, openSettings } from './js/settings.js';
import { loadPrefs } from './js/prefs.js';
import { initExtensions, loadExtensions } from './js/extensions.js';

let runtimeTimer = null;

async function pollRuntime() {
  if (document.hidden) return;
  try {
    const r = await api('/api/runtime');
    const s = r.state || {};
    const c = r.concurrency || {};
    const bits = [];
    if (s.lowPowerMode) bits.push('Low Power Mode');
    if (s.pressure && s.pressure !== 'normal') bits.push(`memory ${s.pressure}`);
    if (s.thermal && s.thermal !== 'nominal') bits.push(`thermal ${s.thermal}`);
    if (s.load === 'saturated') bits.push('CPU saturated');
    $('#sb-mac-text').textContent = bits.length ? bits.join(' · ') : `${Math.round(s.freePercent || 0)}% memory free`;
    $('#sb-mac').title = [
      `Apple Silicon governor — ${s.appleSilicon ? `${s.cores ? `${s.cores.performance}P + ${s.cores.efficiency}E cores` : 'Apple Silicon'}` : s.platform || 'not a Mac'}`,
      `Memory: ${Math.round(s.freePercent || 0)}% free, ${(s.availableGb || 0).toFixed(1)} GB available, pressure ${s.pressure}`,
      `Thermal: ${s.thermal} · Power: ${s.powerSource}${s.lowPowerMode ? ' · Low Power Mode' : ''}`,
      `Local generation: ${c.local ? 'allowed' : 'paused — routed to hosted providers'} · background workers ${c.background}`,
      'Helper processes run on the efficiency cores; reading your code uses as many threads as the resource preset allows.',
    ].join('\n');
  } catch (e) { $('#sb-mac-text').textContent = 'governor offline'; }
}

async function boot() {
  initWorkspace();
  initExplorer();
  initAgents();
  initChat();
  initClaude();
  initTerminal();
  initUsage();
  initKeys();
  initSettings();
  initSettingsPage();
  initExtensions();
  initLayout();
  $('#sb-mac').addEventListener('click', openSettings);

  await loadAuth();
  if (state.auth.requireLogin && !state.auth.user) return;   // the sign-in screen is showing
  // Preferences say which theme; an installed extension may provide it.
  await Promise.all([loadPrefs(), loadExtensions()]);

  // The agent list asks each installed CLI for its version and models, which can take a
  // few seconds; the picker fills in when it arrives rather than holding up the page.
  loadAgents();
  await Promise.all([loadProjects(), ensureGlobalSession(), loadModels(), loadClaude()]);
  state.agentSessionId = storage.get('agentSession', null);
  await Promise.all([loadChats({ select: true }), loadTree()]);
  if (storage.get('panelOpen', false)) emit('toggle-terminal', true);

  pollRuntime();
  runtimeTimer = setInterval(pollRuntime, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollRuntime(); });
  on('auth-changed', () => { loadAgents(); });
  // Hooks for the desktop app's menus (File → Open Folder…, Account → Connect a Phone…).
  window.swarmDesktop = {
    newConversation: () => emit('new-conversation'),
    openFolder: () => emit('open-folder'),
    page: (p) => setPage(p),
    extensions: () => setPage('extensions'),
    settings: (section) => setPage('settings', { section }),
  };
  window.__swarmReady = true;
}

boot().catch((e) => {
  console.error('Swarm IDE failed to start', e);
  document.body.append(Object.assign(document.createElement('pre'), { textContent: `Failed to start: ${e.message}`, style: 'position:fixed;bottom:40px;left:12px;color:#e05252' }));
});

export { runtimeTimer };

// ─── Settings ────────────────────────────────────────────────────────────────
// Everything that configures Swarm, in one page: API keys, Claude accounts, coding
// agents, skills, tools, resources and the Swarm account. Before, these were spread
// over a Keys tab, the Claude Code side panel, a sliders icon and the account menu.

import { api, state, on } from './api.js';
import { $, h, icon, toast, confirmDialog, promptDialog, storage } from './ui.js';
import { openToolView, setPage } from './layout.js';
import { paintKeys } from './keys.js';
import { renderAccounts, loadAccounts } from './claude.js';
import { loadAgents } from './agents.js';
import { openSettings } from './settings.js';
import { signIn, createAccount, signOut, changePassword } from './auth.js';
import { whenDesktop } from './desktop.js';

const SECTIONS = [
  ['keys', 'API keys', 'key', 'Keys for hosted models. Several keys per provider take turns.'],
  ['claude', 'Claude accounts', 'bot', null],
  ['agents', 'Coding agents', 'code', 'Agents work in your project folder. Pick one in the composer; switch at any time and the next one picks up the conversation.'],
  ['skills', 'Skills', 'layers', 'Instructions a model or agent follows, in the SKILL.md format Claude Code and other agents use.'],
  ['tools', 'Tools', 'wrench', 'Other apps you use next to your agents, opened inside Swarm. Open Design, a database admin page, your docs.'],
  ['phone', 'Phone', 'globe', 'Send tasks to this computer from your phone, with the Swarm Dispatch app or any phone browser on the same network.'],
  ['resources', 'Resources', 'gauge', 'How much of this computer Swarm may use.'],
  ['account', 'Swarm account', 'user', 'Optional. Signed in, the API keys you save are encrypted with your password.'],
];

let section = storage.get('settingsSection', 'keys');

export function renderSettings(want) {
  if (want && SECTIONS.some((s) => s[0] === want)) section = want;
  storage.set('settingsSection', section);
  const meta = SECTIONS.find((s) => s[0] === section) || SECTIONS[0];
  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Settings sections' }, SECTIONS.map(([id, label, ic]) => {
    const b = h('button', { class: `nav-item ${id === section ? 'on' : ''}` }, icon(ic), h('span', { class: 't' }, label));
    b.addEventListener('click', () => renderSettings(id));
    return b;
  }));
  const host = h('div', { class: 'settings-body' });
  const actions = h('div', { class: 'head-actions' });
  $('#view-settings').replaceChildren(h('div', { class: 'settings-page' }, nav,
    h('div', { class: 'page' }, h('div', { class: 'page-inner narrow' },
      h('div', { class: 'page-head' }, h('h2', {}, meta[1]), h('span', { class: 'grow' }), actions),
      meta[3] ? h('p', { class: 'section-desc' }, meta[3]) : null,
      host))));
  const render = { keys: renderKeys, claude: renderClaude, agents: renderAgents, skills: renderSkills, tools: renderTools, phone: renderPhone, resources: renderResources, account: renderAccount }[section];
  render(host, actions);
}

// ── Sections ─────────────────────────────────────────────────────────────────
function renderKeys(host, actions) {
  host.append(h('div', { id: 'view-keys' }));
  paintKeys(actions);
}

async function renderClaude(host) {
  host.append(h('p', { class: 'hint' }, 'Loading Claude accounts…'));
  await loadAccounts();
  renderAccounts(host);
}

async function renderAgents(host, actions) {
  const refresh = h('button', { class: 'btn sm', title: 'Look again for agents installed since Swarm started' }, icon('refresh', 'sm'), 'Detect again');
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    await api('/api/agents?refresh=1').catch(() => {});
    await loadAgents();
    renderSettings('agents');
  });
  actions.append(refresh);
  const list = await loadAgents();
  const card = (a) => h('div', { class: 'card agent-card' },
    h('div', { class: 'card-head' },
      icon('bot', 'lg'),
      h('div', { class: 'grow' },
        h('h3', {}, a.name, ' ', a.installed ? h('span', { class: `badge ${a.ready ? 'good' : 'warn'}` }, a.ready ? (a.version ? `ready · ${a.version}` : 'ready') : 'needs setup') : h('span', { class: 'badge' }, 'not installed')),
        h('div', { class: 'sub', style: { marginBottom: 0 } },
          a.resume === 'native' ? 'Keeps its own session between turns.' : 'Is given the conversation at the start of each turn.',
          a.models && a.models.length ? ` ${a.models.length} model${a.models.length === 1 ? '' : 's'} available.` : '',
          a.custom && a.command ? ` Runs ${a.command}.` : '')),
      a.site ? h('a', { class: 'btn sm ghost', href: a.site, target: '_blank', rel: 'noopener' }, 'Website', icon('external', 'sm')) : null,
      a.custom ? h('button', { class: 'icon-btn', title: `Remove ${a.name}`, onclick: async () => {
        if (!(await confirmDialog('Remove agent?', `${a.name} leaves the picker. Conversations it took part in stay.`, { confirm: 'Remove', danger: true }))) return;
        await api(`/api/agents/custom/${a.id}`, { method: 'DELETE' });
        await loadAgents();
        renderSettings('agents');
      } }, icon('trash')) : null),
    a.note ? h('p', { class: 'hint', style: { margin: '8px 0 0' } }, a.note) : null);

  const name = h('input', { class: 'field', placeholder: 'Aider' });
  const command = h('input', { class: 'field', placeholder: 'aider', spellcheck: 'false' });
  const args = h('input', { class: 'field mono', value: '--yes-always --message {prompt}', spellcheck: 'false' });
  const add = h('form', { class: 'card form-card' },
    h('h3', {}, 'Add an agent'),
    h('p', { class: 'sub' }, 'Any command-line agent that takes a task and works in the current folder. Arguments can use {prompt}, {cwd} and {model}.'),
    h('div', { class: 'form-grid' },
      h('label', {}, h('span', { class: 'label' }, 'Name'), name),
      h('label', {}, h('span', { class: 'label' }, 'Command'), command),
      h('label', { class: 'span-2' }, h('span', { class: 'label' }, 'Arguments'), args)),
    h('div', { class: 'row-actions' }, h('button', { class: 'btn primary', type: 'submit' }, icon('plus', 'sm'), 'Add agent')));
  add.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/agents/custom', { method: 'POST', body: { name: name.value, command: command.value, args: args.value } });
      toast(`${name.value} added to the picker.`, 'good');
      await loadAgents();
      renderSettings('agents');
    } catch (err) { toast(err.message, 'crit'); }
  });
  host.append(h('div', { class: 'stack' }, list.map(card)), add);
}

async function renderSkills(host, actions) {
  const q = state.projectId ? `?projectId=${encodeURIComponent(state.projectId)}` : '';
  let d = { skills: [], folders: [] };
  try { d = await api(`/api/skills${q}`); } catch (e) { toast(e.message, 'crit'); }
  const addFolder = h('button', { class: 'btn sm' }, icon('folder-plus', 'sm'), 'Add a folder');
  addFolder.addEventListener('click', async () => {
    let folder = null;
    try { folder = (await api('/api/system/pick-folder', { method: 'POST', body: {} })).folderPath; } catch (e) { /* not a Mac, or cancelled */ }
    if (!folder) folder = await promptDialog('Add a folder of skills', { label: 'Folder', placeholder: '/Users/you/skills', confirm: 'Add', hint: 'A folder with SKILL.md files, or subfolders that each have one (a cloned skills repo works).' });
    if (!folder) return;
    try {
      const r = await api('/api/skills/folders', { method: 'POST', body: { folder } });
      toast(`${r.found.length} skill${r.found.length === 1 ? '' : 's'} found.`, 'good');
      renderSettings('skills');
    } catch (e) { toast(e.message, 'crit'); }
  });
  actions.append(addFolder);

  const groups = {};
  for (const s of d.skills) (groups[s.source] = groups[s.source] || []).push(s);
  const rows = Object.entries(groups).map(([source, list]) => h('div', { class: 'card' },
    h('h3', {}, source, h('span', { class: 'muted' }, ` · ${list.length}`)),
    h('div', { class: 'stack tight' }, list.map((s) => h('div', { class: 'list-row' },
      icon('layers', 'sm'),
      h('span', { class: 't' }, h('b', {}, s.name), h('span', { class: 'sub' }, s.description || s.path)),
      s.source === 'Swarm' ? h('button', { class: 'icon-btn sm', title: `Delete ${s.name}`, onclick: async () => {
        if (!(await confirmDialog('Delete skill?', `"${s.name}" will be deleted.`, { confirm: 'Delete', danger: true }))) return;
        await api(`/api/skills/${s.id}`, { method: 'DELETE' });
        renderSettings('skills');
      } }, icon('trash', 'sm')) : null)))));

  const folders = d.folders.length ? h('div', { class: 'card' }, h('h3', {}, 'Folders you added'),
    h('div', { class: 'stack tight' }, d.folders.map((f) => h('div', { class: 'list-row' }, icon('files', 'sm'), h('span', { class: 't mono' }, f),
      h('button', { class: 'icon-btn sm', title: 'Stop using this folder', onclick: async () => { await api('/api/skills/folders', { method: 'DELETE', body: { folder: f } }); renderSettings('skills'); } }, icon('x', 'sm')))))) : null;

  const name = h('input', { class: 'field', placeholder: 'Code review' });
  const desc = h('input', { class: 'field', placeholder: 'Review a diff for bugs before it is merged' });
  const body = h('textarea', { class: 'field', rows: 6, placeholder: 'Look for off-by-one errors, unchecked errors and missing tests. List findings by severity…' });
  const create = h('form', { class: 'card form-card' },
    h('h3', {}, 'Create a skill'),
    h('div', { class: 'form-grid' },
      h('label', {}, h('span', { class: 'label' }, 'Name'), name),
      h('label', {}, h('span', { class: 'label' }, 'When to use it'), desc),
      h('label', { class: 'span-2' }, h('span', { class: 'label' }, 'Instructions'), body)),
    h('div', { class: 'row-actions' }, h('button', { class: 'btn primary', type: 'submit' }, icon('plus', 'sm'), 'Create skill')));
  create.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/skills', { method: 'POST', body: { name: name.value, description: desc.value, body: body.value } });
      toast('Skill created. Turn it on from Skills in the composer.', 'good');
      renderSettings('skills');
    } catch (err) { toast(err.message, 'crit'); }
  });

  host.append(...[
    d.skills.length ? h('div', { class: 'stack' }, rows) : h('div', { class: 'card' }, h('p', { class: 'sub', style: { margin: 0 } }, 'No skills found yet. Skills in ~/.claude/skills and in a project\'s .claude/skills folder appear here by themselves.')),
    folders, create].filter(Boolean));
}

async function renderTools(host) {
  let d = { tools: [], suggestions: [] };
  try { d = await api('/api/tools'); } catch (e) { toast(e.message, 'crit'); }
  const name = h('input', { class: 'field', placeholder: 'Open Design' });
  const url = h('input', { class: 'field mono', placeholder: 'http://localhost:5173', spellcheck: 'false' });
  const command = h('input', { class: 'field mono', placeholder: 'pnpm (optional)', spellcheck: 'false' });
  const args = h('input', { class: 'field mono', placeholder: 'dev (optional)', spellcheck: 'false' });
  const cwd = h('input', { class: 'field mono', placeholder: '/Users/you/code/open-design (needed with a command)', spellcheck: 'false' });

  const toolCard = (t) => h('div', { class: 'card tool-card' },
    h('div', { class: 'card-head' },
      h('span', { class: `dot ${t.up ? 'good' : ''}`, style: { marginTop: '6px' } }),
      h('div', { class: 'grow' }, h('h3', {}, t.name), h('div', { class: 'sub mono', style: { marginBottom: 0 } }, t.url, t.up ? '' : ' · not running')),
      h('button', { class: 'btn sm primary', disabled: !t.up || undefined, onclick: () => openTool(t) }, icon('external', 'sm'), 'Open'),
      t.command ? h('button', { class: 'btn sm', onclick: async (e) => {
        e.currentTarget.disabled = true;
        try {
          const r = t.startedHere || t.up ? await api(`/api/tools/${t.id}/stop`, { method: 'POST', body: {} }) : await api(`/api/tools/${t.id}/start`, { method: 'POST', body: {} });
          if (r.up) toast(`${t.name} is running.`, 'good');
          else if (r.exited) toast(`${t.name} stopped right after starting. Its log: ${r.log}`, 'crit', 9000);
        } catch (err) { toast(err.message, 'crit'); }
        renderSettings('tools');
      } }, t.startedHere ? 'Stop' : t.up ? 'Stop' : 'Start') : null,
      h('button', { class: 'icon-btn', title: `Remove ${t.name}`, onclick: async () => {
        if (!(await confirmDialog('Remove tool?', `${t.name} leaves the list.${t.startedHere ? ' Swarm stops it too.' : ''}`, { confirm: 'Remove', danger: true }))) return;
        await api(`/api/tools/${t.id}`, { method: 'DELETE' });
        renderSettings('tools');
      } }, icon('trash'))));

  const suggestions = d.suggestions.filter((s) => !d.tools.some((t) => t.name === s.name)).map((s) => h('div', { class: 'card suggest' },
    h('div', { class: 'card-head' }, icon('wrench', 'lg'), h('div', { class: 'grow' }, h('h3', {}, s.name), h('div', { class: 'sub', style: { marginBottom: 0 } }, s.note)),
      h('a', { class: 'btn sm ghost', href: s.site, target: '_blank', rel: 'noopener' }, 'Website', icon('external', 'sm')),
      h('button', { class: 'btn sm', onclick: () => { name.value = s.name; url.focus(); } }, 'Add'))));

  const form = h('form', { class: 'card form-card' },
    h('h3', {}, 'Add a tool'),
    h('p', { class: 'sub' }, 'Its address, and optionally the command that starts it, so Swarm can start and stop it for you. The command runs directly, without a shell.'),
    h('div', { class: 'form-grid' },
      h('label', {}, h('span', { class: 'label' }, 'Name'), name),
      h('label', {}, h('span', { class: 'label' }, 'Address'), url),
      h('label', {}, h('span', { class: 'label' }, 'Start command'), command),
      h('label', {}, h('span', { class: 'label' }, 'Arguments'), args),
      h('label', { class: 'span-2' }, h('span', { class: 'label' }, 'Folder it runs in'), cwd)),
    h('div', { class: 'row-actions' }, h('button', { class: 'btn primary', type: 'submit' }, icon('plus', 'sm'), 'Add tool')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/tools', { method: 'POST', body: { name: name.value, url: url.value, command: command.value, args: args.value, cwd: cwd.value } });
      toast(`${name.value} added.`, 'good');
      renderSettings('tools');
    } catch (err) { toast(err.message, 'crit'); }
  });
  host.append(...[
    d.tools.length ? h('div', { class: 'stack' }, d.tools.map(toolCard)) : null,
    suggestions.length ? h('div', { class: 'stack' }, suggestions) : null,
    form].filter(Boolean));
}

/** Open a tool: inside Swarm beside the conversation when it is local, else in the browser. */
export function openTool(t) {
  if (!t.local) { window.open(t.url, '_blank', 'noopener'); return; }
  openToolView(() => {
    const frame = h('iframe', { class: 'tool-frame', src: t.url, title: t.name, referrerpolicy: 'no-referrer' });
    return h('div', { class: 'tool-view' },
      h('div', { class: 'editor-bar' }, icon('wrench', 'sm'), h('span', { class: 'path' }, `${t.name} · ${t.url}`),
        h('button', { class: 'btn sm', onclick: () => { frame.src = t.url; } }, icon('refresh', 'sm'), 'Reload'),
        h('a', { class: 'btn sm', href: t.url, target: '_blank', rel: 'noopener' }, icon('external', 'sm'), 'Open in browser'),
        h('button', { class: 'btn sm', onclick: () => setPage('chat') }, icon('x', 'sm'), 'Close')),
      frame);
  });
}

async function renderPhone(host) {
  const api = await whenDesktop();
  if (!api) {
    host.append(h('div', { class: 'card' },
      h('h3', {}, 'Phone access is set up in the desktop app'),
      h('p', { class: 'sub', style: { marginBottom: 0 } }, 'In Swarm IDE for Mac or Windows, turn it on here and scan the code with your phone. Running from source? Start the server with npm run dev:lan, then open this computer\'s address followed by /mobile/ on your phone.')));
    return;
  }
  const st = await api.phone_status();
  const toggle = h('input', { type: 'checkbox', checked: st.enabled || undefined, disabled: st.external || undefined });
  toggle.addEventListener('change', async () => {
    toggle.disabled = true;
    toast(toggle.checked ? 'Restarting the server so phones can reach it…' : 'Restarting the server for this computer only…');
    await api.set_phone_access(toggle.checked);
  });
  const rows = [
    h('label', { class: 'switch' }, toggle, h('span', { class: 'track' }), 'Let phones on this network connect'),
    h('p', { class: 'hint' }, st.external ? 'This window uses a server started elsewhere. Start that one with npm run dev:lan to let phones reach it.'
      : 'Turning this on or off restarts the server, which ends open terminals and running agent turns.'),
  ];
  host.append(h('div', { class: 'card' }, rows));
  if (!st.enabled) return;
  const addr = st.addresses[0];
  const qr = h('div', { class: 'qr', 'aria-label': `QR code for ${addr || 'this computer'}` });
  if (st.qr) qr.innerHTML = st.qr;   // SVG made on this computer by the app, from the address above
  host.append(h('div', { class: 'card phone-card' },
    addr ? qr : null,
    h('div', { class: 'grow' },
      h('span', { class: 'label' }, 'Address'),
      h('div', { class: 'phone-addr mono' }, addr || 'No network address found. Is this computer on Wi-Fi or Ethernet?'),
      addr ? h('button', { class: 'btn sm', onclick: () => navigator.clipboard.writeText(addr).then(() => toast('Address copied', 'good')) }, icon('copy', 'sm'), 'Copy address') : null,
      st.addresses.length > 1 ? h('p', { class: 'hint' }, `Also reachable at ${st.addresses.slice(1).join(', ')}`) : null,
      h('ol', { class: 'steps' },
        h('li', {}, 'Get the app. Android: Swarm Dispatch, the .apk on the latest release. iPhone: open the address in Safari, then Share → Add to Home Screen.'),
        h('li', {}, 'In the app, scan this code or type the address.'),
        h('li', {}, 'Sign in with your Swarm account.')),
      !state.auth.hasUsers ? h('div', { class: 'notice warn', style: { margin: '10px 0 0' } }, icon('alert'), h('div', { class: 'grow' }, 'Phones have to sign in, and there is no account yet.'),
        h('button', { class: 'btn sm', onclick: createAccount }, 'Create account')) : null,
      st.firewallHelp ? h('p', { class: 'hint' }, st.firewallHelp) : null)));
}

function renderResources(host) {
  host.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, icon('cpu', 'lg'), h('div', { class: 'grow' },
      h('h3', {}, 'Memory, cores and local models'),
      h('p', { class: 'sub', style: { marginBottom: 0 } }, 'Presets for battery, balance or speed, and every limit behind them: Node\'s memory ceiling, how many requests run at once, when local models give way to hosted ones. On a Mac, helper processes run on the efficiency cores, and the preset sets how many cores reading your code may use.')),
    h('button', { class: 'btn', id: 'btn-settings', onclick: openSettings }, icon('sliders', 'sm'), 'Open resource settings'))));
}

function renderAccount(host) {
  const u = state.auth.user;
  host.append(h('div', { class: 'card' },
    u ? h('div', { class: 'card-head' }, h('span', { class: 'avatar lg' }, u.username.slice(0, 1)), h('div', { class: 'grow' }, h('h3', {}, u.username), h('div', { class: 'sub', style: { marginBottom: 0 } }, 'Your API keys are stored encrypted with your password and load when you sign in.')),
      h('button', { class: 'btn sm', onclick: changePassword }, icon('lock', 'sm'), 'Change password'),
      h('button', { class: 'btn sm danger', onclick: signOut }, icon('logout', 'sm'), 'Sign out'))
      : h('div', {},
        h('p', { class: 'sub' }, 'You do not need an account: keys you add are saved in this computer\'s .env file. An account encrypts them with your password, and is required for phones on your network.'),
        h('div', { class: 'row-actions', style: { justifyContent: 'flex-start' } },
          state.auth.canRegister ? h('button', { class: 'btn primary', onclick: createAccount }, icon('plus', 'sm'), 'Create an account') : null,
          state.auth.hasUsers ? h('button', { class: 'btn', onclick: signIn }, icon('user', 'sm'), 'Sign in') : null))));
}

export function initSettingsPage() {
  on('page-settings', ({ section: s } = {}) => renderSettings(s));
  on('auth-changed', () => { if (!$('#view-settings').hidden) renderSettings(); });
  $('#btn-account').addEventListener('click', () => setPage('settings', { section: 'account' }));
}

export const currentSettingsSection = () => section;

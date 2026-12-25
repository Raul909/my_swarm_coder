// ─── Settings ────────────────────────────────────────────────────────────────
// Everything that configures Swarm, in one page: appearance, the editor, API keys,
// Claude accounts, coding agents, skills, tools, resources and the Swarm account. Before,
// these were spread over a Keys tab, the Claude Code side panel, a sliders icon and the
// account menu. The search box above the sections finds a setting by what it is called.

import { api, state, on } from './api.js';
import { $, h, icon, toast, confirmDialog, storage, copyText, fmtAgo } from './ui.js';
import { openToolView, setPage } from './layout.js';
import { paintKeys } from './keys.js';
import { chooseFolder } from './folders.js';
import { renderAccounts, loadAccounts } from './claude.js';
import { loadAgents, agentCatalog, selectAgent, setUpAgent, signInAgent } from './agents.js';
import { openSettings } from './settings.js';
import { signIn, createAccount, signOut, changePassword } from './auth.js';
import { whenDesktop } from './desktop.js';
import { getPrefs, setPrefs, resetPrefs, EDITOR_FONTS, fontInstalled } from './prefs.js';
import { allThemes, currentThemeDef, tokens, systemIsLight } from './themes.js';
import { chooseTheme } from './layout.js';

const SECTIONS = [
  ['appearance', 'Appearance', 'palette', 'The color theme and text size. Changes apply at once, on every window and the desktop app.'],
  ['editor', 'Editor & files', 'code', 'How the file editor, the terminal and the file explorer behave.'],
  ['keys', 'API keys', 'key', 'Keys for hosted models. Several keys per provider take turns.'],
  ['claude', 'Claude accounts', 'bot', null],
  ['agents', 'Coding agents', 'code', 'Agents work in your project folder. Pick one in the composer; switch at any time and the next one picks up the conversation.'],
  ['skills', 'Skills', 'layers', 'Instructions a model or agent follows, in the SKILL.md format Claude Code and other agents use.'],
  ['tools', 'Tools', 'wrench', 'Other apps you use next to your agents, opened inside Swarm. Open Design, a database admin page, your docs.'],
  ['phone', 'Phone', 'globe', 'Send tasks to this computer from your phone, with the Swarm Dispatch app or any phone browser on the same network.'],
  ['resources', 'Resources', 'gauge', 'How much of this computer Swarm may use.'],
  ['account', 'Swarm account', 'user', 'Optional. Signed in, the API keys you save are encrypted with your password.'],
];

// Words each section answers to in the settings search.
const KEYWORDS = {
  appearance: 'theme color colour dark light mode system appearance text size font chat motion animation solarized contrast',
  editor: 'editor font size tab spaces indent wrap line numbers active line auto save autosave terminal cursor blink explorer files folders hidden dotfiles node_modules generated sizes details',
  keys: 'api keys provider groq nvidia nim openai gemini openrouter mistral deepseek anthropic',
  claude: 'claude accounts login subscription usage limit',
  agents: 'agents coding opencode codex gemini cli custom command',
  skills: 'skills skill.md instructions prompts',
  tools: 'tools apps open design address url storybook jupyter prisma',
  phone: 'phone mobile qr android iphone dispatch network',
  resources: 'resources memory cpu battery preset performance threads ollama local models heap',
  account: 'account sign in sign out password encrypt',
};

let paintAgents = () => {};   // the agent cards, while that section is open
let section = storage.get('settingsSection', 'appearance');
let query = '';

export function renderSettings(want) {
  if (want && SECTIONS.some((s) => s[0] === want)) section = want;
  storage.set('settingsSection', section);
  const meta = SECTIONS.find((s) => s[0] === section) || SECTIONS[0];
  const matches = (id, label) => !query || `${label} ${KEYWORDS[id] || ''}`.toLowerCase().includes(query.toLowerCase());
  const navButtons = SECTIONS.map(([id, label, ic]) => {
    const b = h('button', { class: `nav-item ${id === section ? 'on' : ''}`, hidden: !matches(id, label) }, icon(ic), h('span', { class: 't' }, label));
    b.dataset.section = id;
    b.addEventListener('click', () => renderSettings(id));
    return b;
  });
  const search = h('input', { class: 'field settings-search', type: 'search', placeholder: 'Search settings', value: query, 'aria-label': 'Search settings', spellcheck: 'false' });
  const none = h('p', { class: 'sp-empty', hidden: navButtons.some((b) => !b.hidden) }, 'No setting by that name.');
  search.addEventListener('input', () => {
    query = search.value.trim();
    for (const b of navButtons) b.hidden = !matches(b.dataset.section, b.textContent);
    none.hidden = navButtons.some((b) => !b.hidden);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const first = navButtons.find((b) => !b.hidden); if (first) renderSettings(first.dataset.section); }
    if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; search.dispatchEvent(new Event('input')); }
  });
  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Settings sections' }, search, navButtons, none);
  const host = h('div', { class: 'settings-body' });
  const actions = h('div', { class: 'head-actions' });
  $('#view-settings').replaceChildren(h('div', { class: 'settings-page' }, nav,
    h('div', { class: 'page' }, h('div', { class: 'page-inner narrow' },
      h('div', { class: 'page-head' }, h('h2', {}, meta[1]), h('span', { class: 'grow' }), actions),
      meta[3] ? h('p', { class: 'section-desc' }, meta[3]) : null,
      host))));
  const render = { appearance: renderAppearance, editor: renderEditor, keys: renderKeys, claude: renderClaude, agents: renderAgents, skills: renderSkills, tools: renderTools, phone: renderPhone, resources: renderResources, account: renderAccount }[section];
  render(host, actions);
}

// ── Controls ─────────────────────────────────────────────────────────────────
/** One setting: its name and help on the left, the control on the right. */
function row(name, help, control) {
  return h('div', { class: 'setting-row' },
    h('div', {}, h('div', { class: 'setting-name' }, name), help ? h('div', { class: 'setting-help' }, help) : null),
    h('div', { class: 'setting-control' }, control));
}

function toggle(group, key, label = '') {
  const input = h('input', { type: 'checkbox', checked: getPrefs()[group][key] || undefined, 'aria-label': label || key });
  input.addEventListener('change', () => setPrefs({ [group]: { [key]: input.checked } }));
  return h('label', { class: 'switch' }, input, h('span', { class: 'track' }));
}

function select(group, key, options, label) {
  const cur = getPrefs()[group][key];
  const el = h('select', { class: 'field', 'aria-label': label },
    options.map(([v, text]) => h('option', { value: String(v), selected: v === cur || undefined }, text)));
  el.addEventListener('change', () => {
    const opt = options.find(([v]) => String(v) === el.value);
    setPrefs({ [group]: { [key]: opt ? opt[0] : el.value } });
  });
  return el;
}

function segmented(group, key, options, label) {
  const cur = getPrefs()[group][key];
  const wrap = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label });
  for (const [v, text] of options) {
    const b = h('button', { type: 'button', class: v === cur ? 'on' : '', role: 'radio', 'aria-checked': String(v === cur) }, text);
    b.addEventListener('click', () => {
      setPrefs({ [group]: { [key]: v } });
      for (const x of wrap.children) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', String(x === b)); }
    });
    wrap.append(b);
  }
  return wrap;
}

function resetButton(actions, groups, label) {
  actions.append(h('button', { class: 'btn sm ghost', title: `Put ${label} back to how Swarm comes`, onclick: async () => {
    for (const g of groups) await resetPrefs(g);
    renderSettings();
    toast(`${label[0].toUpperCase()}${label.slice(1)} reset.`, 'good');
  } }, icon('refresh', 'sm'), 'Reset'));
}

// ── Appearance ───────────────────────────────────────────────────────────────
/** A small picture of the workbench in a theme's colors. */
export function themePreview(t) {
  const v = tokens(t);
  const line = (w, color) => h('i', { style: { width: `${w}%`, background: color } });
  return h('div', { class: 'theme-preview', style: { background: v['--bg'], borderColor: v['--border-2'] }, 'aria-hidden': 'true' },
    h('div', { class: 'tp-side', style: { background: v['--surface-1'], borderColor: v['--border'] } },
      h('i', { style: { background: v['--accent'] } }), line(70, v['--text-3']), line(55, v['--text-3']), line(62, v['--text-3'])),
    h('div', { class: 'tp-code' },
      h('div', {}, line(18, v['--syn-keyword']), line(30, v['--syn-function']), line(14, v['--syn-operator'])),
      h('div', {}, line(10, 'transparent'), line(22, v['--syn-property']), line(34, v['--syn-string'])),
      h('div', {}, line(10, 'transparent'), line(16, v['--syn-number']), line(28, v['--syn-type'])),
      h('div', {}, line(46, v['--syn-comment'])),
      h('div', { class: 'tp-btn', style: { background: v['--accent'] } })));
}

function renderAppearance(host, actions) {
  resetButton(actions, ['appearance'], 'appearance');
  const a = getPrefs().appearance;
  const shown = currentThemeDef();
  const themes = allThemes();

  const slotSelect = (key, type, label) => {
    const el = h('select', { class: 'field', 'aria-label': label },
      themes.filter((t) => (t.type === 'light') === (type === 'light')).map((t) => h('option', { value: t.id, selected: t.id === a[key] || undefined }, t.label)));
    el.addEventListener('change', () => { setPrefs({ appearance: { [key]: el.value } }); renderSettings('appearance'); });
    return el;
  };
  const follow = h('input', { type: 'checkbox', checked: a.followSystem || undefined, 'aria-label': 'Match the system' });
  follow.addEventListener('change', () => { setPrefs({ appearance: { followSystem: follow.checked, theme: shown.id } }); renderSettings('appearance'); });

  const card = (t) => {
    const on = t.id === shown.id;
    const slot = a.followSystem && (t.id === a.lightTheme || t.id === a.darkTheme) ? (t.type === 'light' ? 'When light' : 'When dark') : null;
    const b = h('button', { class: `theme-card ${on ? 'on' : ''}`, type: 'button', 'aria-pressed': String(on), title: `Use ${t.label}` },
      themePreview(t),
      h('span', { class: 'tc-name' }, t.label, on ? icon('check', 'sm') : null),
      h('span', { class: 'tc-sub' }, `${t.type === 'light' ? 'Light' : 'Dark'} · ${t.source || 'Built in'}${slot && !on ? ` · ${slot}` : ''}`));
    b.addEventListener('click', () => { chooseTheme(t.id); renderSettings('appearance'); });
    return b;
  };
  const group = (type) => {
    const list = themes.filter((t) => (t.type === 'light') === (type === 'light'));
    return list.length ? [h('h4', { class: 'theme-group' }, type === 'light' ? 'Light themes' : 'Dark themes'), h('div', { class: 'theme-grid' }, list.map(card))] : [];
  };

  host.append(
    h('div', { class: 'card form-card' },
      h('h3', {}, 'Color theme'),
      h('p', { class: 'sub' }, `Showing ${shown.label}. Click a theme to use it.`),
      row('Match the system', `Use one theme while ${navigator.platform.includes('Mac') ? 'macOS' : 'the system'} is in light mode and another in dark mode. It is in ${systemIsLight() ? 'light' : 'dark'} mode now.`,
        h('label', { class: 'switch' }, follow, h('span', { class: 'track' }))),
      a.followSystem ? row('Light mode theme', null, slotSelect('lightTheme', 'light', 'Theme in light mode')) : null,
      a.followSystem ? row('Dark mode theme', null, slotSelect('darkTheme', 'dark', 'Theme in dark mode')) : null,
      ...group('dark'), ...group('light'),
      h('div', { class: 'row-actions', style: { justifyContent: 'space-between', alignItems: 'center' } },
        h('span', { class: 'hint' }, 'Themes you install from Extensions appear here too, including VS Code color themes.'),
        h('button', { class: 'btn sm', onclick: () => setPage('extensions', { section: 'themes' }) }, icon('puzzle', 'sm'), 'Get more themes'))),
    h('div', { class: 'card form-card' },
      h('h3', {}, 'Text and motion'),
      row('Conversation text size', 'Messages and answers in the conversation. The editor and terminal have their own size under Editor & files.',
        segmented('appearance', 'chatFontSize', [[13, 'Small'], [14, 'Default'], [16, 'Large'], [18, 'Larger']], 'Conversation text size')),
      row('Reduce motion', 'Turn off animations such as spinners sliding and panels easing in.', toggle('appearance', 'reduceMotion', 'Reduce motion'))));
}

// ── Editor & files ───────────────────────────────────────────────────────────
const SIZES = [11, 12, 12.5, 13, 14, 15, 16, 18, 20, 22];

function renderEditor(host, actions) {
  resetButton(actions, ['editor', 'terminal', 'explorer'], 'the editor, terminal and explorer settings');
  const fonts = Object.entries(EDITOR_FONTS).map(([id, f]) => [id, fontInstalled(f.family) ? f.label : `${f.label} (not installed)`]);
  const sample = h('pre', { class: 'editor-sample', 'aria-label': 'Preview' },
    h('span', { class: 'syn-keyword' }, 'export function '), h('span', { class: 'syn-function' }, 'greet'), '(name) {\n',
    '  ', h('span', { class: 'syn-comment' }, '// Settings apply to every open file'), '\n',
    '  ', h('span', { class: 'syn-keyword' }, 'return '), h('span', { class: 'syn-string' }, '`Hello, ${name}`'), ';\n}');
  host.append(
    h('div', { class: 'card form-card' },
      h('h3', {}, 'Editor'),
      sample,
      row('Font', 'Fonts marked "not installed" fall back to the system\'s monospaced font. The terminal uses the same font.', select('editor', 'fontFamily', fonts, 'Editor font')),
      row('Font size', null, select('editor', 'fontSize', SIZES.map((n) => [n, `${n} px`]), 'Editor font size')),
      row('Tab size', 'Spaces per indentation level.', segmented('editor', 'tabSize', [[2, '2'], [4, '4'], [8, '8']], 'Tab size')),
      row('Indent with', 'What the Tab key inserts.', segmented('editor', 'insertSpaces', [[true, 'Spaces'], [false, 'Tabs']], 'Indent with')),
      row('Wrap long lines', 'Fit long lines to the width of the editor instead of scrolling sideways.', toggle('editor', 'wordWrap', 'Wrap long lines')),
      row('Line numbers', null, toggle('editor', 'lineNumbers', 'Line numbers')),
      row('Highlight the current line', null, toggle('editor', 'highlightActiveLine', 'Highlight the current line')),
      row('Auto-save', 'Save files without pressing ⌘S.', select('editor', 'autoSave', [['off', 'Off'], ['afterDelay', 'A second after you stop typing'], ['onFocusChange', 'When you leave the editor']], 'Auto-save'))),
    h('div', { class: 'card form-card' },
      h('h3', {}, 'Terminal'),
      row('Font size', null, select('terminal', 'fontSize', SIZES.map((n) => [n, `${n} px`]), 'Terminal font size')),
      row('Blinking cursor', null, toggle('terminal', 'cursorBlink', 'Blinking cursor'))),
    h('div', { class: 'card form-card' },
      h('h3', {}, 'File explorer'),
      row('Show hidden files', 'Files and folders whose name starts with a dot, such as .github, .env and .claude.', toggle('explorer', 'showHidden', 'Show hidden files')),
      row('Show generated folders', 'node_modules, dist, build, .venv and similar, dimmed. They are left out of folder totals and file search either way.', toggle('explorer', 'showIgnored', 'Show generated folders')),
      row('Sizes in the tree', 'Show each file\'s size and each folder\'s number of items next to its name.', toggle('explorer', 'showDetails', 'Sizes in the tree')),
      h('p', { class: 'hint' }, '.git and system files such as .DS_Store are never listed.')));
}

/** "Find more" in a section's header: the Extensions page, filtered to that kind. */
function moreIn(category) {
  return h('button', { class: 'btn sm', title: `${category} you can install`, onclick: () => setPage('extensions', { section: category.toLowerCase() }) }, icon('puzzle', 'sm'), `Find more`);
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

/** An agent with its state, and what can be done with it: use it, set it up, install it, sign in. */
export function agentCard(a) {
  const act = (label, ic, onclick) => h('button', { class: 'btn sm', onclick }, ic ? icon(ic, 'sm') : null, label);
  return h('div', { class: 'card agent-card' },
    h('div', { class: 'card-head' },
      icon('bot', 'lg'),
      h('div', { class: 'grow' },
        h('h3', {}, a.name, ' ', a.installed ? h('span', { class: `badge ${a.ready ? 'good' : 'warn'}` }, a.ready ? (a.version ? `ready · ${a.version}` : 'ready') : 'needs setup') : h('span', { class: 'badge' }, 'not installed')),
        h('div', { class: 'sub', style: { marginBottom: 0 } },
          a.resume === 'native' ? 'Keeps its own session between turns.' : 'Is given the conversation at the start of each turn.',
          a.models && a.models.length ? ` ${a.models.length} model${a.models.length === 1 ? '' : 's'} available.` : '',
          a.custom && a.command ? ` Runs ${a.command}.` : '',
          a.extension ? ` From the ${a.extension} extension.` : '')),
      a.site ? h('a', { class: 'btn sm ghost', href: a.site, target: '_blank', rel: 'noopener' }, 'Website', icon('external', 'sm')) : null,
      a.installed && a.signIn ? act('Sign in…', 'user', () => signInAgent(a)) : null,
      a.ready ? act('Use', null, () => { setPage('chat'); selectAgent(a.id); })
        : a.installed ? act('Set up…', 'key', () => setUpAgent(a)) : a.install ? act('Install…', 'download', () => setUpAgent(a)) : null,
      a.custom ? h('button', { class: 'icon-btn', title: `Remove ${a.name}`, onclick: async () => {
        if (!(await confirmDialog('Remove agent?', `${a.name} leaves the picker. Conversations it took part in stay.`, { confirm: 'Remove', danger: true }))) return;
        await api(`/api/agents/custom/${a.id}`, { method: 'DELETE' });
        await loadAgents();
      } }, icon('trash')) : null),
    a.note ? h('p', { class: 'hint', style: { margin: '8px 0 0' } }, a.note) : null);
}

function renderAgents(host, actions) {
  const refresh = h('button', { class: 'btn sm', title: 'Look again for agents installed since Swarm started' }, icon('refresh', 'sm'), 'Detect again');
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    await loadAgents({ refresh: true });
    refresh.disabled = false;
  });
  actions.append(refresh, moreIn('Agents'));
  // Repainted whenever more is known about the agents; what is typed into the form below stays.
  const cards = h('div', { class: 'stack' });
  paintAgents = () => { if (cards.isConnected) cards.replaceChildren(...agentCatalog().map(agentCard)); };

  const name = h('input', { class: 'field', placeholder: 'Aider' });
  const command = h('input', { class: 'field', placeholder: 'aider', spellcheck: 'false' });
  const args = h('input', { class: 'field mono', value: '--message {prompt}', spellcheck: 'false' });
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
      add.reset();
      await loadAgents();
    } catch (err) { toast(err.message, 'crit'); }
  });
  host.append(cards, add);
  paintAgents();
}

async function renderSkills(host, actions) {
  const q = state.projectId ? `?projectId=${encodeURIComponent(state.projectId)}` : '';
  let d = { skills: [], folders: [] };
  try { d = await api(`/api/skills${q}`); } catch (e) { toast(e.message, 'crit'); }
  const addFolder = h('button', { class: 'btn sm' }, icon('folder-plus', 'sm'), 'Add a folder');
  addFolder.addEventListener('click', async () => {
    const folder = await chooseFolder({ title: 'Add a folder of skills', confirm: 'Add', hint: 'A folder with SKILL.md files, or subfolders that each have one (a cloned skills repo works).' });
    if (!folder) return;
    try {
      const r = await api('/api/skills/folders', { method: 'POST', body: { folder } });
      toast(`${r.found.length} skill${r.found.length === 1 ? '' : 's'} found.`, 'good');
      renderSettings('skills');
    } catch (e) { toast(e.message, 'crit'); }
  });
  actions.append(addFolder, moreIn('Skills'));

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

async function renderTools(host, actions) {
  actions.append(moreIn('Tools'));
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
      h('div', { class: 'grow' }, h('h3', {}, t.name, t.extension ? h('span', { class: 'badge', style: { marginLeft: '6px' } }, t.extension) : null),
        h('div', { class: 'sub mono', style: { marginBottom: 0 } }, t.url, t.up ? '' : ' · not running'), t.note && !t.up ? h('div', { class: 'hint' }, t.note) : null),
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
      t.extension ? null : h('button', { class: 'icon-btn', title: `Remove ${t.name}`, onclick: async () => {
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
  const app = await whenDesktop();
  if (!app) {
    // Or in the app after all, when it is slow to start: then this is drawn again.
    window.addEventListener('pywebviewready', () => { if (host.isConnected) renderSettings('phone'); }, { once: true });
    host.append(h('div', { class: 'card' },
      h('h3', {}, 'Phone access is set up in the desktop app'),
      h('p', { class: 'sub', style: { marginBottom: 0 } }, 'In Swarm IDE for Mac or Windows, turn it on here and scan the code with your phone. Running from source? Start the server with npm run dev:lan, then open this computer\'s address followed by /mobile/ on your phone.')));
    return;
  }
  const st = await app.phone_status();
  const toggle = h('input', { type: 'checkbox', checked: st.enabled || undefined, disabled: st.external || undefined });
  toggle.addEventListener('change', async () => {
    toggle.disabled = true;
    toast(toggle.checked ? 'Restarting the server so phones can reach it…' : 'Restarting the server for this computer only…');
    await app.set_phone_access(toggle.checked);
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
      addr ? h('button', { class: 'btn sm', onclick: () => copyText(addr).then(() => toast('Address copied', 'good')) }, icon('copy', 'sm'), 'Copy address') : null,
      st.addresses.length > 1 ? h('p', { class: 'hint' }, `Also reachable at ${st.addresses.slice(1).join(', ')}`) : null,
      h('ol', { class: 'steps' },
        h('li', {}, 'Get the app. Android: Swarm Dispatch, the .apk of the ', h('a', { href: 'https://github.com/Raul909/my_swarm_coder/releases/latest', target: '_blank', rel: 'noopener' }, 'latest release'),
          '. iPhone: open the address in Safari, then Share → Add to Home Screen.'),
        h('li', {}, 'In the app, scan this code or type the address.'),
        h('li', {}, 'Sign in with your Swarm account.')),
      !state.auth.hasUsers ? h('div', { class: 'notice warn', style: { margin: '10px 0 0' } }, icon('alert'), h('div', { class: 'grow' }, 'Phones have to sign in, and there is no account yet.'),
        h('button', { class: 'btn sm', onclick: createAccount }, 'Create account')) : null,
      addr ? phoneArrival(app, st.firewallHelp) : null)));
}

/** Whether a phone gets through to this computer, kept up to date: "it can't connect" has several causes. */
function phoneArrival(app, help) {
  const el = h('div', { class: 'notice', role: 'status', style: { margin: '10px 0 0' } });
  let shown = '';
  const look = async () => {
    const at = (await api('/api/auth/status')).otherDeviceAt;
    const [kind, ic, text] = at ? ['good', 'check', `A phone reached this computer ${fmtAgo(at)}.`]
      : await app.phone_blocked() ? ['warn', 'alert', `The firewall on this Mac is keeping phones out. ${help}`]
        : ['', 'clock', `Waiting for a phone. If yours can't connect, check that it is on the same Wi-Fi as this computer. If it is, a firewall is in the way. ${help}`];
    if (text !== shown) { el.className = `notice ${kind}`; el.replaceChildren(icon(ic), h('div', { class: 'grow' }, text)); }
    shown = text;
  };
  const again = async () => {
    await look().catch(() => {});   // the server is restarting
    if (el.offsetParent) setTimeout(again, 3000);   // only while it is on screen; the page is drawn again when it comes back
  };
  setTimeout(again);   // once it is on the page
  return el;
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
  on('agents-loaded', () => paintAgents());
  on('themes-changed', () => { if (!$('#view-settings').hidden && section === 'appearance') renderSettings(); });
  $('#btn-account').addEventListener('click', () => setPage('settings', { section: 'account' }));
}

export const currentSettingsSection = () => section;

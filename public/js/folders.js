// ─── Choosing a folder ───────────────────────────────────────────────────────
// Three ways, best first: the desktop app's own chooser, the Finder dialog (a browser on the
// Mac that runs Swarm), and everywhere else (Windows, Linux, a phone) a list to click through.
// Every one resolves with a path, or null when the person cancelled.

import { api, state } from './api.js';
import { h, icon, dialog } from './ui.js';
import { pickFolderNative } from './desktop.js';

export async function chooseFolder({ title = 'Open folder', confirm = 'Open', hint = '' } = {}) {
  const native = await pickFolderNative();
  if (native !== undefined) return native;
  // The dialog opens on the computer running Swarm, so only for someone sitting at it.
  if (state.auth.loopback) {
    try { return (await api('/api/system/pick-folder', { method: 'POST', body: {} })).folderPath || null; } catch (e) { /* no system dialog here */ }
  }
  return browse({ title, confirm, hint });
}

function browse({ title, confirm, hint }) {
  const input = h('input', { class: 'field', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Folder path' });
  const list = h('div', { class: 'check-list folder-list', 'aria-label': 'Folders' });
  const note = h('p', { class: 'hint' }, hint);
  const row = (ic, label, dir) => h('button', { class: 'list-item', type: 'button', title: dir, onclick: () => show(dir) }, icon(ic, 'sm'), h('span', { class: 't' }, label));
  let gen = 0;
  async function show(dir) {
    const mine = ++gen;
    try {
      const d = await api(`/api/system/folders${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`);
      if (mine !== gen) return false;
      input.value = d.currentDir;
      const here = (p) => d.currentDir.toLowerCase().startsWith(p.toLowerCase());
      list.replaceChildren(
        ...(d.parentDir !== d.currentDir ? [row('arrow-up', 'Up one folder', d.parentDir)] : []),
        ...(d.drives || []).filter((p) => !here(p)).map((p) => row('database', p, p)),
        ...d.folders.map((f) => row('files', f.name, f.path)),
        ...(d.folders.length ? [] : [h('p', { class: 'sp-empty' }, 'No folders in here.')]));
      list.scrollTop = 0;
      note.textContent = hint;
      return true;
    } catch (e) { if (mine === gen) note.textContent = e.message; return false; }
  }
  // A typed path is read before it is accepted, so a wrong one is explained in the dialog.
  const ok = async () => (input.value.trim() && await show(input.value.trim()) ? input.value : undefined);
  show('');
  return dialog({
    title, wide: true, body: h('div', {}, input, list, note),
    actions: [{ label: 'Cancel', value: null }, { label: confirm, primary: true, submit: true, value: ok }],
  });
}

'use strict';

// ─── What a pasted address means ─────────────────────────────────────────────
// Extensions are added through one box. People paste whatever they have: the address of a
// repository or of one folder in it, "owner/repo", a folder on this computer, an Open VSX page, or
// the whole install command from a README. resolve() says which it is. It touches neither the disk
// nor the network: server/extensions/index.js fetches what it names.

const bad = (/** @type {string} */ message) => Object.assign(new Error(message), { status: 400 });

const HOSTS = /^(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|open-vsx\.org|marketplace\.visualstudio\.com)\//i;
const FOLDER = /^(?:~(?=$|[\\/])|\/|\\\\|[a-z]:(?=$|[\\/])|file:\/\/)/i;
const NAME = /^[\w.-]{1,80}$/;
// The program a pasted command starts with, after an optional prompt sign.
const COMMAND = /^(?:[$>#%]\s+)?(?:sudo\s+)?(?:npx|bunx|pnpm|yarn|npm|uvx|git|gh|claude|codex|gemini|copilot|droid|opencode|cursor|code|codium|\/plugin|\/plugins|\/skills?|\/extensions?)\s+(.+)$/is;

/** A word of a command that can be the thing to add, rather than an option or a subcommand. */
const isAddress = (/** @type {string} */ w) => /^(?:https?:\/\/|git@)/i.test(w) || HOSTS.test(w) || (!w.startsWith('-') && !w.startsWith('@') && (/^[\w.-]+\/[\w./#-]+$/.test(w) || FOLDER.test(w)));

/**
 * @typedef {{ kind: 'folder', folder: string }
 *   | { kind: 'git', url: string, branch: string, path: string, from: string, owner: string, repo: string }
 *   | { kind: 'openvsx', namespace: string, name: string, from: string }} Source
 */

/** @returns {Source} */
function openVsx(/** @type {string} */ namespace, /** @type {string} */ name) {
  if (!NAME.test(namespace) || !NAME.test(name)) throw bad('That is not the name of an extension. It looks like publisher.name.');
  return { kind: 'openvsx', namespace, name, from: `https://open-vsx.org/extension/${namespace}/${name}` };
}

/**
 * A repository, with the branch and the folder in it when the address names them, as the pages of
 * GitHub and GitLab do: …/owner/repo/tree/main/skills/pdf
 * @param {URL} u
 * @param {string} [branch]
 * @returns {Source}
 */
function repository(u, branch = '') {
  if (u.protocol === 'http:' && HOSTS.test(`${u.hostname}/`)) u.protocol = 'https:';
  if (u.protocol !== 'https:') throw bad('Swarm fetches repositories over https only. Use the address that starts with https://.');
  let parts;
  try { parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch (e) { throw bad('That address is damaged.'); }
  const view = parts.findIndex((p, i) => i >= 2 && (p === 'tree' || p === 'blob'));
  let inside = [];
  let name = parts;
  if (view > 0) {
    name = parts.slice(0, parts[view - 1] === '-' ? view - 1 : view);
    branch = parts[view + 1] === 'HEAD' ? branch : parts[view + 1] || '';
    inside = parts.slice(view + 2);
    if (parts[view] === 'blob' || /^(?:SKILL\.md|swarm-extension\.json|package\.json)$/i.test(inside.at(-1) || '')) inside.pop();   // a file: its folder
  } else if (/(^|\.)github\.com$/i.test(u.hostname)) name = parts.slice(0, 2);   // …/issues, …/releases
  if (name.length < 2) throw bad('That address is not a repository. It looks like https://github.com/owner/repo.');
  inside = inside.join('/').split('/').filter(Boolean);   // a slash can be written %2F
  if (branch.startsWith('-') || inside.some((p) => p === '..' || p.startsWith('-') || /[\0-\x1f\\]/.test(p))) throw bad('That address is not one Swarm can fetch.'); // eslint-disable-line no-control-regex -- refused on purpose
  const repo = name[name.length - 1].replace(/\.git$/, '');
  const at = `https://${u.host}/${[...name.slice(0, -1), repo].map(encodeURIComponent).join('/')}`;
  // A sign-in that was pasted with the address is used once and never kept.
  const login = u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : '';
  return {
    kind: 'git', url: at.replace('https://', `https://${login}`), branch, path: inside.join('/'), owner: name[name.length - 2], repo,
    from: branch || inside.length ? `${at}/tree/${[branch || 'HEAD', ...inside].map(encodeURIComponent).join('/')}` : at,
  };
}

/**
 * What the text names. Throws an error with status 400 that says what would work.
 * @param {unknown} raw
 * @returns {Source}
 */
function resolve(raw) {
  let text = typeof raw === 'string' ? raw.trim() : '';
  text = text.replace(/^(["'`])(.*)\1$/s, '$2').trim();
  if (!text) throw bad('Give an address, a name or a folder.');

  const command = COMMAND.exec(text);
  if (command) {
    const words = command[1].split(/\s+/).map((w) => w.replace(/^["'`]|["'`,;]$/g, ''));
    const found = words.find(isAddress) || (/install-extension/.test(text) ? words.find((w) => /^[\w-]+\.[\w.-]+$/.test(w)) : null);
    if (found) return resolve(found);
    throw bad(/@[\w-]+$/.test(text)
      ? 'Swarm cannot look up a plugin by its name in a marketplace. Give the address of the repository it is in, such as owner/repo.'
      : 'There is no address in that command. Give the address of the repository, such as owner/repo.');
  }
  if (FOLDER.test(text)) return { kind: 'folder', folder: text };
  if (/\s/.test(text)) throw bad('That is not an address. Try owner/repo, https://github.com/owner/repo, or a folder such as ~/my-skills.');

  const ssh = /^(?:ssh:\/\/)?git@([\w.-]+)[:/](.+)$/i.exec(text);
  if (ssh) text = `https://${ssh[1]}/${ssh[2]}`;
  else if (HOSTS.test(text)) text = `https://${text}`;

  if (/^[a-z][\w+.-]*:\/\//i.test(text)) {
    let u;
    try { u = new URL(text); } catch (e) { throw bad('That address is damaged.'); }
    if (/(^|\.)open-vsx\.org$/i.test(u.hostname)) {
      const [, namespace, name] = /^\/(?:vscode\/)?(?:extension|item)\/([^/]+)\/([^/]+)/.exec(u.pathname) || [];
      if (!name) throw bad('Open the page of one extension on Open VSX and copy its address.');
      return openVsx(namespace, name);
    }
    if (/(^|\.)marketplace\.visualstudio\.com$/i.test(u.hostname)) {
      const [, namespace, name] = /^([\w-]+)\.([\w.-]+)$/.exec(u.searchParams.get('itemName') || '') || [];
      if (!name) throw bad('Open the page of one extension in the marketplace and copy its address.');
      return openVsx(namespace, name);   // Microsoft allows downloads only to its own editors; most themes are on Open VSX too
    }
    return repository(u);
  }
  // owner/repo, owner/repo/folder/in/it, owner/repo#branch
  const short = /^([\w.-]+)\/([\w.-]+)((?:\/[\w. -]+)*)\/?(?:#([\w./-]+))?$/.exec(text);
  if (short) {
    const [, owner, repo, inside, branch] = short;
    return repository(new URL(`https://github.com/${owner}/${repo}${inside && `/tree/HEAD${inside}`}`), branch);
  }
  const id = /^([\w-]+)\.([\w.-]+)$/.exec(text);
  if (id) return openVsx(id[1], id[2]);
  throw bad('Swarm does not know what that is. Try owner/repo, https://github.com/owner/repo, a folder such as ~/my-skills, or publisher.name for a VS Code theme.');
}

module.exports = { resolve };

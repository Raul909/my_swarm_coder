'use strict';

// ─── Skills made for other agents ────────────────────────────────────────────
// Most add-ons for coding agents carry skills: folders with a SKILL.md, a format they all share.
// A repository of skills, a Claude Code plugin or marketplace and a Gemini CLI extension differ
// only in the file that names them. This reads any of them as a Swarm extension with those skills.
// What works only inside the agent it was made for (its commands, subagents, hooks and MCP
// servers) is left out, and the extension says so.

const fs = require('fs');
const path = require('path');
const { scan } = require('../agents/skills');

const MAX_DEPTH = 6;
const MAX_FOLDERS = 5000;
const SCRIPT = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd)$/i;

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
const slug = (s, max) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, max).replace(/^-|-$/g, '');

function json(file) {
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); return d && typeof d === 'object' ? d : null; } catch (e) { return null; }
}
const entries = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return []; } };

/** Every file under `dir` that `wanted` accepts by name. Links are not followed. */
function files(dir, wanted, depth = 0) {
  return entries(dir).flatMap((e) => (e.isFile() && wanted(e.name) ? [path.join(dir, e.name)]
    : e.isDirectory() && depth < MAX_DEPTH && e.name !== 'node_modules' && e.name !== '.git' ? files(path.join(dir, e.name), wanted, depth + 1) : []));
}

/** Folders with a SKILL.md, and folders that are a plugin or extension of another agent. */
function walk(root) {
  const skills = [];
  const plugins = new Set();
  let seen = 0;
  const visit = (dir, depth) => {
    if (++seen > MAX_FOLDERS) return;
    const all = entries(dir);
    if (all.some((e) => e.isFile() && e.name === 'SKILL.md')) skills.push(dir);
    if (all.some((e) => (e.isDirectory() && e.name === '.claude-plugin') || (e.isFile() && e.name === 'gemini-extension.json'))) plugins.add(dir);
    if (depth < MAX_DEPTH) for (const e of all) if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') visit(path.join(dir, e.name), depth + 1);
  };
  visit(root, 0);
  return { skills, plugins };
}

/** The skill that a folder is. */
const skillIn = (dir) => scan(dir).find((s) => s.path === dir) || { name: path.basename(dir), description: '' };

/** The skills in a folder, as Swarm lists them, each with the number of scripts it brings. */
const list = (dir) => scan(dir).map((s) => ({ ...s, scripts: files(s.path, (n) => SCRIPT.test(n)).length }));

/** The parts of these plugins that Swarm cannot use, counted: "3 commands and hooks". */
function unused(plugins) {
  const n = { command: 0, subagent: 0, hooks: 0, 'MCP server': 0 };
  for (const dir of plugins) {
    const own = [json(path.join(dir, '.claude-plugin', 'plugin.json')), json(path.join(dir, 'gemini-extension.json'))];
    n.command += files(path.join(dir, 'commands'), (f) => /\.(?:md|toml)$/i.test(f)).length;
    n.subagent += files(path.join(dir, 'agents'), (f) => /\.md$/i.test(f)).length;
    if (fs.existsSync(path.join(dir, 'hooks', 'hooks.json')) || own.some((d) => d && d.hooks)) n.hooks += 1;
    const servers = new Set([json(path.join(dir, '.mcp.json')), ...own].flatMap((d) => (d && d.mcpServers && typeof d.mcpServers === 'object' ? Object.keys(d.mcpServers) : [])));
    n['MCP server'] += servers.size;
  }
  const all = Object.entries(n).filter(([, count]) => count).map(([what, count]) => (what === 'hooks' ? what : plural(count, what)));
  return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all.join('');
}

/** Where a marketplace entry lives when it is not in this repository, in a form that can be pasted. */
function elsewhere(source) {
  if (!source || typeof source !== 'object') return '';
  if (text(source.repo)) return text(source.repo);
  const url = text(source.url).replace(/\.git$/, '').replace(/^https:\/\/github\.com\//, '');
  return url && text(source.path) ? `${url}/${text(source.path).replace(/^\.?\//, '')}` : url;
}

/**
 * Read a folder as an extension with skills. Null when there is nothing of the kind in it.
 * Throws when there is, but nothing Swarm can use.
 * @param {string} root
 * @param {{ owner?: string, repo?: string, version?: string, homepage?: string }} [where] what its address says
 * @returns {Record<string, any> | null} a manifest, still to be validated
 */
function read(root, where = {}) {
  const market = json(path.join(root, '.claude-plugin', 'marketplace.json'));
  const listed = market && Array.isArray(market.plugins) ? market.plugins.filter((p) => p && typeof p === 'object') : [];
  const { skills, plugins } = walk(root);
  // Plugins a marketplace keeps in its own repository need no file of their own.
  for (const p of listed) {
    const dir = typeof p.source === 'string' ? path.resolve(root, p.source) : '';
    if (dir.startsWith(root + path.sep) && fs.existsSync(dir)) plugins.add(dir);
  }
  const others = listed.map((p) => ({ name: text(p.name), at: elsewhere(p.source) })).filter((p) => p.name && p.at);
  const gemini = json(path.join(root, 'gemini-extension.json'));
  const plugin = json(path.join(root, '.claude-plugin', 'plugin.json'));
  const app = gemini && !plugin && !market ? 'Gemini CLI' : 'Claude Code';
  const left = unused(plugins);

  if (!skills.length) {
    if (others.length) {
      throw bad(`This is a list of plugins that live in other repositories. Add the one you want by its own address, such as ${others.slice(0, 3).map((p) => `${p.at} (${p.name})`).join(', ')}.`);
    }
    if (plugins.size) throw bad(`This was made for ${app} and has no skills${left ? `: its ${left} work only there` : ''}. Swarm can use skills, themes, agents and tools.`);
    return null;
  }

  // The same skill is often there twice, for two agents: the copy nearest the top is used.
  const kept = new Map();
  const depth = (/** @type {string} */ dir) => path.relative(root, dir).split(path.sep).length;
  for (const dir of skills.sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))) {
    const s = skillIn(dir);
    const key = `${s.name}\n${s.description}`;
    if (!kept.has(key)) kept.set(key, path.relative(root, dir).split(path.sep).join('/') || '.');
  }

  const pkg = json(path.join(root, 'package.json')) || {};
  const only = kept.size === 1 && skills[0] === root ? skillIn(root) : null;   // the folder is one skill
  const about = plugin || market || gemini || {};
  const author = about.author || about.owner || pkg.author;
  const name = text(about.name) || (only && only.name) || where.repo || path.basename(root);
  const owner = where.owner || 'local';
  const notes = [
    left ? `Its ${left} work only inside ${app} and are left out.` : '',
    others.length ? `${plural(others.length, 'more plugin')} of this marketplace ${others.length === 1 ? 'lives' : 'live'} in other repositories: add those by their own address.` : '',
  ].filter(Boolean);
  return {
    id: `${slug(owner, 40) || 'local'}.${slug(where.repo || path.basename(root), 60) || 'skills'}`,
    name: name.slice(0, 60),
    version: text(about.version) || text(about.metadata && about.metadata.version) || text(pkg.version) || where.version || '',
    publisher: text(author && typeof author === 'object' ? author.name : author) || where.owner || '',
    description: text(about.description) || text(about.metadata && about.metadata.description) || (only && only.description) || text(pkg.description) || `${plural(kept.size, 'skill')} from ${where.owner ? `${where.owner}/${where.repo}` : path.basename(root)}.`,
    license: text(about.license) || text(pkg.license),
    homepage: text(about.homepage) || where.homepage || '',
    convertedFrom: plugin || market || gemini ? app : '',
    notice: notes.join(' '),
    contributes: { skills: [...kept.values()] },
  };
}

module.exports = { read, list };

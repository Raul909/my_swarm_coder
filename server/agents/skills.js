'use strict';

// ─── Skills ──────────────────────────────────────────────────────────────────
// A skill is a folder with a SKILL.md: YAML front matter (name, description) and
// instructions, the same format Claude Code and other agents use. Swarm finds skills
// where they already live, so nothing has to be copied:
//
//   ~/.claude/skills/*/SKILL.md          your Claude Code skills
//   <project>/.claude/skills/*/SKILL.md  a project's own skills
//   <project>/.agents/skills/*/SKILL.md  the cross-agent convention
//   <data>/.swarm/skills/*/SKILL.md      skills created in Swarm
//   folders you add                      e.g. a cloned skills repo
//   enabled extensions                   e.g. the Starter Skills extension
//
// Enabled skills are added to the instructions a model or agent receives. Claude Code
// already loads the first two locations itself; for it the text is still sent so a
// conversation handed between agents keeps the same instructions.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const paths = require('../paths');

const MAX_SKILL_CHARS = 8000;     // per skill, when injected
const MAX_TOTAL_CHARS = 20000;    // all enabled skills together
const MAX_SCAN = 200;

const CONFIG = () => paths.state('skills.json');
const OWN_DIR = () => paths.state('skills');

function readConfig() {
  try { return { folders: [], ...JSON.parse(fs.readFileSync(CONFIG(), 'utf8')) }; } catch (e) { return { folders: [] }; }
}

function writeConfig(cfg) {
  paths.ensureDir(path.dirname(CONFIG()), 0o700);
  fs.writeFileSync(CONFIG(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

/** Front matter (name, description) and body of a SKILL.md. */
function parse(text) {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(text);
  const meta = {};
  const body = m ? m[2] : text;
  if (m) {
    for (const line of m[1].split('\n')) {
      const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
      if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body: body.trim() };
}

function scanDir(dir, source) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  // A folder that is itself a skill.
  const own = path.join(dir, 'SKILL.md');
  const candidates = fs.existsSync(own) ? [own] : [];
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith('.')) candidates.push(path.join(dir, e.name, 'SKILL.md'));
  }
  for (const file of candidates.slice(0, MAX_SCAN)) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
    const { meta, body } = parse(text);
    const folder = path.dirname(file);
    out.push({
      id: crypto.createHash('sha1').update(folder).digest('hex').slice(0, 12),
      name: meta.name || path.basename(folder),
      description: meta.description || body.split('\n').find((l) => l.trim() && !l.startsWith('#')) || '',
      source, path: folder, chars: body.length,
    });
  }
  return out;
}

/** Every skill visible for a project (or none), de-duplicated by folder. */
function list(projectDir = null) {
  const cfg = readConfig();
  const sources = [
    [path.join(os.homedir(), '.claude', 'skills'), 'Claude Code'],
    [OWN_DIR(), 'Swarm'],
    ...cfg.folders.map((f) => [f, 'Added folder']),
    ...require('../extensions').skillDirs(),   // [folder, extension name]
  ];
  if (projectDir) {
    sources.unshift([path.join(projectDir, '.claude', 'skills'), 'This project'], [path.join(projectDir, '.agents', 'skills'), 'This project']);
  }
  const seen = new Set();
  const out = [];
  for (const [dir, source] of sources) {
    for (const s of scanDir(dir, source)) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push(s);
    }
  }
  return out;
}

/** The instructions for the given skill ids, ready to put in front of a model. */
function instructions(ids, projectDir = null) {
  if (!Array.isArray(ids) || !ids.length) return '';
  const want = new Set(ids);
  const blocks = [];
  let total = 0;
  for (const s of list(projectDir)) {
    if (!want.has(s.id)) continue;
    let body;
    try { body = parse(fs.readFileSync(path.join(s.path, 'SKILL.md'), 'utf8')).body; } catch (e) { continue; }
    if (body.length > MAX_SKILL_CHARS) body = `${body.slice(0, MAX_SKILL_CHARS)}\n… [skill truncated]`;
    if (total + body.length > MAX_TOTAL_CHARS) break;
    total += body.length;
    blocks.push(`## Skill: ${s.name}\n${s.description ? `${s.description}\n\n` : ''}${body}`);
  }
  return blocks.join('\n\n');
}

/** Create a skill in Swarm's own folder. */
function create({ name, description = '', body = '' }) {
  const n = String(name || '').trim();
  if (!n || !String(body).trim()) throw Object.assign(new Error('A skill needs a name and instructions.'), { status: 400 });
  const slug = n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'skill';
  const dir = path.join(OWN_DIR(), slug);
  if (fs.existsSync(dir)) throw Object.assign(new Error(`A skill called "${slug}" already exists.`), { status: 409 });
  paths.ensureDir(dir, 0o700);
  const safe = (s) => String(s).replace(/\n/g, ' ').replace(/"/g, '\\"');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: "${safe(n)}"\ndescription: "${safe(description)}"\n---\n\n${String(body).trim()}\n`, { mode: 0o600 });
  return scanDir(dir, 'Swarm')[0];
}

/** Watch another folder of skills (a cloned repo, a shared drive…). */
function addFolder(folder) {
  const dir = path.resolve(String(folder || ''));
  if (!folder || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw Object.assign(new Error('That folder does not exist.'), { status: 400 });
  }
  const found = scanDir(dir, 'Added folder');
  if (!found.length) throw Object.assign(new Error('No SKILL.md found in that folder or its subfolders.'), { status: 400 });
  const cfg = readConfig();
  if (!cfg.folders.includes(dir)) cfg.folders.push(dir);
  writeConfig(cfg);
  return found;
}

function removeFolder(folder) {
  const cfg = readConfig();
  const dir = path.resolve(String(folder || ''));
  cfg.folders = cfg.folders.filter((f) => path.resolve(f) !== dir);
  writeConfig(cfg);
  return true;
}

/** Delete a skill Swarm created. Skills elsewhere belong to their tools and are left alone. */
function remove(id) {
  const s = list().find((x) => x.id === id);
  if (!s || s.source !== 'Swarm') return false;
  fs.rmSync(s.path, { recursive: true, force: true });
  return true;
}

module.exports = { list, instructions, create, addFolder, removeFolder, remove, folders: () => readConfig().folders, parse };

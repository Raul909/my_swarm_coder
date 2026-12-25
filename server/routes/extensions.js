'use strict';

// ─── Extensions ──────────────────────────────────────────────────────────────
// The Extensions page's API (server/extensions). Installing copies files and can run git,
// and extensions add agents that run programs, so this follows the hub's rule: allowed
// from this computer, or from a signed-in session.

const express = require('express');
const ext = require('../extensions');

const router = express.Router();
const fail = (res, err) => res.status(err.status || 500).json({ success: false, error: err.message });

function allowed(req, res) {
  if (req.loopback || req.session) return true;
  res.status(403).json({ success: false, error: 'Sign in to manage extensions.' });
  return false;
}

// Everything the page needs at once: every extension, and the themes enabled ones add.
router.get('/extensions', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, extensions: ext.list(), themes: ext.themes() }); } catch (e) { fail(res, e); }
});

// Color themes on Open VSX (open-vsx.org), the marketplace VS Code forks use.
router.get('/extensions/marketplace', async (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, results: await ext.searchOpenVsx(req.query.q || '') }); } catch (e) { fail(res, e); }
});

// Installing is visible and confirmed: a page that installs must first show what the add-on runs
// (preview) and then send confirm: true. A request without it is refused, whoever sends it.
const needConfirm = (res) => res.status(400).json({ success: false, needsConfirm: true, error: 'Confirm the install first: it adds programs Swarm can run on this computer.' });
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const NAME = /^[\w.-]{1,80}$/;

/** The one thing an install request names, checked for type and size. Throws a 400. */
function installTarget(b) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  const given = ['token', 'folder', 'git', 'openvsx'].filter((k) => b[k] !== undefined && b[k] !== null && b[k] !== '');
  if (given.length !== 1) throw bad('Say what to install: one of a token from /extensions/inspect, a folder, a Git address, or an Open VSX extension.');
  if (given[0] === 'token' && !text(b.token, 100)) throw bad('The token must be text.');
  if (given[0] === 'folder' && !text(b.folder, 1000)) throw bad('The folder must be a path (text, up to 1,000 characters).');
  if (given[0] === 'git' && (!text(b.git, 500) || !/^https:\/\/\S+$/i.test(b.git))) throw bad('The Git address must be an https address.');
  if (given[0] === 'openvsx' && !(b.openvsx && typeof b.openvsx === 'object' && NAME.test(b.openvsx.namespace) && NAME.test(b.openvsx.name))) throw bad('Name the Open VSX extension by its namespace and name.');
  return given[0];
}

// Look at what an address, a name, an install command or a folder means (server/extensions/source.js).
// It is fetched, but not installed: the answer has a token for that, and what the add-on brings.
router.post('/extensions/inspect', async (req, res) => {
  if (!allowed(req, res)) return;
  const { from } = req.body || {};
  if (!text(from, 1000)) return res.status(400).json({ success: false, error: 'Give an address, a name or a folder (text, up to 1,000 characters).' });
  try { res.json({ success: true, ...await ext.inspect(from) }); } catch (e) { fail(res, e); }
});

// The same for a .vsix or .zip file, sent as the request body.
router.post('/extensions/inspect-file', express.raw({ type: () => true, limit: '55mb' }), async (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, ...await ext.inspectFile(req.body, String(req.query.name || '').slice(0, 120)) }); } catch (e) { fail(res, e); }
});

// What an install would run, before anything is copied: for a folder on this computer.
router.post('/extensions/preview', (req, res) => {
  if (!allowed(req, res)) return;
  try {
    const b = req.body || {};
    if (!text(b.folder, 1000)) throw Object.assign(new Error('The folder must be a path (text, up to 1,000 characters).'), { status: 400 });
    res.json({ success: true, preview: ext.previewFolder(b.folder) });
  } catch (e) { fail(res, e); }
});

// Install what was looked at (a token), or straight from a folder, a Git repository, or Open VSX.
router.post('/extensions/install', async (req, res) => {
  if (!allowed(req, res)) return;
  const b = req.body || {};
  try {
    const kind = installTarget(b);
    if (b.confirm !== true) return needConfirm(res);
    let e;
    if (kind === 'token') e = ext.installStaged(b.token);
    else if (kind === 'folder') e = ext.installFolder(b.folder);
    else if (kind === 'git') e = await ext.installGit(b.git);
    else e = await ext.installOpenVsx(b.openvsx.namespace, b.openvsx.name);
    res.json({ success: true, extension: e });
  } catch (err) { fail(res, err); }
});

// Install a .vsix file sent as the request body (?confirm=1 once the person has agreed).
router.post('/extensions/install-vsix', express.raw({ type: () => true, limit: '55mb' }), async (req, res) => {
  if (!allowed(req, res)) return;
  if (req.query.confirm !== '1') return needConfirm(res);
  try { res.json({ success: true, extension: await ext.installVsix(req.body, { from: String(req.query.name || '').slice(0, 120) || null }) }); } catch (e) { fail(res, e); }
});

router.get('/extensions/:id', (req, res) => {
  if (!allowed(req, res)) return;
  const e = ext.get(req.params.id);
  if (!e) return res.status(404).json({ success: false, error: 'No such extension.' });
  res.json({ success: true, extension: e, readme: ext.readme(req.params.id), skills: ext.skills(req.params.id) });
});

// What a catalog extension would run, before it is installed.
router.get('/extensions/:id/preview', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, preview: ext.previewCatalog(req.params.id) }); } catch (e) { fail(res, e); }
});

router.post('/extensions/:id/install', (req, res) => {
  if (!allowed(req, res)) return;
  if ((req.body || {}).confirm !== true) return needConfirm(res);
  try { res.json({ success: true, extension: ext.installCatalog(req.params.id) }); } catch (e) { fail(res, e); }
});

router.post('/extensions/:id/enable', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, extension: ext.setEnabled(req.params.id, (req.body || {}).enabled !== false) }); } catch (e) { fail(res, e); }
});

router.delete('/extensions/:id', (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: ext.uninstall(req.params.id) }); } catch (e) { fail(res, e); }
});

module.exports = { router };

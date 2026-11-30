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

// Install from a folder on this computer, a Git repository, or Open VSX.
router.post('/extensions/install', async (req, res) => {
  if (!allowed(req, res)) return;
  const b = req.body || {};
  try {
    let e;
    if (b.folder) e = ext.installFolder(b.folder);
    else if (b.git) e = await ext.installGit(b.git);
    else if (b.openvsx && b.openvsx.namespace && b.openvsx.name) e = await ext.installOpenVsx(b.openvsx.namespace, b.openvsx.name);
    else throw Object.assign(new Error('Say what to install: a folder, a Git address, or an Open VSX extension.'), { status: 400 });
    res.json({ success: true, extension: e });
  } catch (err) { fail(res, err); }
});

// Install a .vsix file sent as the request body.
router.post('/extensions/install-vsix', express.raw({ type: () => true, limit: '55mb' }), async (req, res) => {
  if (!allowed(req, res)) return;
  try { res.json({ success: true, extension: await ext.installVsix(req.body, { from: String(req.query.name || '').slice(0, 120) || null }) }); } catch (e) { fail(res, e); }
});

router.get('/extensions/:id', (req, res) => {
  if (!allowed(req, res)) return;
  const e = ext.get(req.params.id);
  if (!e) return res.status(404).json({ success: false, error: 'No such extension.' });
  res.json({ success: true, extension: e, readme: ext.readme(req.params.id) });
});

router.post('/extensions/:id/install', (req, res) => {
  if (!allowed(req, res)) return;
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

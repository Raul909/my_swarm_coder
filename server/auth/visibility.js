'use strict';

// ─── Who may see a record (bug V-26) ─────────────────────────────────────────
// One rule for every route that takes a project id or a conversation id:
//   * a record with an owner is visible to that account only;
//   * a record with no owner (made before accounts, or by the local user who is not signed in)
//     is visible to the local user and to the admin, the first account registered on this server.
// A record someone may not see answers "not found", like a missing one.

const accounts = require('./accounts');
const projectManager = require('../projects');

/** @param {{ owner?: string | null }} req */
const ownerOf = (req) => req.owner || null;

/** @param {{ owner?: string | null }} req */
function isAdmin(req) {
  const first = accounts.users && accounts.users[0];
  return !!(req.owner && first && first.id === req.owner);
}

/**
 * @param {{ owner?: string | null } | null | undefined} record
 * @param {{ owner?: string | null }} req
 */
function canSee(record, req) {
  if (!record) return false;
  if (record.owner) return record.owner === ownerOf(req);
  return !req.owner || isAdmin(req);
}

/**
 * The memory bucket of a request: the local user and the admin share the top-level one, every
 * other account has its own.
 * @param {{ owner?: string | null }} req
 */
const memoryOwner = (req) => (!req.owner || isAdmin(req) ? null : req.owner);

/**
 * The project with this id when the request may see it, else null.
 * @param {{ owner?: string | null }} req
 * @param {unknown} projectId
 */
function visibleProject(req, projectId) {
  if (!projectId || typeof projectId !== 'string') return null;
  const p = projectManager.get(projectId);
  return p && canSee(p, req) ? p : null;
}

module.exports = { ownerOf, isAdmin, canSee, memoryOwner, visibleProject };

'use strict';

// ─── Route plumbing: async errors, JSON errors, body checks, safe file writes ─
// Express 4 does not catch a rejected promise from an async handler: the process dies
// (bug V-01, `code.trim()` on a number). asyncRoute() hands the rejection to the error
// middleware, and jsonErrorHandler() answers it as JSON with no stack trace (bug V-35).

const fs = require('fs');
const path = require('path');
const logger = require('../logger');

/**
 * An error the caller can see: status, message and a short code, nothing else.
 * @param {number} status
 * @param {string} message
 * @param {string} [code]
 * @returns {Error & { status: number, code: string }}
 */
function httpError(status, message, code = 'BAD_REQUEST') {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Wrap a route handler so a throw or a rejected promise reaches the error middleware.
 * @param {(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => any} fn
 * @returns {import('express').RequestHandler}
 */
function asyncRoute(fn) {
  return (req, res, next) => {
    try {
      Promise.resolve(fn(req, res, next)).catch(next);
    } catch (e) {
      next(e);
    }
  };
}

/**
 * Last middleware: every error becomes `{ success:false, error, code }`. Client errors (4xx)
 * keep their message; anything else is logged here and answered with a fixed text, so a
 * path or a stack never leaves the process.
 * @type {import('express').ErrorRequestHandler}
 */
function jsonErrorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let status = Number(err && (err.status || err.statusCode));
  let message = err && err.message;
  let code = err && typeof err.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(err.code) ? err.code : undefined;
  if (err && err.type === 'entity.parse.failed') { status = 400; message = 'Request body is not valid JSON'; code = 'BAD_JSON'; }
  else if (err && err.type === 'entity.too.large') { status = 413; message = 'Request body is too large'; code = 'TOO_LARGE'; }
  if (!(status >= 400 && status < 500)) {
    logger.error('Request failed', { method: req.method, url: String(req.originalUrl || req.url).split('?')[0], error: err && err.message });
    status = 500; message = 'Internal server error'; code = 'INTERNAL';
  }
  res.status(status).json({ success: false, error: message, code: code || 'BAD_REQUEST' });
}

/**
 * A string field, or a 400 that names it.
 * @param {unknown} value
 * @param {string} name
 * @param {{ optional?: boolean, allowEmpty?: boolean }} [opts]
 * @returns {string}
 */
function requireString(value, name, opts = {}) {
  if (value === undefined && opts.optional) return '';
  if (typeof value !== 'string') throw httpError(400, `${name} must be a string`, 'BAD_FIELD');
  if (!value && !opts.allowEmpty) throw httpError(400, `${name} is required`, 'BAD_FIELD');
  return value;
}

/** The request body when it is a plain object, else a 400. @param {import('express').Request} req */
function bodyObject(req) {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b !== 'object' || Array.isArray(b)) throw httpError(400, 'Request body must be a JSON object', 'BAD_BODY');
  return b;
}

/**
 * The same gate the terminals have, plus a signed-in session: code that runs on this
 * machine is only for a caller who is on this computer (or on the LAN when
 * SWARM_REMOTE_TERMINAL=1) AND is signed in (bug V-20, execute part).
 * @type {import('express').RequestHandler}
 */
function terminalGate(req, res, next) {
  if (!req.session) {
    res.status(401).json({ success: false, code: 'AUTH_REQUIRED', error: 'Sign in to run code.' });
    return;
  }
  if (!req.loopback && process.env.SWARM_REMOTE_TERMINAL !== '1') {
    res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Running code is only available on the computer running Swarm IDE.' });
    return;
  }
  next();
}

/**
 * Write a text file through a temp file in the same folder, then rename. A crash leaves the
 * old text or the new, never half. A link is written through (the real file is replaced);
 * the old mode is kept.
 * @param {string} file
 * @param {string} text
 */
function writeTextAtomic(file, text) {
  let target = file;
  let mode = 0o644;
  try { target = fs.realpathSync(file); mode = fs.statSync(target).mode & 0o777; } catch { /* a new file */ }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmp, mode); } catch { /* not supported here */ }
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never created */ }
    throw e;
  }
}

module.exports = { httpError, asyncRoute, jsonErrorHandler, requireString, bodyObject, terminalGate, writeTextAtomic };

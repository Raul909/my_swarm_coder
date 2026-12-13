'use strict';

// ─── Security headers (bug V-29) ─────────────────────────────────────────────
// One middleware that puts the same four headers on every response, including the 401 and 403
// answers of the guard, so a page can never be served without them.
//   Content-Security-Policy  scripts only from this origin (no inline script, no eval), no
//                            plug-ins, no remote images or fonts, no framing by other sites
//   X-Content-Type-Options   nosniff: a file is never run as a type it did not declare
//   X-Frame-Options          DENY, for browsers that ignore frame-ancestors
//
// Styles may stay inline (`style-src 'unsafe-inline'`): the editor and terminal libraries write
// <style> elements and style attributes while they run. That does not allow script.
// `connect-src` names this host over ws/wss as well, because older WebKit (the macOS desktop
// webview) does not count 'self' as matching a WebSocket on the same origin.

/** Allowed Host header characters: a name or address with an optional port. */
const HOST_RE = /^[A-Za-z0-9.\-[\]:]+$/;

/**
 * The policy for a request.
 * @param {string | undefined} host the Host header (already checked against the allowlist by the guard)
 * @returns {string}
 */
function policy(host) {
  const sockets = host && HOST_RE.test(host) ? ` ws://${host} wss://${host}` : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${sockets}`,
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** @type {import('express').RequestHandler} */
function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', policy(req.headers.host));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
}

module.exports = { securityHeaders, policy };

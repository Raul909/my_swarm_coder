'use strict';

// ─── Per-launch secret: how the desktop app proves it is the local user ──────
// A plain loopback request used to be trusted with no sign-in, so any program on the
// computer (a script, a browser tab hitting a local port, another user's process) could
// open a shell. Strict mode (SWARM_REQUIRE_LOCAL_AUTH=1) closes that: a request without a
// session must carry the local-trust cookie instead.
//
// The server makes a random secret on first use and writes it to <state>/launch-secret
// (mode 600, so only this user can read it). The launcher opens `/?launch=<secret>`; the
// guard swaps that, once, for the `swarm_local` cookie and redirects to a clean URL. The
// cookie is an HMAC of a fixed label under the secret, so it dies with the launch and
// needs no server-side table. The secret is printed in one place only: announce().

const crypto = require('crypto');
const fs = require('fs');
const paths = require('../paths');
const logger = require('../logger');

const SECRET_FILE = paths.state('launch-secret');
const COOKIE = 'swarm_local';
const PARAM = 'launch';

let secret = null;

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

/** Constant-time string comparison (both sides hashed to the same length first). */
function same(a, b) {
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/** The secret for this launch; made and written to disk the first time it is asked for. */
function ensure() {
  if (secret) return secret;
  secret = crypto.randomBytes(32).toString('base64url');
  try {
    paths.ensureDir(paths.STATE_DIR, 0o700);
    const tmp = `${SECRET_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, secret, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, SECRET_FILE);
  } catch (e) {
    logger.error('Could not write the launch secret', { error: e.message });
  }
  return secret;
}

/** Does this value match the launch secret? */
function matches(candidate) {
  return typeof candidate === 'string' && candidate.length > 0 && candidate.length < 512 && same(candidate, ensure());
}

/** Value of the local-trust cookie for this launch. */
function cookieValue() {
  return crypto.createHmac('sha256', ensure()).update('swarm-local-v1').digest('hex');
}

/** `Set-Cookie` header value that marks this browser as the local user. */
function cookieHeader(secure = false) {
  return `${COOKIE}=${cookieValue()}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/** Is this cookie value the one this launch handed out? */
function trusted(value) {
  return typeof value === 'string' && value.length === 64 && same(value, cookieValue());
}

/** The launch URL the app should open. */
function url(port, host = '127.0.0.1') {
  return `http://${host}:${port}/?${PARAM}=${ensure()}`;
}

/** Print the launch URL once, on the one line allowed to carry the secret. */
function announce({ port, host = '127.0.0.1' } = {}) {
  if (process.env.SWARM_LAUNCH_QUIET === '1') return;
  console.log(`  Launch:   ${url(port, host)}  (first open only)`);
}

module.exports = { ensure, matches, cookieValue, cookieHeader, trusted, url, announce, COOKIE, PARAM, SECRET_FILE };

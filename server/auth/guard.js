'use strict';

// ─── Request guard ───────────────────────────────────────────────────────────
// The server can execute code, write files and (now) open a real shell. Before this it
// answered `Access-Control-Allow-Origin: *` to everyone and checked nothing, so any web
// page open in the user's browser could POST to http://localhost:3000/api/execute, and
// anyone on the same Wi-Fi could do the same when it listened on 0.0.0.0.
//
//   Host allowlist   blocks DNS rebinding (evil.example resolving to 127.0.0.1)
//   Origin check     blocks cross-site requests and cross-site WebSockets, which CORS
//                    does not cover at all
//   sign-in          required for every API call that does not come from this machine
//
// Requests from this machine stay frictionless; set SWARM_REQUIRE_LOGIN=1 to require
// sign-in for them too.

const os = require('os');
const accounts = require('./accounts');
const context = require('../context');

const COOKIE = 'swarm_sid';
const PUBLIC_API = new Set(['/api/auth/status', '/api/auth/login', '/api/auth/register', '/api/ping']);

let hostCache = { at: 0, set: new Set() };

function allowedHosts() {
  if (Date.now() - hostCache.at < 30000) return hostCache.set;
  const set = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const name = os.hostname().toLowerCase();
  set.add(name);
  set.add(name.endsWith('.local') ? name : `${name}.local`);
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const a of iface || []) {
      set.add(a.address.toLowerCase());
      if (a.family === 'IPv6' || a.family === 6) set.add(`[${a.address.toLowerCase()}]`);
    }
  }
  for (const h of (process.env.SWARM_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) set.add(h);
  hostCache = { at: Date.now(), set };
  return set;
}

function hostname(hostHeader) {
  const h = String(hostHeader || '').toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

function hostOk(hostHeader) {
  return !!hostHeader && allowedHosts().has(hostname(hostHeader));
}

function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;              // not a browser cross-origin request
  if (origin === 'null') return false;   // sandboxed iframes, file:// pages
  try {
    const u = new URL(origin);
    return u.host === String(req.headers.host || '').toLowerCase() && hostOk(u.host);
  } catch (e) {
    return false;
  }
}

function isLoopback(req) {
  const a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

/** decodeURIComponent throws on a stray `%`; a cookie header is untrusted, so keep it raw then. */
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = safeDecode(part.slice(i + 1).trim());
  }
  return out;
}

function tokenFrom(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie)[COOKIE] || null;
}

function requireLogin() { return process.env.SWARM_REQUIRE_LOGIN === '1'; }

/** Who is asking, and may they? Shared by HTTP and WebSocket upgrades. */
function inspect(req) {
  if (!hostOk(req.headers.host)) return { status: 403, error: 'Host not allowed. Add it to SWARM_ALLOWED_HOSTS to reach this server by that name.' };
  const token = tokenFrom(req);
  const session = token ? accounts.resolve(token) : null;
  return { session, owner: session ? session.userId : null, loopback: isLoopback(req), token };
}

function middleware(req, res, next) {
  const info = inspect(req);
  if (info.status) return res.status(info.status).json({ success: false, error: info.error });
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (unsafe && !originOk(req)) {
    return res.status(403).json({ success: false, error: 'Cross-site request blocked.' });
  }
  req.session = info.session;
  req.owner = info.owner;
  req.loopback = info.loopback;
  if (req.path.startsWith('/api/') && !PUBLIC_API.has(req.path) && !info.session && (!info.loopback || requireLogin())) {
    return res.status(401).json({
      success: false, code: 'AUTH_REQUIRED',
      error: accounts.hasUsers() ? 'Sign in to use this server.' : 'Create an account on the computer running Swarm IDE first, then sign in here.',
    });
  }
  context.run({ owner: info.owner, loopback: info.loopback }, next);
}

/** Guard for WebSocket upgrades. Returns null when allowed, or a reason. */
function upgradeDenied(req, { allowRemote = false } = {}) {
  const info = inspect(req);
  if (info.status) return { code: 403, reason: info.error };
  // Browsers always send Origin on WebSocket handshakes; a foreign one is a cross-site
  // page trying to reach a shell on this machine.
  if (!originOk(req)) return { code: 403, reason: 'cross-site WebSocket blocked' };
  if (!info.loopback && !allowRemote) return { code: 403, reason: 'terminal is only available on this computer (set SWARM_REMOTE_TERMINAL=1 to allow signed-in LAN access)' };
  if ((!info.loopback || requireLogin()) && !info.session) return { code: 401, reason: 'sign in required' };
  req.owner = info.owner;
  req.session = info.session;
  return null;
}

function cookieFor(token, maxAgeMs) {
  const parts = [`${COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (maxAgeMs) parts.push(`Max-Age=${Math.floor(maxAgeMs / 1000)}`);
  return parts.join('; ');
}

function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

module.exports = { middleware, upgradeDenied, inspect, hostOk, originOk, isLoopback, tokenFrom, cookieFor, clearCookie, allowedHosts, requireLogin, COOKIE };

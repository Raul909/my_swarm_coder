'use strict';

// ─── Accounts and key vaults ─────────────────────────────────────────────────
// Sign in once and every API key you have typed into the app comes with you: keys saved
// while signed in go into your vault and are loaded into the router the moment you sign
// in again.
//
// Nothing readable is kept on disk:
//   - one scrypt derivation of the password yields 64 bytes; the first half (hashed
//     again) verifies the password, the second half is the vault key
//   - the vault is AES-256-GCM; without the password it is ciphertext
//   - "keep me signed in" stores the vault key wrapped under a random secret that only
//     the client holds (inside its session token), so a stolen data folder alone cannot
//     unlock anything, yet a restarted server can restore the session on the next request
//
// Accounts are local to the machine running the server; there is no cloud component.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('../paths');
const logger = require('../logger');

const KDF = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const DEVICE_TTL_MS = 30 * 24 * 3600 * 1000;
const SESSION_IDLE_MS = 7 * 24 * 3600 * 1000;
const USERNAME_RX = /^[a-zA-Z0-9_.-]{3,32}$/;
// Sign-in throttle. Each scrypt costs 32 MiB, so attempts are limited before it runs: per
// name, per address (a loop over many names must not slip through), and in flight at once.
const FAIL_WINDOW_MS = 15 * 60000;
const FAIL_LIMIT = { user: 5, ip: 10, password: 5 };
const MAX_TRACKED = 5000;
const MAX_SCRYPT_INFLIGHT = 4;

const b64 = (buf) => Buffer.from(buf).toString('base64');
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function scrypt(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password).normalize('NFKC'), salt, 64, KDF, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function seal(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return { v: 1, iv: b64(iv), tag: b64(c.getAuthTag()), data: b64(data) };
}

function open(key, box) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8'));
}

const wrapKey = (secret) => crypto.createHash('sha256').update(Buffer.concat([Buffer.from('swarm-device-v1'), secret])).digest();

class Accounts {
  constructor({ dir } = {}) {
    this.dir = dir || paths.state('accounts');
    this.users = [];
    this.devices = [];
    this.sessions = new Map();      // token → session
    this._attached = new Map();     // userId → live session count
    this._failures = new Map();     // throttle key → { count, until, at }
    this._scryptBusy = 0;           // password hashes running right now
    this._registerQueue = Promise.resolve();
    this._loaded = false;
    this.onKeysChanged = null;      // (userId, keys[]) → void, set by the server
    this.onSignedOut = null;        // (userId) → void
  }

  _file(name) { return path.join(this.dir, name); }

  _read(name, fallback) {
    try { return JSON.parse(fs.readFileSync(this._file(name), 'utf8')); } catch (e) { return fallback; }
  }

  _write(name, value) {
    paths.ensureDir(this.dir, 0o700);
    const file = this._file(name);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    this._lockDown();
  }

  /** Every file here holds key material: keep each one 600 however it got a looser mode (a backup restore, a copy). */
  _lockDown() {
    try {
      for (const name of fs.readdirSync(this.dir)) {
        const file = this._file(name);
        if (fs.statSync(file).isFile() && (fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
      }
    } catch (e) {
      logger.warn('Could not tighten account file modes', { error: e.message });
    }
  }

  _load() {
    if (this._loaded) return;
    this._loaded = true;
    this.users = this._read('users.json', { users: [] }).users || [];
    const now = Date.now();
    this.devices = (this._read('devices.json', []) || []).filter((d) => d.expiresAt > now);
  }

  hasUsers() { this._load(); return this.users.length > 0; }

  publicUser(u) {
    return u ? { id: u.id, username: u.username, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null } : null;
  }

  _findUser(username) {
    const k = String(username || '').toLowerCase();
    return this.users.find((u) => u.username.toLowerCase() === k) || null;
  }

  /** Forget entries that expired, so the map cannot grow without bound. */
  _prune() {
    const now = Date.now();
    for (const [k, f] of this._failures) if (f.until <= now && now - f.at > FAIL_WINDOW_MS) this._failures.delete(k);
    // Still too many live entries (a flood of names): drop the oldest first.
    for (const k of this._failures.keys()) {
      if (this._failures.size <= MAX_TRACKED) break;
      this._failures.delete(k);
    }
  }

  /** Throws 429 while any of the keys is locked out. Call before any password hash runs. */
  _throttle(...keys) {
    for (const key of keys) {
      const f = this._failures.get(key);
      if (f && f.until > Date.now()) {
        const err = new Error(`Too many attempts — try again in ${Math.ceil((f.until - Date.now()) / 1000)}s.`);
        err.status = 429;
        throw err;
      }
    }
  }

  _fail(key, limit = FAIL_LIMIT.user) {
    const now = Date.now();
    let f = this._failures.get(key);
    if (!f || now - f.at > FAIL_WINDOW_MS) f = { count: 0, until: 0, at: now };
    f.count++;
    f.at = now;
    if (f.count >= limit) f.until = now + Math.min(FAIL_WINDOW_MS, 30000 * Math.pow(2, f.count - limit));
    this._failures.delete(key);      // re-insert so the map stays ordered oldest → newest
    this._failures.set(key, f);
    this._prune();
  }

  /** Run one password hash, at most MAX_SCRYPT_INFLIGHT at a time; the rest are told to wait. */
  async _hash(password, salt) {
    if (this._scryptBusy >= MAX_SCRYPT_INFLIGHT) {
      throw Object.assign(new Error('The server is busy checking passwords — try again in a moment.'), { status: 429 });
    }
    this._scryptBusy++;
    try { return await scrypt(password, salt); } finally { this._scryptBusy--; }
  }

  /** One registration at a time, so two requests for the same name cannot both pass the "taken?" check. */
  register(input) {
    const run = this._registerQueue.then(() => this._register(input));
    this._registerQueue = run.catch(() => undefined);
    return run;
  }

  async _register({ username, password }) {
    this._load();
    if (!USERNAME_RX.test(String(username || ''))) throw Object.assign(new Error('Username: 3–32 letters, numbers, dots, dashes or underscores.'), { status: 400 });
    if (typeof password !== 'string' || password.length < 8 || password.length > 256) throw Object.assign(new Error('Password must be at least 8 characters.'), { status: 400 });
    if (this._findUser(username)) throw Object.assign(new Error('That username is taken.'), { status: 409 });
    const salt = crypto.randomBytes(16);
    const dk = await this._hash(password, salt);
    const user = {
      id: crypto.randomUUID(), username, createdAt: Date.now(),
      salt: b64(salt), kdf: { N: KDF.N, r: KDF.r, p: KDF.p }, verifier: sha256(dk.subarray(0, 32)),
    };
    this.users.push(user);
    this._write('users.json', { version: 1, users: this.users });
    this._write(`vault-${user.id}.json`, seal(dk.subarray(32), { keys: [], createdAt: Date.now() }));
    logger.info('Account created', { user: user.id });
    return this.publicUser(user);
  }

  async login({ username, password, remember = false, ip = '', agent = '' }) {
    this._load();
    const throttleKey = `${ip}|${String(username || '').toLowerCase()}`;
    const ipKey = `ip|${ip}`;
    this._throttle(throttleKey, ipKey);
    const user = this._findUser(username);
    // Derive even for unknown users so response time does not reveal which names exist.
    const salt = user ? Buffer.from(user.salt, 'base64') : crypto.randomBytes(16);
    const dk = await this._hash(String(password || ''), salt);
    const ok = user && crypto.timingSafeEqual(Buffer.from(sha256(dk.subarray(0, 32))), Buffer.from(user.verifier));
    if (!ok) {
      this._fail(throttleKey);
      this._fail(ipKey, FAIL_LIMIT.ip);
      throw Object.assign(new Error('Wrong username or password.'), { status: 401 });
    }
    this._failures.delete(throttleKey);
    user.lastLoginAt = Date.now();
    this._write('users.json', { version: 1, users: this.users });
    return this._startSession(user, dk.subarray(32), { remember, agent });
  }

  _startSession(user, vaultKey, { remember, agent }) {
    const token = crypto.randomBytes(32);
    const session = {
      token: b64url(token), userId: user.id, username: user.username, vaultKey: Buffer.from(vaultKey),
      createdAt: Date.now(), lastSeenAt: Date.now(), deviceId: null,
    };
    let wire = `s1.${session.token}`;
    if (remember) {
      const secret = crypto.randomBytes(32);
      const device = {
        id: crypto.randomUUID(), tokenHash: sha256(session.token), userId: user.id,
        wrapped: seal(wrapKey(secret), { k: b64(vaultKey) }),
        createdAt: Date.now(), expiresAt: Date.now() + DEVICE_TTL_MS, lastSeenAt: Date.now(),
        agent: String(agent || '').slice(0, 160),
      };
      this.devices.push(device);
      this._write('devices.json', this.devices);
      session.deviceId = device.id;
      wire = `s1.${session.token}.${b64url(secret)}`;
    }
    this.sessions.set(session.token, session);
    this._attach(session);
    return { token: wire, user: this.publicUser(user), maxAgeMs: remember ? DEVICE_TTL_MS : 0 };
  }

  /** Session for a wire token, restoring a remembered device after a restart. */
  resolve(wire) {
    this._load();
    const m = /^s1\.([A-Za-z0-9_-]{20,})(?:\.([A-Za-z0-9_-]{20,}))?$/.exec(String(wire || ''));
    if (!m) return null;
    const [, token, secret] = m;
    let s = this.sessions.get(token);
    if (s) {
      if (Date.now() - s.lastSeenAt > SESSION_IDLE_MS && !s.deviceId) { this._end(s); return null; }
      s.lastSeenAt = Date.now();
      return s;
    }
    if (!secret) return null;
    const device = this.devices.find((d) => d.tokenHash === sha256(token));
    if (!device || device.expiresAt < Date.now()) return null;
    const user = this.users.find((u) => u.id === device.userId);
    if (!user) return null;
    let vaultKey;
    try {
      vaultKey = Buffer.from(open(wrapKey(Buffer.from(secret, 'base64url')), device.wrapped).k, 'base64');
    } catch (e) {
      return null;   // wrong secret: forged or tampered token
    }
    s = { token, userId: user.id, username: user.username, vaultKey, createdAt: Date.now(), lastSeenAt: Date.now(), deviceId: device.id };
    device.lastSeenAt = Date.now();
    this.sessions.set(token, s);
    this._attach(s);
    return s;
  }

  logout(wire) {
    const m = /^s1\.([A-Za-z0-9_-]+)/.exec(String(wire || ''));
    if (!m) return false;
    const s = this.sessions.get(m[1]);
    const tokenHash = sha256(m[1]);
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.tokenHash !== tokenHash);
    if (this.devices.length !== before) this._write('devices.json', this.devices);
    if (s) this._end(s);
    return true;
  }

  _end(s) {
    this.sessions.delete(s.token);
    s.vaultKey.fill(0);
    const n = (this._attached.get(s.userId) || 1) - 1;
    if (n <= 0) {
      this._attached.delete(s.userId);
      if (this.onSignedOut) this.onSignedOut(s.userId);
    } else {
      this._attached.set(s.userId, n);
    }
  }

  _attach(s) {
    const n = this._attached.get(s.userId) || 0;
    this._attached.set(s.userId, n + 1);
    if (n !== 0 || !this.onKeysChanged) return;
    try {
      this.onKeysChanged(s.userId, this.keys(s));
    } catch (e) {
      // A vault that will not decrypt is a damaged file, not a reason to refuse sign-in.
      logger.error('Could not open key vault', { user: s.userId, error: e.message });
    }
  }

  _vault(s) {
    const box = this._read(`vault-${s.userId}.json`, null);
    if (!box) return { keys: [] };
    return open(s.vaultKey, box);
  }

  _saveVault(s, vault) {
    this._write(`vault-${s.userId}.json`, seal(s.vaultKey, vault));
    if (this.onKeysChanged) this.onKeysChanged(s.userId, vault.keys);
  }

  /** Decrypted keys. Server-side only — never sent to a client unmasked. */
  keys(s) { return this._vault(s).keys || []; }

  addKey(s, { provider, key, label = '' }) {
    const vault = this._vault(s);
    vault.keys = vault.keys || [];
    if (vault.keys.some((k) => k.provider === provider && k.key === key)) {
      throw Object.assign(new Error('That key is already saved to your account.'), { status: 409 });
    }
    const entry = { id: crypto.randomUUID(), provider, key, label: String(label || '').slice(0, 60), addedAt: Date.now() };
    vault.keys.push(entry);
    this._saveVault(s, vault);
    return entry;
  }

  removeKey(s, keyId) {
    const vault = this._vault(s);
    const before = (vault.keys || []).length;
    vault.keys = (vault.keys || []).filter((k) => k.id !== keyId);
    if (vault.keys.length === before) return false;
    this._saveVault(s, vault);
    return true;
  }

  async changePassword(s, { current, next }) {
    const user = this.users.find((u) => u.id === s.userId);
    if (!user) throw Object.assign(new Error('Account not found.'), { status: 404 });
    if (typeof next !== 'string' || next.length < 8) throw Object.assign(new Error('New password must be at least 8 characters.'), { status: 400 });
    const throttleKey = `password|${user.id}`;
    this._throttle(throttleKey);
    const dk = await this._hash(String(current || ''), Buffer.from(user.salt, 'base64'));
    if (!crypto.timingSafeEqual(Buffer.from(sha256(dk.subarray(0, 32))), Buffer.from(user.verifier))) {
      this._fail(throttleKey, FAIL_LIMIT.password);
      throw Object.assign(new Error('Current password is wrong.'), { status: 401 });
    }
    this._failures.delete(throttleKey);
    const vault = this._vault(s);
    const salt = crypto.randomBytes(16);
    const ndk = await this._hash(next, salt);
    user.salt = b64(salt);
    user.verifier = sha256(ndk.subarray(0, 32));
    this._write('users.json', { version: 1, users: this.users });
    // Re-key the vault and end every other session: their wrapped keys are stale now.
    s.vaultKey = Buffer.from(ndk.subarray(32));
    this._write(`vault-${user.id}.json`, seal(s.vaultKey, vault));
    this.devices = this.devices.filter((d) => d.userId !== user.id);
    this._write('devices.json', this.devices);
    for (const other of [...this.sessions.values()]) if (other.userId === user.id && other !== s) this._end(other);
    if (s.deviceId) s.deviceId = null;
    return true;
  }

  signedInUsers() {
    return [...new Set([...this.sessions.values()].map((s) => s.userId))];
  }
}

const accounts = new Accounts();
module.exports = accounts;
module.exports.Accounts = Accounts;
module.exports.seal = seal;
module.exports.open = open;

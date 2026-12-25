#!/usr/bin/env node
'use strict';

// ─── One version for the whole project ───────────────────────────────────────
// package.json holds the version. The lockfile, the desktop app
// (desktop/swarm_desktop/__init__.py), the phone app (mobile/pubspec.yaml) and CHANGELOG.md
// follow it, and a release tag must match it.
//
//   node scripts/version.js check [vX.Y.Z]  the versions agree (and match the tag, if given)
//   node scripts/version.js ready           check, plus: CHANGELOG.md has an [Unreleased] entry
//   node scripts/version.js sync            copy package.json's version into the apps, and turn
//                                           [Unreleased] into that release, dated today
//   node scripts/version.js notes [vX.Y.Z]  that release's changelog section (the release notes)
//
// `npm version <patch|minor|major>` runs `ready` before the bump and `sync` after it, then
// commits and tags; `git push --follow-tags` starts the release build. See README.md.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');
const LOCK = path.join(ROOT, 'package-lock.json');
const APP = path.join(ROOT, 'desktop', 'swarm_desktop', '__init__.py');
const PUBSPEC = path.join(ROOT, 'mobile', 'pubspec.yaml');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const APP_VERSION = /^__version__ = "([^"]*)"$/m;
const PUBSPEC_VERSION = /^version: *(\S+)$/m;
// A section runs from its heading to the next heading, the link definitions, or the end.
const END = String.raw`(?=^## \[|^\[[^\]]+\]:\s|(?![\s\S]))`;

const read = (f) => fs.readFileSync(f, 'utf8');
const version = () => JSON.parse(read(PKG)).version;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The phone app's version: X.Y.Z+build, where build (Android's versionCode, iOS's
 *  CFBundleVersion) is major*10000 + minor*100 + patch, so it rises with every release. */
function mobileVersion(v) {
  const [major, minor, patch] = v.split(/[.+-]/).map(Number);
  return `${v.split('+')[0]}+${major * 10000 + minor * 100 + patch}`;
}

function fail(msg) {
  console.error(`version: ${msg}`);
  process.exit(1);
}

/** The body of a changelog section ('Unreleased' or a version), or null if there is none. */
function section(text, name) {
  const m = text.match(new RegExp(String.raw`^## \[${escape(name)}\][^\n]*\n([\s\S]*?)${END}`, 'm'));
  return m ? m[1].trim() : null;
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function check(tag) {
  const v = version();
  const problems = [];
  if (!SEMVER.test(v)) problems.push(`package.json has "${v}", which is not X.Y.Z (semver)`);
  const lock = JSON.parse(read(LOCK));
  if (lock.version !== v) problems.push(`package-lock.json has ${lock.version}`);
  if (lock.packages?.['']?.version !== v) problems.push(`package-lock.json (packages[""]) has ${lock.packages?.['']?.version}`);
  const app = (read(APP).match(APP_VERSION) || [])[1];
  if (app !== v) problems.push(`desktop/swarm_desktop/__init__.py has ${app}`);
  const mobile = (read(PUBSPEC).match(PUBSPEC_VERSION) || [])[1];
  if (mobile !== mobileVersion(v)) problems.push(`mobile/pubspec.yaml has ${mobile} (expected ${mobileVersion(v)})`);
  if (tag) {
    if (tag !== `v${v}`) problems.push(`the tag is ${tag}, but the version is ${v} (expected v${v})`);
    if (section(read(CHANGELOG), v) === null) problems.push(`CHANGELOG.md has no [${v}] section`);
  }
  if (problems.length) fail(`package.json is at ${v}, but:\n  - ${problems.join('\n  - ')}`);
  console.log(`version ${v}: package.json, package-lock.json, the desktop app and the phone app agree${tag ? `, and match ${tag}` : ''}`);
}

function ready() {
  check();
  if (!section(read(CHANGELOG), 'Unreleased')) {
    fail('CHANGELOG.md has nothing under [Unreleased]. Describe what changed there, then run npm version again.');
  }
}

function sync() {
  const v = version();
  const app = read(APP);
  if (!APP_VERSION.test(app)) fail(`no __version__ line in ${path.relative(ROOT, APP)}`);
  fs.writeFileSync(APP, app.replace(APP_VERSION, `__version__ = "${v}"`));
  const pubspec = read(PUBSPEC);
  if (!PUBSPEC_VERSION.test(pubspec)) fail(`no version line in ${path.relative(ROOT, PUBSPEC)}`);
  fs.writeFileSync(PUBSPEC, pubspec.replace(PUBSPEC_VERSION, () => `version: ${mobileVersion(v)}`));

  let log = read(CHANGELOG);
  if (section(log, v) === null) {
    const entries = section(log, 'Unreleased');
    if (!entries) fail('CHANGELOG.md has nothing under [Unreleased] to release.');
    const previous = (log.match(/^## \[(\d[^\]]*)\]/m) || [])[1];
    // Replacer functions, so a "$&" or "$1" in the entries is kept as written.
    log = log.replace(new RegExp(String.raw`^## \[Unreleased\][^\n]*\n[\s\S]*?${END}`, 'm'),
      () => `## [Unreleased]\n\n## [${v}] - ${today()}\n\n${entries}\n\n`);
    const repo = (log.match(/^\[Unreleased\]:\s*(\S+?)\/compare\//m) || [])[1];
    if (repo) {
      const link = previous ? `${repo}/compare/v${previous}...v${v}` : `${repo}/releases/tag/v${v}`;
      log = log.replace(/^\[Unreleased\]:.*$/m, () => `[Unreleased]: ${repo}/compare/v${v}...HEAD\n[${v}]: ${link}`);
    }
    fs.writeFileSync(CHANGELOG, log);
  }
  console.log(`version ${v}: desktop app, phone app and CHANGELOG.md updated`);
}

/** Joins hard-wrapped lines: the release page would show each wrap as a line break. */
function unwrap(md) {
  const out = [];
  for (const line of md.split('\n')) {
    const prev = out.length ? out[out.length - 1] : '';
    const opensBlock = /^\s*([-*+] |\d+\. |#|>|\||```|---)/.test(line);
    if (line.trim() && prev.trim() && !opensBlock && !/^\s*(#|```|---)/.test(prev)) out[out.length - 1] = `${prev} ${line.trim()}`;
    else out.push(line);
  }
  return out.join('\n');
}

function notes(tag) {
  const v = (tag || version()).replace(/^v/, '');
  const log = read(CHANGELOG);
  let body = section(log, v);
  if (!body) fail(`CHANGELOG.md has no [${v}] section`);
  const repo = (log.match(/^\[Unreleased\]:\s*(\S+?)\/compare\//m) || [])[1];
  body = unwrap(body);
  // Relative links point into the repo, which the release page is not.
  if (repo) body = body.replace(/\]\((?!https?:|#|mailto:)([^)]+)\)/g, (_, p) => `](${repo}/blob/v${v}/${p})`);
  console.log(`${body}

---

**Downloads:** macOS (Apple Silicon) \`Swarm-IDE-${v}-macOS-arm64.dmg\` · Windows (x64) \`Swarm-IDE-${v}-Windows-x64-Setup.exe\`, or the portable \`.zip\` · Android \`Swarm-Dispatch-${v}-Android.apk\`. \`SHA256SUMS.txt\` lists a checksum for each file.${repo ? ` First launch: see [Get started](${repo}/blob/v${v}/README.md#get-started). iPhone: see [the phone app](${repo}/blob/v${v}/mobile/README.md#install).` : ''}`);
}

const commands = { check, ready, sync, notes };
const [cmd, arg] = process.argv.slice(2);
if (!commands[cmd]) {
  console.error('usage: node scripts/version.js check [vX.Y.Z] | ready | sync | notes [vX.Y.Z]');
  process.exit(2);
}
commands[cmd](arg);

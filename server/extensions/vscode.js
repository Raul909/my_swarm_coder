'use strict';

// ─── VS Code color themes ────────────────────────────────────────────────────
// A VS Code extension can't run here (it is written against VS Code's API), but a color
// theme is only data: a JSON file of UI colors and TextMate token colors, listed under
// contributes.themes in the extension's package.json. That covers most of what people
// install from the VS Code Marketplace and Open VSX, and it maps well onto Swarm's theme
// format (public/js/themes.js): background, text, accent, syntax and terminal colors.

const fs = require('fs');
const path = require('path');

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** JSON with comments and trailing commas, as VS Code writes theme files. */
function parseJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += text[++i] || ''; } else if (c === '"') inStr = false;
    } else if (c === '"') { inStr = true; out += c; }
    else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; }
    else if (c === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; }
    else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function rgb(hex) {
  let s = hex.slice(1);
  if (s.length <= 4) s = [...s].map((x) => x + x).join('');
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)).concat(s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1);
}
const hex6 = ([r, g, b]) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** A color as opaque #rrggbb: a translucent one is laid over `under`. */
function solid(color, under) {
  if (typeof color !== 'string' || !HEX.test(color)) return null;
  const [r, g, b, a] = rgb(color);
  if (a >= 0.999 || !under) return hex6([r, g, b]);
  const [ur, ug, ub] = rgb(under);
  return hex6([r * a + ur * (1 - a), g * a + ug * (1 - a), b * a + ub * (1 - a)]);
}

function luminance(hex) {
  const [r, g, b] = rgb(hex).slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** A theme file, with any "include" (a base theme it extends) merged underneath. */
function loadThemeFile(file, root, depth = 0) {
  const json = parseJsonc(fs.readFileSync(file, 'utf8'));
  if (json.include && depth < 3) {
    const inc = path.resolve(path.dirname(file), json.include);
    if (inc.startsWith(root + path.sep) && fs.existsSync(inc)) {
      const base = loadThemeFile(inc, root, depth + 1);
      json.colors = { ...(base.colors || {}), ...(json.colors || {}) };
      json.tokenColors = [...(Array.isArray(base.tokenColors) ? base.tokenColors : []), ...(Array.isArray(json.tokenColors) ? json.tokenColors : [])];
      json.type = json.type || base.type;
    }
  }
  return json;
}

// Which TextMate scopes stand for each of Swarm's syntax colors, best first.
const SCOPES = {
  comment: ['comment', 'punctuation.definition.comment'],
  keyword: ['keyword.control', 'keyword', 'storage.type', 'storage'],
  string: ['string.quoted', 'string'],
  number: ['constant.numeric', 'constant.language', 'constant'],
  function: ['entity.name.function', 'support.function', 'meta.function-call'],
  type: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class', 'storage.type'],
  property: ['variable.other.property', 'support.type.property-name', 'meta.object-literal.key', 'variable.other.object.property'],
  tag: ['entity.name.tag'],
  attribute: ['entity.other.attribute-name'],
  operator: ['keyword.operator'],
};

function syntaxFrom(tokenColors, bg) {
  const rules = [];
  for (const r of Array.isArray(tokenColors) ? tokenColors : []) {
    const fg = r && r.settings && r.settings.foreground;
    if (!fg || !r.scope) continue;
    const scopes = (Array.isArray(r.scope) ? r.scope : String(r.scope).split(',')).map((s) => s.trim()).filter(Boolean);
    rules.push({ scopes, fg });
  }
  const out = {};
  for (const [key, wanted] of Object.entries(SCOPES)) {
    for (const want of wanted) {
      let best = null;
      for (const r of rules) {
        for (const s of r.scopes) {
          if (s.includes(' ')) continue;   // descendant selectors are too specific to stand for the whole category
          if ((want === s || want.startsWith(`${s}.`) || s.startsWith(`${want}.`)) && (!best || Math.abs(s.length - want.length) < best.d)) {
            best = { fg: r.fg, d: Math.abs(s.length - want.length) };
          }
        }
      }
      const c = best && solid(best.fg, bg);
      if (c) { out[key] = c; break; }
    }
  }
  return out;
}

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

/** One VS Code theme file as a Swarm theme. */
function convertTheme(json, { label, uiTheme }) {
  const c = json.colors || {};
  const bg = solid(c['editor.background'], '#000000') || solid(c['sideBar.background'], '#000000');
  // Light or dark: what the background actually is. Theme files sometimes say otherwise
  // (Tokyo Night Light's says "dark"); without a background, the package's uiTheme decides.
  const typeHint = uiTheme || json.type || '';
  const light = bg ? luminance(bg) > 0.35 : /light|^vs$/i.test(typeHint);
  const base = bg || (light ? '#ffffff' : '#1e1e1e');
  const text = solid(c['editor.foreground'], base) || solid(c.foreground, base) || (light ? '#333333' : '#d4d4d4');
  const pick = (...keys) => { for (const k of keys) { const v = solid(c[k], base); if (v) return v; } return null; };
  // The accent is the theme's highlight color: the first candidate that stands out from
  // the background (3:1), since some themes use a muted gray for buttons.
  const candidates = ['activityBarBadge.background', 'focusBorder', 'button.background', 'textLink.foreground', 'progressBar.background', 'editorCursor.foreground']
    .map((k) => solid(c[k], base)).filter(Boolean);
  const accent = candidates.find((x) => contrastRatio(x, base) >= 3) || candidates[0] || (light ? '#005fb8' : '#3794ff');
  const colors = { bg: base, text, accent };
  const optional = {
    surface1: pick('sideBar.background', 'editorGroupHeader.tabsBackground'),
    surface2: pick('input.background', 'dropdown.background', 'editorWidget.background'),
    text3: pick('editorLineNumber.foreground', 'descriptionForeground'),
    link: pick('textLink.foreground'),
    selection: pick('editor.selectionBackground'),
  };
  for (const [k, v] of Object.entries(optional)) if (v && v !== base) colors[k] = v;
  // Line numbers are often too faint for muted text; the page derives a readable one instead.
  if (colors.text3 && Math.abs(luminance(colors.text3) - luminance(base)) < 0.12) delete colors.text3;
  const terminal = {};
  const ansi = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
  for (const n of ansi) {
    const v = solid(c[`terminal.ansi${n}`], base); if (v) terminal[n.toLowerCase()] = v;
    const b = solid(c[`terminal.ansiBright${n}`], base); if (b) terminal[`bright${n}`] = b;
  }
  if (Object.keys(terminal).length) {
    terminal.background = solid(c['terminal.background'], base) || base;
    terminal.foreground = solid(c['terminal.foreground'], base) || text;
    terminal.cursor = solid(c['terminalCursor.foreground'], base) || solid(c['editorCursor.foreground'], base) || accent;
  }
  const theme = { id: slug(label) || 'theme', label: String(label || json.name || 'Theme').slice(0, 60), type: light ? 'light' : 'dark', colors, syntax: syntaxFrom(json.tokenColors, base) };
  if (terminal.background && Object.keys(terminal).length >= 11) theme.terminal = terminal;
  return theme;
}

/** Does the package.json in this folder list color themes? */
function hasThemes(dir) {
  try { return !!parseJsonc(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).contributes.themes.length; } catch (e) { return false; }
}

/** A VS Code extension folder with color themes → a Swarm extension manifest. */
function convertPackage(dir) {
  const pkg = parseJsonc(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const list = (pkg.contributes && pkg.contributes.themes) || [];
  if (!Array.isArray(list) || !list.length) {
    throw Object.assign(new Error('This is a VS Code extension, but not a color theme. Swarm can install VS Code color themes; other VS Code extensions need VS Code itself.'), { status: 400 });
  }
  const root = path.resolve(dir);
  const themes = [];
  const seen = new Set();
  for (const t of list.slice(0, 20)) {
    const file = path.resolve(root, String(t.path || ''));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) continue;
    let json;
    try { json = loadThemeFile(file, root); } catch (e) { continue; }
    const theme = convertTheme(json, { label: t.label || json.name || pkg.displayName, uiTheme: t.uiTheme });
    while (seen.has(theme.id)) theme.id = `${theme.id}-2`;
    seen.add(theme.id);
    themes.push(theme);
  }
  if (!themes.length) throw Object.assign(new Error('No readable color theme was found in this extension.'), { status: 400 });
  const publisher = slug(pkg.publisher) || 'vscode';
  const repo = pkg.repository && (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository.url);
  const homepage = [pkg.homepage, repo].map((u) => String(u || '').replace(/^git\+/, '').replace(/\.git$/, '')).find((u) => /^https?:\/\//.test(u));
  return {
    id: `${publisher}.${slug(pkg.name) || 'theme'}`,
    name: String(pkg.displayName || pkg.name || 'VS Code theme').slice(0, 60),
    version: String(pkg.version || '0.0.0').slice(0, 20),
    publisher: String(pkg.publisher || 'VS Code').slice(0, 60),
    description: String(pkg.description || '').slice(0, 300),
    license: pkg.license ? String(pkg.license).slice(0, 40) : undefined,
    homepage,
    categories: ['Themes'],
    convertedFrom: 'VS Code',
    contributes: { themes },
  };
}

module.exports = { convertPackage, convertTheme, hasThemes, parseJsonc, solid };

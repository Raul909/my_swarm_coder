// ─── Color themes ────────────────────────────────────────────────────────────
// A theme is a handful of colors: background, text, accent, and the syntax colors used
// by the editor, code blocks in answers and the terminal. Everything else (surfaces,
// borders, muted text, washes) is derived from those, so a theme from an extension or a
// converted VS Code theme only needs a few values to cover the whole workbench.
//
// Swarm Dark and Swarm Light are the stylesheet's own tokens (style.css); every other
// theme sets the same variables on the root element.

import { storage } from './ui.js';
import { getPrefs } from './prefs.js';

// ── Color math ───────────────────────────────────────────────────────────────
function parse(c) {
  let s = String(c || '').trim().replace('#', '');
  if (s.length === 3 || s.length === 4) s = [...s].map((x) => x + x).join('');
  const n = (i) => parseInt(s.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), s.length === 8 ? n(6) / 255 : 1];
}
const toHex = (rgb) => `#${rgb.slice(0, 3).map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')}`;
/** a → b by t (0..1). */
export const mix = (a, b, t) => { const x = parse(a); const y = parse(b); return toHex(x.map((v, i) => v + (y[i] - v) * t)); };
const rgba = (c, alpha) => { const [r, g, b] = parse(c); return `rgba(${r}, ${g}, ${b}, ${alpha})`; };
function luminance(c) {
  const [r, g, b] = parse(c).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// ── Built-in themes ──────────────────────────────────────────────────────────
const SWARM_DARK_TERM = {
  background: '#111110', foreground: '#e9e8e3', cursor: '#8ccf2e', cursorAccent: '#111110', selectionBackground: 'rgba(57,135,229,0.35)',
  black: '#1a1a19', red: '#f07178', green: '#a5d6a7', yellow: '#ffcb6b', blue: '#82aaff', magenta: '#c792ea', cyan: '#80cbc4', white: '#c3c2b7',
  brightBlack: '#6f6e69', brightRed: '#ff8a8f', brightGreen: '#c3e88d', brightYellow: '#ffe082', brightBlue: '#a5c3ff', brightMagenta: '#ddb4f6', brightCyan: '#a7e4dc', brightWhite: '#ffffff',
};
const SWARM_LIGHT_TERM = {
  background: '#f6f6f3', foreground: '#1d1d1b', cursor: '#3f7d00', cursorAccent: '#f6f6f3', selectionBackground: 'rgba(42,120,214,0.25)',
  black: '#1d1d1b', red: '#c62828', green: '#2e7d32', yellow: '#8a6100', blue: '#1c5cab', magenta: '#8e3fa5', cyan: '#00796b', white: '#c3c2b7',
  brightBlack: '#6f6e69', brightRed: '#d84343', brightGreen: '#3f8f2f', brightYellow: '#a77400', brightBlue: '#2a78d6', brightMagenta: '#a352c2', brightCyan: '#0f8f80', brightWhite: '#0b0b0b',
};
const SOLARIZED_SYNTAX = { keyword: '#859900', function: '#268bd2', string: '#2aa198', number: '#d33682', type: '#b58900', property: '#6c71c4', tag: '#268bd2', attribute: '#b58900', operator: '#859900' };

export const BUILT_IN = [
  { id: 'swarm-dark', label: 'Swarm Dark', type: 'dark', base: true, source: 'Built in',
    colors: { bg: '#111110', surface1: '#1a1a19', surface2: '#222220', text: '#f3f2ee', accent: '#8ccf2e' },
    syntax: { keyword: '#c792ea', function: '#82aaff', string: '#a5d6a7', number: '#f78c6c', comment: '#8f8d86', type: '#ffcb6b', property: '#80cbc4', tag: '#f07178' },
    terminal: SWARM_DARK_TERM },
  { id: 'swarm-light', label: 'Swarm Light', type: 'light', base: true, source: 'Built in',
    colors: { bg: '#f6f6f3', surface1: '#fcfcfb', surface2: '#f0efeb', text: '#0b0b0b', accent: '#3f7d00' },
    syntax: { keyword: '#7a3e9d', function: '#1c5cab', string: '#2e7d32', number: '#b5501c', comment: '#6f6e69', type: '#8a6100', property: '#00796b', tag: '#c62828' },
    terminal: SWARM_LIGHT_TERM },
  { id: 'solarized-dark', label: 'Solarized Dark', type: 'dark', source: 'Built in',
    colors: { bg: '#002b36', surface1: '#073642', text: '#93a1a1', accent: '#268bd2', link: '#2aa198' },
    syntax: { ...SOLARIZED_SYNTAX, comment: '#7b8f93' } },
  { id: 'solarized-light', label: 'Solarized Light', type: 'light', source: 'Built in',
    colors: { bg: '#fdf6e3', surface1: '#fffbee', surface2: '#eee8d5', text: '#3e4e53', accent: '#268bd2', accentInk: '#ffffff', link: '#1d6fa5' },
    syntax: { ...SOLARIZED_SYNTAX, keyword: '#677600', string: '#1f7a73', type: '#8a6800', comment: '#6c7f85' } },
  { id: 'high-contrast', label: 'High Contrast', type: 'dark', source: 'Built in',
    colors: { bg: '#000000', surface1: '#0a0a0a', surface2: '#161616', surface3: '#262626', surface4: '#3a3a3a', text: '#ffffff', text2: '#f0f0f0', text3: '#cfcfcf',
      accent: '#ffd23f', link: '#7cc7ff', border: '#ffffff59', border2: '#ffffffa6', selection: '#264f78' },
    syntax: { keyword: '#ff9cf5', function: '#7cc7ff', string: '#a8f08a', number: '#ffc27a', comment: '#b0b0b0', type: '#ffe066', property: '#7ff0e0', tag: '#ff8f8f' } },
];

let extensionThemes = [];
/** Themes contributed by enabled extensions (see js/extensions.js). */
export function setExtensionThemes(list) { extensionThemes = (list || []).filter((t) => t && t.id && t.colors && t.colors.bg && t.colors.text && t.colors.accent); }
export const allThemes = () => [...BUILT_IN, ...extensionThemes.filter((t) => !BUILT_IN.some((b) => b.id === t.id))];
export const getTheme = (id) => allThemes().find((t) => t.id === id) || null;

export const systemIsLight = () => window.matchMedia('(prefers-color-scheme: light)').matches;

/** The theme the preferences call for right now. */
export function currentThemeDef() {
  const a = getPrefs().appearance;
  const id = a.followSystem ? (systemIsLight() ? a.lightTheme : a.darkTheme) : a.theme;
  return getTheme(id) || getTheme(a.followSystem && systemIsLight() ? 'swarm-light' : 'swarm-dark');
}

// ── Tokens ───────────────────────────────────────────────────────────────────
/** Every CSS variable for a theme, derived from its few colors. */
export function tokens(t) {
  const c = t.colors;
  const dark = t.type !== 'light';
  const { bg, text, accent } = c;
  const s = t.syntax || {};
  const text2 = c.text2 || mix(text, bg, dark ? 0.2 : 0.24);
  let text3 = c.text3 || mix(text, bg, 0.44);
  // Muted text stays readable: step it toward the text color until it reaches 4.5:1.
  for (let k = 0.4; !c.text3 && contrast(text3, bg) < 4.5 && k > 0; k -= 0.04) text3 = mix(text, bg, k);
  const link = c.link || s.function || accent;
  const syn = {
    keyword: s.keyword || accent, function: s.function || link, string: s.string || mix(text, accent, 0.5),
    number: s.number || accent, comment: s.comment || text3, type: s.type || s.keyword || accent,
    property: s.property || s.function || link, tag: s.tag || s.keyword || accent,
    attribute: s.attribute || s.property || s.function || link, operator: s.operator || text2,
  };
  return {
    '--bg': bg,
    '--surface-1': c.surface1 || (dark ? mix(bg, text, 0.04) : mix(bg, '#ffffff', 0.6)),
    '--surface-2': c.surface2 || mix(bg, text, dark ? 0.075 : 0.035),
    '--surface-3': c.surface3 || mix(bg, text, dark ? 0.115 : 0.075),
    '--surface-4': c.surface4 || mix(bg, text, dark ? 0.17 : 0.14),
    '--border': c.border || rgba(text, dark ? 0.09 : 0.1),
    '--border-2': c.border2 || rgba(text, dark ? 0.16 : 0.18),
    '--text': text, '--text-2': text2, '--text-3': text3,
    '--accent': accent,
    '--accent-ink': c.accentInk || (contrast('#0b0b0b', accent) >= contrast('#ffffff', accent) ? '#0b0b0b' : '#ffffff'),
    '--accent-wash': rgba(accent, dark ? 0.14 : 0.11),
    '--link': link,
    '--selection': c.selection || rgba(link, dark ? 0.32 : 0.22),
    '--grid': c.surface3 || mix(bg, text, dark ? 0.115 : 0.075),
    '--axis': c.surface4 || mix(bg, text, dark ? 0.17 : 0.14),
    '--shadow': `0 12px 32px rgba(0, 0, 0, ${dark ? 0.5 : 0.14}), 0 0 0 1px var(--border)`,
    ...Object.fromEntries(Object.entries(syn).map(([k, v]) => [`--syn-${k}`, v])),
  };
}

/** The terminal's palette: the theme's own, or one made from its syntax colors. */
export function terminalTheme(t) {
  if (t.terminal && t.terminal.background) return t.terminal;
  const v = tokens(t);
  const dark = t.type !== 'light';
  const lift = (c) => mix(c, dark ? '#ffffff' : '#000000', 0.22);
  const ansi = {
    black: dark ? v['--surface-2'] : t.colors.text, red: v['--syn-tag'], green: v['--syn-string'], yellow: v['--syn-type'],
    blue: v['--syn-function'], magenta: v['--syn-keyword'], cyan: v['--syn-property'], white: dark ? v['--text-2'] : v['--surface-4'],
  };
  return {
    background: t.colors.bg, foreground: t.colors.text, cursor: t.colors.accent, cursorAccent: t.colors.bg, selectionBackground: v['--selection'],
    ...ansi,
    brightBlack: v['--text-3'], brightRed: lift(ansi.red), brightGreen: lift(ansi.green), brightYellow: lift(ansi.yellow),
    brightBlue: lift(ansi.blue), brightMagenta: lift(ansi.magenta), brightCyan: lift(ansi.cyan), brightWhite: dark ? '#ffffff' : '#000000',
    ...(t.terminal || {}),
  };
}

// ── Applying ─────────────────────────────────────────────────────────────────
const applied = new Set();

function setVars(type, vars, id) {
  const root = document.documentElement;
  for (const k of applied) root.style.removeProperty(k);
  applied.clear();
  root.dataset.theme = type === 'light' ? 'light' : 'dark';
  root.dataset.themeId = id;
  for (const [k, v] of Object.entries(vars || {})) { root.style.setProperty(k, v); applied.add(k); }
  const light = type === 'light';
  const link = document.getElementById('hljs-theme');
  if (link) link.href = `/vendor/hljs/styles/${light ? 'github' : 'github-dark'}.min.css`;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = (vars && vars['--bg']) || (light ? '#f6f6f3' : '#111110');
}

export function applyTheme(t) {
  const vars = t.base ? {} : tokens(t);
  setVars(t.type, vars, t.id);
  storage.set('themeCache', { id: t.id, type: t.type, vars });
}

/** At start-up, before preferences and extensions have loaded: the last theme shown. */
export function applyCachedTheme() {
  const c = storage.get('themeCache', null);
  if (c && c.id) setVars(c.type, c.vars, c.id);
}

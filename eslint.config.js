'use strict';

// ESLint flat config.
//
// The repo had no linter. To keep Rahul's review small, every rule of the recommended set is a
// WARNING for the existing code (nothing in server/, public/, scripts/ is edited in this
// slice), and an ERROR for the files that are new in slice S1 and for any file a later slice
// lists in `strictFiles`. When a slice cleans a file, it adds the file to `strictFiles`.
// `npm run lint` fails on errors only; the warning count is printed so it can fall over time.

const js = require('@eslint/js');
const globals = require('globals');

const strictFiles = [
  'eslint.config.js',
  'test/**/*.js',
  'scripts/ci.js',
  'scripts/browser-available.js',
  'server/utils/atomic-json.js',
  'server/utils/safe-id.js',
];

/** Same rules as recommended, but warnings. */
const asWarnings = Object.fromEntries(
  Object.entries(js.configs.recommended.rules).map(([name, level]) => {
    const off = level === 'off' || level === 0 || (Array.isArray(level) && (level[0] === 'off' || level[0] === 0));
    return [name, off ? 'off' : 'warn'];
  }),
);

module.exports = [
  {
    ignores: [
      'node_modules/**', '.swarm/**', '.opencode/**', '.serena/**',
      'desktop/**', 'mobile/**', 'docs/**', 'results/**', '**/*.min.js',
    ],
  },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
    rules: asWarnings,
  },
  {
    files: ['public/**/*.js'],
    languageOptions: {
      sourceType: 'module', // public/js are ES modules loaded by the browser
      globals: {
        ...globals.browser,
        hljs: 'readonly', marked: 'readonly', DOMPurify: 'readonly', CodeMirror: 'readonly',
        Terminal: 'readonly', FitAddon: 'readonly', WebLinksAddon: 'readonly', WebglAddon: 'readonly',
      },
    },
  },
  {
    files: strictFiles,
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: js.configs.recommended.rules,
  },
];

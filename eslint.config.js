// ESLint flat config for the SFU server, its scripts and its tests.
//
// Tuned to find defects (undefined references, duplicate keys, unreachable
// code, broken comparisons), not to enforce style. Formatting is not linted.
//
// `npm run lint` fails on errors only; `npm run lint:strict` also fails on
// warnings. The SDK packages (packages/), the UI app (ui/), the Python
// services and the deprecated shim have their own toolchains and are ignored.
//
// Floating promises are NOT detected: core ESLint cannot see whether an
// expression is a promise. That needs typescript-eslint's type-aware
// `no-floating-promises` with a tsconfig/jsconfig that includes src/
// (checkJs or allowJs) and parserOptions.projectService.

const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    ignores: [
      '**/node_modules/**',
      'ui/**',
      'packages/**',
      'services/**',
      'web-broadcast-shim/**',
      '.ui-components/**',
      'public/**',
      '.tmp/**',
      'tmp/**',
      '.cache/**',
      '.claude/**',
      'coverage/**',
      'dist/**',
      '**/dist/**',
      'test-output/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },

  js.configs.recommended,

  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
  },

  {
    files: ['**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  {
    files: ['**/*.js', '**/*.cjs', '**/*.mjs'],
    linterOptions: {
      // Existing directives name rules from other configs (no-console,
      // no-await-in-loop, global-require, ...) that are not enabled here;
      // reporting each as "unused" is noise, not signal.
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      // Defects: fail the build.
      'no-undef': 'error',
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-dupe-class-members': 'error',
      'no-func-assign': 'error',
      'no-import-assign': 'error',
      'no-const-assign': 'error',
      'no-self-assign': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
      'no-cond-assign': ['error', 'except-parens'],
      'no-constant-binary-expression': 'error',
      'no-loss-of-precision': 'error',
      'getter-return': 'error',
      'no-setter-return': 'error',
      'no-async-promise-executor': 'error',
      'no-fallthrough': 'error',
      'no-redeclare': 'error',
      'no-shadow-restricted-names': 'error',
      'no-this-before-super': 'error',
      'no-unused-private-class-members': 'error',

      // Too noisy / not defects in this codebase.
      'require-atomic-updates': 'off',
      'no-prototype-builtins': 'off',

      // Hygiene: reported, not fatal.
      'no-unused-vars': ['warn', {
        vars: 'all',
        args: 'after-used',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'all',
        caughtErrorsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
        ignoreRestSiblings: true,
      }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-useless-catch': 'warn',
      'no-useless-escape': 'warn',
    },
  },

  // Playwright tests and smokes: Node files whose page.evaluate /
  // addInitScript callbacks run inside the browser page.
  {
    files: ['test/browser/**', 'test/browser-smokes/**', 'test/e2e/**'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
];

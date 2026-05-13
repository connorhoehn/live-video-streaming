// ESLint v9 flat config — migrated from .eslintrc.js (hub#126).
//
// Mirrors the prior config exactly: typescript-eslint recommended on top of
// eslint:recommended, with @typescript-eslint/no-explicit-any → 'warn' and
// the underscore-prefix ignore patterns on no-unused-vars.

import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import globals from 'globals';

export default [
  js.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2020,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.jest,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      // TypeScript handles undefined references via the compiler; the
      // `no-undef` core rule duplicates that and false-positives on
      // TS-internal namespaces like `NodeJS.Timeout`.
      'no-undef': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      // src/controlplane/ is internal scaffolding on a removal track.
      // Library code must not import from it — consumers only see src/index.ts.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/controlplane/**'],
              message:
                'src/controlplane/ is internal scaffolding scheduled for removal. ' +
                'Do not import it from library code. See CONTRIBUTING.md.',
            },
          ],
        },
      ],
    },
  },
  // src/controlplane/ and src/cli/ are allowed to import within themselves.
  {
    files: ['src/controlplane/**/*.ts', 'src/cli/**/*.ts'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
];

// Root ESLint flat config for OMP v.2 monorepo.
// Core/contracts runtime code must stay environment-agnostic (no Node APIs, no DOM).
import eslint from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const environmentAgnosticMessage =
  'Core/contracts runtime code must be environment-agnostic (no Node APIs).';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/src/generated/**',
      '**/node_modules/**',
      '.superpowers/**',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Node-run tooling (codegen scripts, CI checks): Node globals are fine
    // here; the environment-agnostic restriction below covers core/contracts.
    files: ['**/*.mjs'],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: ['contracts/**/*.ts', 'core/**/*.ts'],
    ignores: ['**/*.test.ts', '**/generated/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['node:*', 'fs', 'path'], message: environmentAgnosticMessage },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'document', message: environmentAgnosticMessage },
        { name: 'window', message: environmentAgnosticMessage },
      ],
    },
  },
  {
    // RN native tooling (metro/babel configs are CJS .js): Node globals allowed.
    files: ['apps/mobile/**/*.{js,cjs}'],
    languageOptions: { globals: globals.node },
    rules: {
      // metro/babel configs are CJS by design: Metro and Babel load them with require().
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
);

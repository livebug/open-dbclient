/**
 * ESLint flat configuration.
 *
 * Deliberately small. TypeScript already covers types and unused symbols through `tsc --noEmit`, so
 * the rules kept here are the ones the compiler cannot see: unreachable code, duplicate `case`
 * labels, `debugger` left in, and `==` where `===` was meant (`smart` still allows `== null`, which
 * is the one comparison that is meant to cover both null and undefined).
 *
 * `@typescript-eslint/no-unused-vars` is off for the same reason `tsc` covers it: a second, differently
 * configured opinion only produces noise.
 */

import tseslint from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';

export default [
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      'no-debugger': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      eqeqeq: ['error', 'smart'],
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
];

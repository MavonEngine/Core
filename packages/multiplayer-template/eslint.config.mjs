// eslint.config.mjs
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import antfu from '@antfu/eslint-config'

const root = dirname(fileURLToPath(import.meta.url))

// The client's and the server's code are each linted against their own tsconfig, so the rules that need types know
// where an `any` comes from
const typeAware = ['client', 'server'].map(dir => ({
  name: `game/type-aware/${dir}`,
  files: [`${dir}/src/**/*.{ts,tsx}`],
  languageOptions: {
    parserOptions: {
      project: join(root, dir, 'tsconfig.json'),
      tsconfigRootDir: join(root, dir),
    },
  },
  rules: {
    // `any` that arrives without being written: JSON.parse, untyped libraries
    'ts/no-unsafe-argument': 'error',
    'ts/no-unsafe-assignment': 'error',
    'ts/no-unsafe-call': 'error',
    'ts/no-unsafe-member-access': 'error',
    'ts/no-unsafe-return': 'error',
    // Promises: a rejection nobody awaits or catches is lost, a promise where a boolean or a void callback goes is a bug
    'ts/no-floating-promises': 'error',
    'ts/no-misused-promises': 'error',
    // A switch over a union or an enum handles all of it, or says what it does with the rest
    'ts/switch-exhaustiveness-check': [
      'error',
      { considerDefaultExhaustiveForUnions: true },
    ],
    // No `[object Object]` or `undefined` in a message by accident
    'ts/restrict-template-expressions': 'error',
  },
}))

export default antfu(
  {
    ignores: ['client/public/**'],
    rules: {
      'no-console': 'error',
      '@typescript-eslint/method-signature-style': ['error', 'method'],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      'ts/no-explicit-any': 'error',
    },
  },
  ...typeAware,
)

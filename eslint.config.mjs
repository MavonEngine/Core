// eslint.config.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import antfu from '@antfu/eslint-config'

const root = dirname(fileURLToPath(import.meta.url))

// Every workspace with a tsconfig.check.json (src and tests), from the root
// package.json's workspace globs. Each one's src and tests are linted against
// its own program, so the rules that need types know where an `any` comes from.
function workspaces() {
  const { workspaces: globs } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const dirs = []
  for (const glob of globs) {
    if (!glob.endsWith('/*')) {
      dirs.push(glob)
      continue
    }
    const parent = glob.slice(0, -2)
    for (const name of readdirSync(join(root, parent)))
      dirs.push(`${parent}/${name}`)
  }
  return dirs.filter(dir => existsSync(join(root, dir, 'tsconfig.check.json')))
}

const typeAware = workspaces().flatMap(dir => [{
  name: `mavonengine/type-aware/${dir}`,
  files: [`${dir}/{src,tests}/**/*.{ts,tsx}`],
  // Vitest's bench API isn't vitest 5's: these don't compile, so they are left out of the check program
  ignores: [`${dir}/**/*.bench.ts`],
  languageOptions: {
    parserOptions: {
      project: join(root, dir, 'tsconfig.check.json'),
      tsconfigRootDir: join(root, dir),
    },
  },
  rules: {
    // `any` that arrives without being written: JSON.parse, untyped libraries, mocks
    'ts/no-unsafe-argument': 'error',
    'ts/no-unsafe-assignment': 'error',
    'ts/no-unsafe-call': 'error',
    'ts/no-unsafe-member-access': 'error',
    'ts/no-unsafe-return': 'error',
    // Promises: a rejection nobody awaits or catches is lost, a promise where a boolean or a void callback goes is a bug
    'ts/no-floating-promises': 'error',
    'ts/no-misused-promises': 'error',
    // A switch over a union or an enum handles all of it, or says what it does with the rest
    'ts/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
    // No `[object Object]` or `undefined` in a message by accident
    'ts/restrict-template-expressions': 'error',
  },
}, {
  name: `mavonengine/type-aware/${dir}/tests`,
  files: [`${dir}/tests/**/*.{ts,tsx}`],
  ignores: [`${dir}/**/*.bench.ts`],
  rules: {
    // Vitest types its asymmetric matchers (expect.any(), expect.stringContaining()) as `any`, so they fit any
    // expected value: assigning one is fine. Using an `any` in a test is still an error
    'ts/no-unsafe-assignment': 'off',
    // Tests reach private and protected members typed, as `server['commandBuffer']`, not through `as any`
    'dot-notation': 'off',
    'ts/dot-notation': ['error', { allowKeywords: true, allowPrivateClassPropertyAccess: true, allowProtectedClassPropertyAccess: true }],
  },
}])

export default antfu(
  {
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
  {
    // vitest 4+ invokes vi.fn() implementations with `new` when the mock is
    // constructed, so constructor mocks must be function expressions, not arrows.
    files: ['**/tests/**'],
    rules: {
      'prefer-arrow-callback': 'off',
    },
  },
)

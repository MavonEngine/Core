import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  // Declarations come from tsc: tsup's dts build sets baseUrl, which TypeScript 7 rejects
  dts: false,
  clean: true,
  removeNodeProtocol: false,
  // The analytics plugin is the project's own install, never a copy bundled in here
  external: ['@mavonengine/analytics'],
})

import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      main: 'src/main.ts',
      renderer: 'src/renderer.ts',
      react: 'src/react.ts',
      testing: 'src/testing.ts',
    },
    format: ['esm', 'cjs'],
    fixedExtension: true,
    target: 'es2022',
    platform: 'neutral',
    dts: true,
    deps: {
      neverBundle: ['electron', 'mutative', 'node:async_hooks', 'node:module', 'react'],
    },
    clean: true,
  },
  {
    // Build preload as a self-contained bundle with zero relative chunk imports
    // so sandboxed Electron preloads never break on internal chunk resolution.
    entry: {
      preload: 'src/preload.ts',
    },
    format: ['esm', 'cjs'],
    fixedExtension: true,
    target: 'es2022',
    platform: 'neutral',
    dts: true,
    deps: {
      neverBundle: ['electron'],
    },
    clean: false,
  },
])

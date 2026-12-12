import { build } from 'tsdown'

await build({
  config: false,
  entry: {
    preload: 'tests/e2e/fixture/preload.ts',
  },
  format: ['cjs'],
  fixedExtension: true,
  platform: 'node',
  target: 'es2022',
  outDir: 'tests/e2e/generated',
  clean: true,
  dts: false,
  deps: {
    neverBundle: ['electron'],
  },
})

await build({
  config: false,
  entry: {
    renderer: 'tests/e2e/fixture/renderer-app.tsx',
  },
  format: ['iife'],
  platform: 'browser',
  target: 'es2022',
  outDir: 'tests/e2e/generated',
  clean: false,
  dts: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  deps: {
    alwaysBundle: [/.*/],
    onlyBundle: false,
  },
})

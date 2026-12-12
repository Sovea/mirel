import assert from 'node:assert/strict'
import { access, readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const require = createRequire(import.meta.url)

// 1. Verify every declared export file exists on disk.
for (const exportValue of Object.values(packageJson.exports)) {
  if (typeof exportValue === 'string') {
    await access(resolve(root, exportValue))
    continue
  }
  for (const condition of ['import', 'require']) {
    await access(resolve(root, exportValue[condition].default))
    await access(resolve(root, exportValue[condition].types))
  }
}

// 2. Verify ESM + CJS loading for root, main (in plain Node without mocking electron), renderer, react, and testing.
const rootEsm = await import('@sovea/mirel')
const rootCjs = require('@sovea/mirel')
for (const { MirelError } of [rootEsm, rootCjs]) {
  const error = new MirelError('UNEXPECTED', 'Example')
  assert.ok(error instanceof Error)
  assert.equal(error.name, 'MirelError')
}

const mainEsm = await import('@sovea/mirel/main')
const mainCjs = require('@sovea/mirel/main')
for (const mod of [mainEsm, mainCjs]) {
  assert.equal(typeof mod.createStore, 'function')
  assert.equal(typeof mod.createScopedStore, 'function')
  assert.equal(typeof mod.configureMain, 'function')
  assert.equal(typeof mod.createRuntime, 'function')
  assert.equal(typeof mod.getActionContext, 'function')
  assert.equal(typeof mod.MainStore, 'function')
  assert.equal(typeof mod.MainScopedStore, 'function')
}

const rendererEsm = await import('@sovea/mirel/renderer')
const rendererCjs = require('@sovea/mirel/renderer')
for (const mod of [rendererEsm, rendererCjs]) {
  assert.equal(typeof mod.createStore, 'function')
  assert.equal(typeof mod.createScopedStore, 'function')
  assert.equal(typeof mod.configureRenderer, 'function')
  assert.equal(typeof mod.resetRendererConfig, 'function')
  assert.equal(typeof mod.createBridgeTransport, 'function')
  assert.equal(typeof mod.RendererStore, 'function')
}

const reactEsm = await import('@sovea/mirel/react')
const reactCjs = require('@sovea/mirel/react')
for (const mod of [reactEsm, reactCjs]) {
  assert.equal(typeof mod.createStore, 'function')
  assert.equal(typeof mod.createScopedStore, 'function')
  assert.equal(typeof mod.useShallow, 'function')
  assert.equal(typeof mod.configureRenderer, 'function')
  assert.equal(typeof mod.resetRendererConfig, 'function')
}

const testingEsm = await import('@sovea/mirel/testing')
const testingCjs = require('@sovea/mirel/testing')
assert.equal(typeof testingEsm.createTestRuntime, 'function')
assert.equal(typeof testingCjs.createTestRuntime, 'function')

// React and vanilla entry points must use the same registry in both module formats.
for (const [main, renderer, react, testing] of [
  [mainEsm, rendererEsm, reactEsm, testingEsm],
  [mainCjs, rendererCjs, reactCjs, testingCjs],
]) {
  const host = main.createStore('shared', { autoRegister: false, state: { count: 0 } })
  const env = testing.createTestRuntime({ stores: [host] })
  const transport = env.createTransport()
  const a = renderer.createStore('shared', { transport })
  const b = react.createStore('shared', { transport })
  try {
    a.subscribe(() => {})
    b.subscribe(() => {})
    await Promise.all([a.ready(), b.ready()])
    assert.equal(a.getState(), b.getState())
    a.dispose()
    host.set({ count: 1 })
    await Promise.resolve()
    assert.equal(b.getState().count, 1)
  } finally {
    b.dispose()
    env.dispose()
  }
}

// 3. Verify dependency isolation across entry points.
const rootGraph = await collectRelativeGraph(resolve(root, 'dist/index.mjs'))
for (const source of rootGraph.values()) {
  assert.doesNotMatch(source, /from\s+["'](?:react|electron|zustand|mutative)["']/)
}

const mainGraph = await collectRelativeGraph(resolve(root, 'dist/main.mjs'))
for (const source of mainGraph.values()) {
  assert.doesNotMatch(source, /from\s+["'](?:electron|react|zustand|zustand\/vanilla)["']/)
}

const rendererGraph = await collectRelativeGraph(resolve(root, 'dist/renderer.mjs'))
for (const source of rendererGraph.values()) {
  assert.doesNotMatch(source, /from\s+["'](?:react|electron|zustand|zustand\/vanilla|mutative)["']/)
}

const reactGraph = await collectRelativeGraph(resolve(root, 'dist/react.mjs'))
for (const source of reactGraph.values()) {
  assert.doesNotMatch(source, /from\s+["'](?:electron|zustand|zustand\/vanilla|mutative)["']/)
}

const testingGraph = await collectRelativeGraph(resolve(root, 'dist/testing.mjs'))
for (const source of testingGraph.values()) {
  assert.doesNotMatch(source, /from\s+["'](?:electron|react|zustand|zustand\/vanilla)["']/)
}

// 4. Verify preload is self-contained (zero relative chunk imports; only external 'electron').
const preloadEsmSource = await readFile(resolve(root, 'dist/preload.mjs'), 'utf8')
const preloadCjsSource = await readFile(resolve(root, 'dist/preload.cjs'), 'utf8')
assert.doesNotMatch(preloadEsmSource, /from\s+["']\.\//)
assert.doesNotMatch(preloadCjsSource, /require\(["']\.\//)
assert.match(preloadEsmSource, /\bcreateBridge\b/)
assert.match(preloadEsmSource, /\bexposeBridge\b/)

// 5. Verify all emitted declaration files (entries + chunks) never expose Mutative Patch or private wire types.
const distFiles = await readdir(resolve(root, 'dist'))
const dtsFiles = distFiles.filter((file) => file.endsWith('.d.mts') || file.endsWith('.d.cts'))
assert.ok(dtsFiles.length >= 12, 'expected declaration files for all entries')
for (const dtsFile of dtsFiles) {
  const dts = await readFile(resolve(root, 'dist', dtsFile), 'utf8')
  assert.doesNotMatch(dts, /from\s+["']mutative["']/, `${dtsFile} leaked mutative`)
  assert.doesNotMatch(dts, /from\s+["']zustand/, `${dtsFile} leaked zustand`)
  assert.doesNotMatch(dts, /\bWireChange\b/, `${dtsFile} leaked WireChange`)
  assert.doesNotMatch(dts, /\bMutativePatch/, `${dtsFile} leaked MutativePatch`)
  assert.doesNotMatch(dts, /\bPROTOCOL_VERSION\b/, `${dtsFile} leaked PROTOCOL_VERSION`)
  assert.doesNotMatch(dts, /\bRendererRequest\b/, `${dtsFile} leaked RendererRequest`)
  assert.doesNotMatch(dts, /\bRequestResult\b/, `${dtsFile} leaked RequestResult`)
  assert.doesNotMatch(dts, /\bSubscribeRequest\b/, `${dtsFile} leaked SubscribeRequest`)
  assert.doesNotMatch(dts, /\bActionRequest\b/, `${dtsFile} leaked ActionRequest`)
  assert.doesNotMatch(dts, /\bActionResultMessage\b/, `${dtsFile} leaked ActionResultMessage`)
  assert.doesNotMatch(dts, /\bBridgeApi\b/, `${dtsFile} leaked BridgeApi`)
}

async function collectRelativeGraph(entry, graph = new Map()) {
  if (graph.has(entry)) return graph
  const source = await readFile(entry, 'utf8')
  graph.set(entry, source)
  const imports = source.matchAll(/(?:from\s+|import\s*)["'](\.\/.+?)["']/g)
  for (const match of imports) {
    await collectRelativeGraph(resolve(entry, '..', match[1]), graph)
  }
  return graph
}

const { app, BrowserWindow } = require('electron')
const { join } = require('node:path')
const { configureMain, createScopedStore, createStore, getActionContext } = require('@sovea/mirel/main')

let waitStartedCount = 0
let waitAbortedCount = 0
const benchmark = process.env.MIREL_BENCH === '1'

const host = createStore('e2e-store', {
  state: {
    count: 0,
    other: 0,
    items: [],
    map: new Map(),
    set: new Set(),
    updatedAt: new Date(0),
    bytes: new Uint8Array([1, 2]),
  },
  actions: (set, get) => ({
    increment(amount) {
      set({ count: get().count + amount })
      return get().count
    },
    setOther(value) {
      set({ other: value })
    },
    prependItem(item) {
      set((draft) => {
        draft.items.unshift(item)
      })
    },
    updateCollections() {
      set((draft) => {
        draft.map.set(null, 42)
        draft.map.set('k', 7)
        draft.set.add('alpha')
        draft.updatedAt = new Date(12345)
        draft.bytes = new Uint8Array([9, 8, 7])
      })
    },
    denied() {},
    wait() {
      waitStartedCount += 1
      const { signal } = getActionContext()
      return new Promise((_resolve, reject) => {
        if (signal.aborted) {
          waitAbortedCount += 1
          reject(new Error('aborted'))
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            waitAbortedCount += 1
            reject(new Error('aborted'))
          },
          { once: true },
        )
      })
    },
  }),
})

createScopedStore('e2e-doc', {
  state: (id) => ({ id, text: '', edits: 0 }),
  actions: (set, get) => ({
    append(chunk) {
      set((draft) => {
        draft.text += chunk
        draft.edits += 1
      })
      return get().text
    },
  }),
})

app.whenReady().then(run).catch(fail)

async function run() {
  let messages = 0
  // Upgrades any auto-booted default runtime cleanly inside app.whenReady().
  const runtime = configureMain({
    authorize: (context) => context.action !== 'denied',
    diagnostics: benchmark
      ? undefined
      : (event) => {
          if (event.type === 'commit:flush') messages += event.messages
        },
  })
  const first = createWindow()
  const second = createWindow()

  await Promise.all([load(first), load(second)])
  await Promise.all([
    execute(first, 'ready()'),
    execute(second, 'ready()'),
    execute(first, 'docReady("doc-1")'),
    execute(second, 'docReady("doc-1")'),
    execute(second, 'docReady("doc-2")'),
  ])

  await execute(first, 'verifySharing()')
  if (benchmark) {
    await execute(first, 'measureActions(20)')
    const samples = await execute(first, 'measureActions(200)')
    await waitUntil(async () => (await execute(second, 'getSnapshot()')).revision === host.revision)
    samples.sort((a, b) => a - b)
    const ms = (p) => samples[Math.ceil(samples.length * p) - 1]
    console.log(
      JSON.stringify({
        electron: process.versions.electron,
        windows: 2,
        samples: samples.length,
        p50Ms: ms(0.5),
        p95Ms: ms(0.95),
        p99Ms: ms(0.99),
        mainMaxRssKiB: process.resourceUsage().maxRSS,
      }),
    )
    runtime.dispose()
    app.exit(0)
    return
  }

  await execute(first, 'increment(2)')
  await waitUntil(async () => {
    const [a, b] = await Promise.all([execute(first, 'getSnapshot()'), execute(second, 'getSnapshot()')])
    return (
      a.count === 2 &&
      b.count === 2 &&
      a.revision === b.revision &&
      a.phase === 'ready' &&
      b.phase === 'ready'
    )
  })

  assert(messages === 2, 'expected one reported commit message per window')

  // Selector precision: mutating unrelated field must not re-render count, phase, or shallow components.
  const beforeOther = await execute(first, 'getSnapshot()')
  await execute(first, 'setOther(99)')
  const afterOther = await execute(first, 'getSnapshot()')
  assert(afterOther.other === 99, 'other did not update')
  assert(afterOther.countRenders === beforeOther.countRenders, 'unrelated update re-rendered count component')
  assert(afterOther.phaseRenders === beforeOther.phaseRenders, 'unrelated update re-rendered phase component')
  assert(
    afterOther.shallowRenders === beforeOther.shallowRenders,
    'unrelated update re-rendered useShallow component',
  )

  // Scoped store multi-window sync & isolation.
  await execute(first, 'docAppend("doc-1", "hello")')
  await waitUntil(async () => {
    const [a, b] = await Promise.all([execute(first, 'getSnapshot()'), execute(second, 'getSnapshot()')])
    return a.doc1Text === 'hello' && b.doc1Text === 'hello' && b.doc2Text === ''
  })

  // Unshift splice + Map(null) + Set + Date + Uint8Array round-trip across real Electron IPC.
  await execute(first, 'prependItem("first")')
  await execute(first, 'prependItem("second")')
  await execute(first, 'updateCollections()')
  await waitUntil(async () => {
    const b = await execute(second, 'getSnapshot()')
    return (
      b.items[0] === 'second' &&
      b.items[1] === 'first' &&
      b.mapNull === 42 &&
      b.mapKey === 7 &&
      b.setHas === true &&
      b.updatedAtMs === 12345 &&
      b.bytes.join(',') === '9,8,7'
    )
  })

  // Authorization check.
  const denied = await execute(first, 'denied()')
  assert(denied.ok === false && denied.code === 'FORBIDDEN', 'authorize did not deny action')

  // Client-initiated AbortSignal cancels Main handler via CANCEL_ACTION.
  const cancelled = await execute(first, 'waitAndCancel()')
  assert(cancelled.code === 'ABORTED', `expected ABORTED, got ${cancelled.code}`)
  await waitUntil(() => waitAbortedCount >= 1)

  // Reload recovery via Snapshot.
  await second.reload()
  await execute(second, 'ready()')
  const reloaded = await execute(second, 'getSnapshot()')
  assert(reloaded.count === 2 && reloaded.mapNull === 42, 'reload did not recover Snapshot')

  // Main disconnect -> stale -> client resync() recovery.
  runtime.disconnect(second.webContents.id)
  await waitUntil(async () => (await execute(second, 'getSnapshot()')).phase === 'stale')
  await execute(first, 'increment(3)')
  await execute(second, 'resync()')
  await waitUntil(async () => {
    const b = await execute(second, 'getSnapshot()')
    return b.phase === 'ready' && b.count === 5
  })

  const recoveredCount = await execute(first, 'verifyRecovery()')
  assert(recoveredCount === 6 && host.getState().count === 6, 'recovery changed the write count')
  await waitUntil(async () => (await execute(second, 'getSnapshot()')).count === recoveredCount)

  // Window destruction aborts in-flight action.
  const startedBeforeDestroy = waitStartedCount
  const abortedBeforeDestroy = waitAbortedCount
  const pendingWait = execute(second, 'wait()').catch(() => undefined)
  await waitUntil(() => waitStartedCount > startedBeforeDestroy)
  second.destroy()
  await waitUntil(() => waitAbortedCount > abortedBeforeDestroy)
  void pendingWait

  first.destroy()
  runtime.dispose()
  console.log('MIREL_E2E_CJS_OK')
  app.exit(0)
}

function createWindow() {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(__dirname, '../generated/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.webContents.on('did-fail-load', (_event, code, description) =>
    log(`did-fail-load:${code}:${description}`),
  )
  window.webContents.on('preload-error', (_event, path, error) =>
    log(`preload-error:${path}:${error.message}`),
  )
  return window
}

function load(window) {
  return window.loadFile(join(__dirname, 'renderer.html'), { hash: benchmark ? '' : 'diagnostics' })
}

function execute(window, expression) {
  return window.webContents.executeJavaScript(`window.mirelE2E.${expression}`)
}

async function waitUntil(predicate, timeout = 8000) {
  const started = Date.now()
  while (!(await predicate())) {
    if (Date.now() - started > timeout) throw new Error('main wait timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function fail(error) {
  console.error(error?.stack || error)
  app.exit(1)
}

function log(message) {
  process.stdout.write(`[e2e-cjs] ${message}\n`)
}

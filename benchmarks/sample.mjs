import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const { createStore } = require(resolve(process.argv[2], 'main.cjs'))
const { createTestRuntime } = require(resolve(process.argv[2], 'testing.cjs'))
const samples = 2000
const warmup = 2000
const scenarios = []

for (const mode of ['partial', 'draft']) {
  for (const records of [100, 10_000]) {
    for (const windows of [1, 4, 16]) scenarios.push({ mode, records, windows })
  }
  scenarios.push({ mode, records: 0, windows: 10, stores: 100 })
}
scenarios.push(
  { mode: 'capture', records: 100, windows: 0 },
  { mode: 'wide', records: 0, windows: 0 },
  { mode: 'batch', records: 100, windows: 4, writes: 32 },
  { mode: 'deep', records: 10_000, windows: 4 },
  { mode: 'shared', records: 100, windows: 1, handles: 8 },
)

// Seeded Fisher-Yates keeps scenario order identical within a pair.
let seed = Number(process.argv[3])
for (let i = scenarios.length - 1; i > 0; i--) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  const j = Math.floor((seed / 2 ** 32) * (i + 1))
  const tmp = scenarios[i]
  scenarios[i] = scenarios[j]
  scenarios[j] = tmp
}

async function sample({ mode, records, windows, stores = 1, handles = 1, writes = 1 }, warm, count) {
  const hosts = Array.from({ length: stores }, (_, i) =>
    createStore(`test-${i}`, {
      autoRegister: false,
      state:
        mode === 'wide'
          ? { count: 0, ...Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`field${i}`, i])) }
          : { count: 0, records: Array.from({ length: records }, (_, id) => ({ id, value: id })) },
    }),
  )
  const host = hosts[0]
  const runtime = windows ? createTestRuntime({ stores: hosts }) : undefined
  const clients = []
  const times = new Float64Array(count)
  try {
    for (let w = 0; w < windows; w++) {
      const win = runtime.createWindow()
      for (const store of hosts) {
        for (let h = 0; h < handles; h++) {
          const client = win.createStore(store.name)
          const handle = { client, notifications: 0 }
          client.subscribe(() => {
            handle.notifications++
          })
          await client.ready()
          handle.notifications = 0
          if (store === host) clients.push(handle)
        }
      }
    }

    const deep = mode === 'deep'
    const last = records - 1
    for (let i = 0; i < warm + count; i++) {
      const start = performance.now()
      if (mode === 'draft' || !windows) {
        host.set((draft) => {
          draft.count++
        })
      } else if (deep) {
        host.set((draft) => {
          draft.records[last].value++
        })
      } else {
        for (let n = 1; n <= writes; n++) host.set({ count: i * writes + n })
      }
      if (windows) await Promise.resolve()
      const revision = (i + 1) * writes
      if (host.revision !== revision) throw new Error('Unexpected Main revision.')
      for (const { client, notifications } of clients) {
        const state = client.getState()
        if (
          notifications !== i + 1 ||
          client.getStatus().revision !== revision ||
          (deep ? state.records[last].value !== last + revision : state.count !== revision)
        ) {
          throw new Error(`${mode}: client missed revision ${revision} after the microtask flush.`)
        }
      }
      if (i >= warm) times[i - warm] = (performance.now() - start) * 1000
    }
    if (!windows && host.getState().count !== warm + count) throw new Error('Missing Main write.')
    if (!count) return
    times.sort()
    const percentile = (p) => times[Math.ceil((count * p) / 100) - 1]
    return { p50: percentile(50), p95: percentile(95), p99: percentile(99) }
  } finally {
    runtime?.dispose()
    for (const store of hosts) store.dispose()
  }
}

for (const mode of ['partial', 'draft']) {
  await sample({ mode, records: 100, windows: 1 }, 20_000, 0)
}

const results = {}
for (const scenario of scenarios) {
  const { mode, records, windows, stores = 1, handles = 1, writes = 1 } = scenario
  if (handles > 1 && process.argv.includes('--single-client')) continue
  const name = `${mode} ${records}r ${windows}w ${stores}s ${handles}h ${writes}x`
  results[name] = await sample(scenario, windows ? warmup : 10_000, samples)
}
console.log(JSON.stringify(results))

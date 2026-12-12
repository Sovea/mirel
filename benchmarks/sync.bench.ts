import { bench, describe } from 'vitest'
import { applyWireChanges } from '../src/internal/changes'
import type { Commit } from '../src/internal/protocol'
import { createStore, subscribeHostCommits } from '../src/main/store'
import { createTestRuntime } from '../src/testing'

for (const stateSize of [100, 10_000]) {
  for (const windowCount of [1, 4, 16]) {
    describe(`state=${stateSize} windows=${windowCount}`, () => {
      const makeInitialState = () => ({
        scalar: 0,
        records: Array.from({ length: stateSize }, (_, id) => ({ id, value: id })),
        map: new Map(Array.from({ length: Math.min(stateSize, 1_000) }, (_, id) => [String(id), id])),
      })
      const name = `bench-${stateSize}-${windowCount}` as const
      const host = createStore(name, { autoRegister: false, state: makeInitialState() })
      const mirrors = Array.from({ length: windowCount }, () => makeInitialState())
      const captureOnlyHost = createStore(name, { autoRegister: false, state: makeInitialState() })
      const partialCaptureHost = createStore(name, { autoRegister: false, state: makeInitialState() })
      const applyOnlyMirrors = Array.from({ length: windowCount }, () => makeInitialState())
      let applyOnlyValue = 0
      let partialCounter = 0
      let latestCommit: Commit | undefined
      subscribeHostCommits(host, (commit) => {
        latestCommit = commit
      })

      const e2eHost = createStore(name, { autoRegister: false, state: makeInitialState() })
      type E2eStore = typeof e2eHost
      const env = createTestRuntime({ stores: [e2eHost] })
      const clients = Array.from({ length: windowCount }, () => {
        const client = env.createStore<E2eStore>(name, { initialState: makeInitialState() })
        client.subscribe(() => {})
        return client
      })
      const ready = Promise.all(clients.map((client) => client.ready()))

      bench('Main single-field capture (draft)', () => {
        captureOnlyHost.set((draft) => {
          draft.scalar += 1
        })
      })

      bench('Main single-field capture (partial fast path)', () => {
        partialCounter += 1
        partialCaptureHost.set({ scalar: partialCounter })
      })

      bench('ready mirrors single-field apply', () => {
        applyOnlyValue += 1
        const changes = [
          { kind: 'prop' as const, op: 'set' as const, path: ['scalar'], value: applyOnlyValue },
        ]
        for (let index = 0; index < applyOnlyMirrors.length; index += 1) {
          applyOnlyMirrors[index] = applyWireChanges(applyOnlyMirrors[index], changes)
        }
      })

      bench('single-field host capture + mirror apply', () => {
        host.set((draft) => {
          draft.scalar += 1
        })
        if (!latestCommit) throw new Error('missing benchmark commit')
        for (let index = 0; index < mirrors.length; index += 1) {
          mirrors[index] = applyWireChanges(mirrors[index], latestCommit.changes)
        }
      })

      bench('array element update + mirror apply', () => {
        host.set((draft) => {
          draft.records[stateSize - 1].value += 1
        })
        if (!latestCommit) throw new Error('missing benchmark commit')
        for (let index = 0; index < mirrors.length; index += 1) {
          mirrors[index] = applyWireChanges(mirrors[index], latestCommit.changes)
        }
      })

      bench('Map update + mirror apply', () => {
        host.set((draft) => {
          const key = String(Math.min(stateSize, 1_000) - 1)
          draft.map.set(key, (draft.map.get(key) ?? 0) + 1)
        })
        if (!latestCommit) throw new Error('missing benchmark commit')
        for (let index = 0; index < mirrors.length; index += 1) {
          mirrors[index] = applyWireChanges(mirrors[index], latestCommit.changes)
        }
      })

      bench('single-field commit through all ready in-memory windows', async () => {
        await ready
        const scalar = e2eHost.getState().scalar + 1
        const revision = e2eHost.set({ scalar })
        await Promise.resolve()
        for (const client of clients) {
          if (client.getStatus().revision !== revision || client.getState().scalar !== scalar) {
            throw new Error('A renderer missed the benchmark commit.')
          }
        }
      })
    })
  }
}

describe('shared subscriptions, batching and nested edits', () => {
  const host = createStore('workloads', {
    autoRegister: false,
    state: { scalar: 0, records: Array.from({ length: 10_000 }, () => ({ value: 0 })) },
  })
  const env = createTestRuntime({ stores: [host] })
  const win = env.createWindow()
  const clients = Array.from({ length: 8 }, () => win.createStore<typeof host>('workloads'))
  for (const client of clients) client.subscribe(() => {})
  const ready = Promise.all(clients.map((client) => client.ready()))

  for (const writes of [1, 32]) {
    bench(`${writes} partial writes, one flush to eight handles in one window`, async () => {
      await ready
      const start = host.revision
      for (let i = 1; i <= writes; i++) host.set({ scalar: start + i })
      await Promise.resolve()
      for (const client of clients) {
        if (client.getStatus().revision !== start + writes || client.getState()?.scalar !== start + writes) {
          throw new Error('An active handle missed the benchmark batch.')
        }
      }
    })
  }

  bench('nested edit in 10,000 records through all eight handles', async () => {
    await ready
    const revision = host.set((d) => {
      d.records[9999].value++
    })
    await Promise.resolve()
    for (const client of clients) {
      if (
        client.getStatus().revision !== revision ||
        client.getState()?.records[9999].value !== host.getState().records[9999].value
      ) {
        throw new Error('An active handle missed the nested edit.')
      }
    }
  })
})

import {
  type MirelBridge,
  configureRenderer,
  createScopedStore,
  createStore,
  useShallow,
} from '@sovea/mirel/react'
import {
  createBridgeTransport,
  createScopedStore as createRendererScopes,
  createStore as createRendererStore,
} from '@sovea/mirel/renderer'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { type E2EDocStore, type E2EStore, createInitialE2EState } from './shared'

declare global {
  interface Window {
    api: {
      mirel: MirelBridge
    }
    mirelE2E: {
      ready(): Promise<void>
      verifySharing(): Promise<void>
      verifyRecovery(): Promise<number>
      measureActions(iterations: number): Promise<number[]>
      increment(amount: number): Promise<number>
      setOther(value: number): Promise<void>
      prependItem(item: string): Promise<void>
      updateCollections(): Promise<void>
      denied(): Promise<{ ok: true } | { ok: false; code: string }>
      wait(): Promise<void>
      waitAndCancel(): Promise<{ code: string }>
      resync(): void
      docReady(id: string): Promise<void>
      docAppend(id: string, chunk: string): Promise<string>
      getSnapshot(): {
        count: number
        other: number
        items: string[]
        mapNull: number | undefined
        mapKey: number | undefined
        setHas: boolean
        updatedAtMs: number
        bytes: number[]
        phase: string
        revision: number
        ready: boolean
        countRenders: number
        phaseRenders: number
        shallowRenders: number
        doc1Text: string
        doc2Text: string
      }
    }
  }
}

let reportedRecoveries = 0
configureRenderer({
  bridge: () => window.api.mirel,
  diagnostics:
    location.hash === '#diagnostics'
      ? (event) => {
          if (event.type === 'sync:recovery' && event.reason === 'revision-timeout') reportedRecoveries++
        }
      : undefined,
})

const useE2E = createStore<E2EStore>('e2e-store', {
  initialState: createInitialE2EState(),
})

const useDoc = createScopedStore<E2EDocStore>('e2e-doc', {
  initialState: (id) => ({ id, text: '', edits: 0 }),
  idleReleaseMs: 30_000,
})

let countRenders = 0
let phaseRenders = 0
let shallowRenders = 0

function CountDisplay() {
  countRenders += 1
  const count = useE2E((s) => s.count)
  return createElement('div', { id: 'count' }, String(count))
}

function PhaseDisplay() {
  phaseRenders += 1
  const phase = useE2E.useStatus((s) => s.phase)
  const ready = useE2E.useReady()
  return createElement('div', { id: 'phase' }, `${phase}:${ready}`)
}

function ShallowDisplay() {
  shallowRenders += 1
  const pair = useE2E(useShallow((s) => ({ count: s.count, len: s.items.length })))
  return createElement('div', { id: 'shallow' }, `${pair.count}:${pair.len}`)
}

function DocDisplay({ id }: { id: string }) {
  const doc = useDoc.scope(id)
  const text = doc((s) => s.text)
  return createElement('div', { id: `doc-${id}` }, text)
}

function App() {
  return createElement(
    'main',
    null,
    createElement(CountDisplay),
    createElement(PhaseDisplay),
    createElement(ShallowDisplay),
    createElement(DocDisplay, { id: 'doc-1' }),
    createElement(DocDisplay, { id: 'doc-2' }),
  )
}

const rootEl = document.getElementById('root')
if (rootEl) {
  createRoot(rootEl).render(createElement(App))
}

window.mirelE2E = {
  ready: () => useE2E.ready(),
  async verifySharing() {
    const client = createRendererStore<E2EStore>('e2e-store', { bridge: window.api.mirel })
    const docs = createRendererScopes<E2EDocStore>('e2e-doc', { bridge: () => window.api.mirel })
    const doc = docs.get('doc-1')
    const stop = useE2E.subscribe(() => {})
    const stopDoc = useDoc.scope('doc-1').subscribe(() => {})
    try {
      await Promise.all([client.ready(), useE2E.ready(), doc.ready(), useDoc.ready('doc-1')])
      if (client.getState() !== useE2E.getState() || doc.getState() !== useDoc.getState('doc-1')) {
        throw new Error('React and renderer handles did not share their snapshots.')
      }
    } finally {
      client.dispose()
      docs.dispose()
      stop()
      stopDoc()
    }
  },
  async verifyRecovery() {
    // Withhold commit pushes only from this connection. The other window still sees the write.
    const bridge = createBridgeTransport({ bridge: window.api.mirel })
    let recoveries = 0
    const client = createRendererStore<E2EStore>('e2e-store', {
      transport: {
        request(request) {
          if ((request as { type: string }).type === 'RESYNC') recoveries++
          return bridge.request(request)
        },
        listen(listener) {
          return bridge.listen((message) => {
            if ((message as { type: string }).type !== 'COMMITS') listener(message)
          })
        },
      },
    })
    client.subscribe(() => {})
    try {
      await client.ready()
      const count = await client.invoke('increment', [1], { timeoutMs: 8000 })
      if (
        recoveries !== 1 ||
        reportedRecoveries !== recoveries ||
        client.getState()?.count !== count ||
        client.getStatus().phase !== 'ready'
      ) {
        throw new Error('The action did not recover its missing commit with a single snapshot.')
      }
      return count
    } finally {
      client.dispose()
    }
  },
  async measureActions(iterations) {
    const samples: number[] = []
    for (let index = 0; index < iterations; index++) {
      const start = performance.now()
      const count = await useE2E.actions.increment(1)
      samples.push(performance.now() - start)
      if (count !== useE2E.getState().count) throw new Error('Commit was not visible at action settlement.')
    }
    return samples
  },
  increment: (amount) => useE2E.actions.increment(amount),
  setOther: (value) => useE2E.actions.setOther(value),
  prependItem: (item) => useE2E.actions.prependItem(item),
  updateCollections: () => useE2E.actions.updateCollections(),
  async denied() {
    try {
      await useE2E.actions.denied()
      return { ok: true }
    } catch (error) {
      return { ok: false, code: (error as { code?: string }).code ?? 'UNKNOWN' }
    }
  },
  wait: () => useE2E.actions.wait(),
  async waitAndCancel() {
    const controller = new AbortController()
    const promise = useE2E.invoke('wait', [], { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 40))
    controller.abort()
    try {
      await promise
      return { code: 'UNEXPECTED_RESOLVE' }
    } catch (error) {
      return { code: (error as { code?: string }).code ?? 'UNKNOWN' }
    }
  },
  resync: () => useE2E.resync(),
  docReady: (id) => useDoc.ready(id),
  docAppend: (id, chunk) => useDoc.actions(id).append(chunk),
  getSnapshot() {
    const state = useE2E.getState()
    const status = useE2E.getStatus()
    return {
      count: state.count,
      other: state.other,
      items: state.items,
      mapNull: state.map.get(null),
      mapKey: state.map.get('k'),
      setHas: state.set.has('alpha'),
      updatedAtMs: state.updatedAt.getTime(),
      bytes: Array.from(state.bytes),
      phase: status.phase,
      revision: status.revision,
      ready: status.phase === 'ready',
      countRenders,
      phaseRenders,
      shallowRenders,
      doc1Text: useDoc.getState('doc-1').text,
      doc2Text: useDoc.getState('doc-2').text,
    }
  },
}

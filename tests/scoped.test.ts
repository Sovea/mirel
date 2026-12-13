import { describe, expect, test, vi } from 'vitest'
import { MirelError } from '../src'
import { createScopedStore as createMainScopedStore } from '../src/main'
import { createBridgeTransport, createScopedStore as createRendererScopedStore } from '../src/renderer'
import { createTestRuntime } from '../src/testing'

describe('Scoped Store end-to-end', () => {
  test('validates scope names, scopeIds, and supports static & factory initial state', () => {
    const staticDoc = createMainScopedStore('static-doc', {
      autoRegister: false,
      state: { title: 'Untitled', count: 0 },
    })
    expect(staticDoc.get('a')).toBeUndefined()
    expect(staticDoc.getOrCreate('a').name).toBe('static-doc:a')
    expect(staticDoc.get('a')?.getState()).toEqual({ title: 'Untitled', count: 0 })

    expect(() => staticDoc.get('')).toThrow(MirelError)
    expect(() => staticDoc.get('bad id')).toThrow(MirelError)
    expect(() => staticDoc.get('dir/sub')).toThrow(MirelError)
    expect(() => staticDoc.get('a:b')).toThrow(MirelError)
    expect(() => createMainScopedStore('has:colon', { autoRegister: false, state: { n: 0 } })).toThrow(
      MirelError,
    )

    const factoryDoc = createMainScopedStore('factory-doc', {
      autoRegister: false,
      state: (scopeId) => ({ id: scopeId, text: `hello:${scopeId}` }),
    })
    expect(factoryDoc.getOrCreate('doc-1').getState()).toEqual({ id: 'doc-1', text: 'hello:doc-1' })
    expect(factoryDoc.getOrCreate('doc-2').getState()).toEqual({ id: 'doc-2', text: 'hello:doc-2' })

    staticDoc.dispose()
    factoryDoc.dispose()
  })

  test('lazily materializes per-scope stores, isolates updates across windows, and supports lifecycle hooks & eviction', async () => {
    const created: string[] = []
    const disposed: string[] = []
    const docs = createMainScopedStore('doc', {
      autoRegister: false,
      state: (scopeId) => ({ id: scopeId, text: `hydrated:${scopeId}:`, edits: 0 }),
      actions: (set, get) => ({
        append(chunk: string) {
          set((draft) => {
            draft.text += chunk
            draft.edits += 1
          })
          return get().text
        },
      }),
      onCreate: (scopeId) => created.push(scopeId),
      onDispose: (scopeId) => disposed.push(scopeId),
    })
    type DocStore = typeof docs

    const env = createTestRuntime({ stores: [docs] })
    const winA = env.createWindow()
    const winB = env.createWindow()
    const clientA = winA.createScopedStore<DocStore>('doc', {
      initialState: (id) => ({ id, text: '', edits: 0 }),
    })
    const clientB = winB.createScopedStore<DocStore>('doc', {
      initialState: (id) => ({ id, text: '', edits: 0 }),
    })

    expect(docs.keys()).toEqual([])

    const doc1A = clientA.get('doc-1')
    const doc1B = clientB.get('doc-1')
    const doc2B = clientB.get('doc-2')

    const seenDoc1A: string[] = []
    const seenDoc1B: string[] = []
    const seenDoc2B: string[] = []
    const unsub1A = doc1A.subscribe((s) => seenDoc1A.push(s.text))
    const unsub1B = doc1B.subscribe((s) => seenDoc1B.push(s.text))
    const unsub2B = doc2B.subscribe((s) => seenDoc2B.push(s.text))

    await Promise.all([doc1A.ready(), doc1B.ready(), doc2B.ready()])
    expect(docs.keys().sort()).toEqual(['doc-1', 'doc-2'])
    expect(created).toEqual(['doc-1', 'doc-2'])
    expect(doc1A.getState().text).toBe('hydrated:doc-1:')
    expect(doc2B.getState().text).toBe('hydrated:doc-2:')

    seenDoc1A.length = 0
    seenDoc1B.length = 0
    seenDoc2B.length = 0

    await expect(doc1A.actions.append('world')).resolves.toBe('hydrated:doc-1:world')
    expect(doc1A.getState().text).toBe('hydrated:doc-1:world')
    expect(doc1B.getState().text).toBe('hydrated:doc-1:world')
    expect(doc2B.getState().text).toBe('hydrated:doc-2:')
    expect(seenDoc1A).toEqual(['hydrated:doc-1:world'])
    expect(seenDoc1B).toEqual(['hydrated:doc-1:world'])
    expect(seenDoc2B).toEqual([])

    expect(docs.evict('doc-1')).toBe(true)
    expect(docs.has('doc-1')).toBe(false)
    expect(disposed).toEqual(['doc-1'])
    expect(doc1A.getStatus().phase).toBe('stale')
    expect(doc1B.getStatus().phase).toBe('stale')
    expect(doc2B.getStatus().phase).toBe('ready')

    doc1A.resync()
    await doc1A.ready()
    expect(docs.has('doc-1')).toBe(true)
    expect(doc1A.getState().text).toBe('hydrated:doc-1:')

    unsub1A()
    unsub1B()
    unsub2B()
    clientA.dispose()
    clientB.dispose()
    env.dispose()
    docs.dispose()
    expect(disposed.sort()).toEqual(['doc-1', 'doc-1', 'doc-2'])
  })

  test('enforces authorize() strictly BEFORE lazy materialization and never materializes on UNSUBSCRIBE or CANCEL_ACTION', async () => {
    const created: string[] = []
    const secrets = createMainScopedStore('secret', {
      autoRegister: false,
      state: { value: 0 },
      actions: (set, get) => ({
        bump() {
          set({ value: get().value + 1 })
          return get().value
        },
      }),
      onCreate: (scopeId) => created.push(scopeId),
    })
    type SecretStore = typeof secrets

    const env = createTestRuntime({
      stores: [secrets],
      authorize: ({ store }) => store === 'secret:allowed',
    })
    const win = env.createWindow()
    const client = win.createScopedStore<SecretStore>('secret', {
      initialState: { value: 0 },
    })

    const deniedClient = client.get('forbidden')
    await expect(deniedClient.ready()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(secrets.has('forbidden')).toBe(false)
    expect(created).toEqual([])

    await expect(deniedClient.actions.bump()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(secrets.has('forbidden')).toBe(false)
    expect(created).toEqual([])

    await expect(
      win.transport.request({
        type: 'UNSUBSCRIBE',
        subscriptionId: 'unused-subscription',
        protocolVersion: 1,
        contractVersion: 1,
        store: 'secret:allowed',
      }),
    ).resolves.toEqual({ ok: true })
    await win.transport.request({
      type: 'CANCEL_ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'secret:allowed',
      commandId: 'ghost-cmd',
    })
    expect(secrets.has('allowed')).toBe(false)
    expect(created).toEqual([])

    const allowedClient = client.get('allowed')
    await expect(allowedClient.actions.bump()).resolves.toBe(1)
    expect(secrets.has('allowed')).toBe(true)
    expect(created).toEqual(['allowed'])

    client.dispose()
    env.dispose()
  })

  test('evicts idle scoped stores on both Main (idleTtlMs) and Renderer (idleReleaseMs)', async () => {
    vi.useFakeTimers()
    let resolveSlow: (() => void) | undefined
    const docs = createMainScopedStore('ttl-doc', {
      autoRegister: false,
      idleTtlMs: 100,
      state: { value: 0 },
      actions: (set, get) => ({
        async slow() {
          await new Promise<void>((resolve) => {
            resolveSlow = resolve
          })
          set({ value: get().value + 10 })
          return get().value
        },
        ping() {
          set({ value: get().value + 1 })
          return get().value
        },
      }),
    })
    type TtlDocStore = typeof docs

    const env = createTestRuntime({ stores: [docs] })
    const win = env.createWindow()
    const scopedClient = win.createScopedStore<TtlDocStore>('ttl-doc', {
      initialState: { value: 0 },
      idleReleaseMs: 120,
    })

    const slowPromise = scopedClient.get('one-shot').actions.slow()
    await Promise.resolve()
    expect(docs.has('one-shot')).toBe(true)
    expect(scopedClient.has('one-shot')).toBe(true)

    await vi.advanceTimersByTimeAsync(250)
    expect(docs.has('one-shot')).toBe(true)
    expect(scopedClient.has('one-shot')).toBe(true)

    resolveSlow?.()
    await expect(slowPromise).resolves.toBe(10)
    await vi.advanceTimersByTimeAsync(99)
    expect(docs.has('one-shot')).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(docs.has('one-shot')).toBe(false)
    expect(scopedClient.has('one-shot')).toBe(true)
    await vi.advanceTimersByTimeAsync(20)
    expect(scopedClient.has('one-shot')).toBe(false)

    const doc = scopedClient.get('sticky')
    const unsub1 = doc.subscribe(() => {})
    await doc.ready()
    expect(docs.has('sticky')).toBe(true)

    unsub1()
    await vi.advanceTimersByTimeAsync(50)
    expect(docs.has('sticky')).toBe(true)
    expect(scopedClient.has('sticky')).toBe(true)

    const unsub2 = doc.subscribe(() => {})
    await doc.ready()
    await vi.advanceTimersByTimeAsync(200)
    expect(docs.has('sticky')).toBe(true)
    expect(scopedClient.has('sticky')).toBe(true)

    unsub2()
    await vi.advanceTimersByTimeAsync(150)
    expect(docs.has('sticky')).toBe(false)
    expect(scopedClient.has('sticky')).toBe(false)

    scopedClient.dispose()
    env.dispose()
    vi.useRealTimers()
  })

  test('supports unified runtime.register/unregister and shares a single BridgeHub listener across scoped mirrors', async () => {
    const tabs = createMainScopedStore('tab', {
      autoRegister: false,
      state: (scopeId) => ({ title: scopeId }),
    })
    type TabStore = typeof tabs

    const env = createTestRuntime()
    const unregisterScope = env.runtime.register(tabs)

    const transport = env.createTransport()
    let listenCalls = 0
    const listenDisposers = new Map<number, () => void>()
    let nextListenId = 1
    const fakeBridge = {
      subscribe: (req: Parameters<typeof transport.request>[0]) => transport.request(req),
      unsubscribe: (req: Parameters<typeof transport.request>[0]) => transport.request(req),
      resync: (req: Parameters<typeof transport.request>[0]) => transport.request(req),
      ack: (req: unknown) => transport.send?.(req),
      action: (req: Parameters<typeof transport.request>[0]) => transport.request(req),
      cancelAction: (req: Parameters<typeof transport.request>[0]) => transport.request(req),
      listen: (fn: (m: unknown) => void) => {
        listenCalls += 1
        const dispose = transport.listen(fn)
        listenDisposers.set(nextListenId, dispose)
        return nextListenId++
      },
      unlisten: (id: number) => {
        listenDisposers.get(id)?.()
        listenDisposers.delete(id)
      },
    }

    const scopedClient = createRendererScopedStore<TabStore>('tab', {
      initialState: (scopeId) => ({ title: scopeId }),
      transport: createBridgeTransport({ bridge: fakeBridge as never }),
    })
    const t1 = scopedClient.get('t1')
    const t2 = scopedClient.get('t2')
    const t3 = scopedClient.get('t3')
    const unsub1 = t1.subscribe(() => {})
    const unsub2 = t2.subscribe(() => {})
    const unsub3 = t3.subscribe(() => {})
    await Promise.all([t1.ready(), t2.ready(), t3.ready()])

    expect(listenCalls).toBe(1)
    expect(t1.getState().title).toBe('t1')
    expect(t2.getState().title).toBe('t2')
    expect(t3.getState().title).toBe('t3')

    unregisterScope()
    expect(t1.getStatus().phase).toBe('stale')
    expect(t2.getStatus().phase).toBe('stale')
    expect(t3.getStatus().phase).toBe('stale')

    unsub1()
    unsub2()
    unsub3()
    scopedClient.dispose()
    env.dispose()
  })

  test('completes full cleanup when onDispose throws during dispose() and enforces 32-bit timer bounds', () => {
    expect(() =>
      createMainScopedStore('overflow-main', {
        autoRegister: false,
        state: { n: 0 },
        idleTtlMs: 2_147_483_648,
      }),
    ).toThrow(/idleTtlMs/)
    expect(() =>
      createRendererScopedStore('overflow-renderer', {
        idleReleaseMs: 2_147_483_648,
      }),
    ).toThrow(/idleReleaseMs/)

    const disposedIds: string[] = []
    const manager = createMainScopedStore('dispose-throw', {
      autoRegister: false,
      state: (id) => ({ id }),
      onDispose(id) {
        disposedIds.push(id)
        if (id === 'a') throw new Error('boom-a')
      },
    })
    const env = createTestRuntime({ stores: [manager] })
    const storeA = manager.getOrCreate('a')
    const storeB = manager.getOrCreate('b')

    expect(() => manager.dispose()).toThrow('boom-a')
    expect(disposedIds).toEqual(['a', 'b'])
    expect(storeA.disposed).toBe(true)
    expect(storeB.disposed).toBe(true)
    expect(manager.disposed).toBe(true)
    env.dispose()
  })

  test('refreshes idleReleaseMs when get() accesses an idle cached scope', async () => {
    vi.useFakeTimers()
    const docs = createMainScopedStore('refresh-idle', {
      autoRegister: false,
      state: { value: 0 },
    })
    const env = createTestRuntime({ stores: [docs] })
    const win = env.createWindow()
    const scopedClient = win.createScopedStore<typeof docs>('refresh-idle', {
      idleReleaseMs: 100,
    })
    try {
      const stop = scopedClient.get('doc-1').subscribe(() => {})
      await scopedClient.get('doc-1').ready()
      stop()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(70)
      expect(scopedClient.has('doc-1')).toBe(true)
      // Re-reading via get() extends the idle release deadline from now.
      scopedClient.get('doc-1')
      await vi.advanceTimersByTimeAsync(70)
      expect(scopedClient.has('doc-1')).toBe(true)
      await vi.advanceTimersByTimeAsync(30)
      expect(scopedClient.has('doc-1')).toBe(false)
    } finally {
      scopedClient.dispose()
      env.dispose()
      docs.dispose()
      vi.useRealTimers()
    }
  })
})

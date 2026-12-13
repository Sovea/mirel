import { describe, expect, test, vi } from 'vitest'
import { MirelError } from '../src'
import { createStore, getActionContext } from '../src/main'
import { subscribeHostCommits } from '../src/main/store'

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture() {
  const gates = new Map<string, ReturnType<typeof deferred>>()
  const store = createStore('counter', {
    autoRegister: false,
    state: { count: 0, log: [] as string[], payload: { label: 'init' } },
    actions: (set, get) => ({
      increment(amount = 1) {
        set({ count: get().count + amount })
        return get().count
      },
      twice() {
        set((draft) => {
          draft.count += 1
        })
        set({ count: get().count + 1 })
        return get().count
      },
      async staged(name: string) {
        await gates.get(name)?.promise
        set((draft) => {
          draft.count += 1
          draft.log.push(name)
        })
        return get().count
      },
      commitThenFail() {
        set({ count: get().count + 1 })
        throw new Error('after commit')
      },
      async waitForAbort() {
        const ctx = getActionContext()
        if (!ctx) throw new Error('missing action context')
        await new Promise<void>((resolve, reject) => {
          if (ctx.signal.aborted) reject(new Error('aborted'))
          ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          void resolve
        })
      },
      readSource() {
        return getActionContext()?.source
      },
    }),
  })
  return { gates, store }
}

describe('MainStore (createStore)', () => {
  test('supports dual-mode set(partial) and set(draft), skips no-ops, and exposes ergonomic store.actions', async () => {
    const { store } = fixture()
    const commits: { baseRevision: number; revision: number }[] = []
    subscribeHostCommits(store, (commit) => commits.push(commit))

    expect(store.set(() => {})).toBe(0)
    expect(store.set({ count: 0 })).toBe(0)
    expect(await store.actions.twice()).toBe(2)
    expect(await store.actions.increment(3)).toBe(5)
    expect(await store.actions.increment()).toBe(6)
    expect(await store.actions.readSource()).toEqual({ kind: 'main' })
    expect(() => getActionContext()).toThrow(/action handler/)
    expect(store.revision).toBe(4)
    expect(commits).toMatchObject([
      { baseRevision: 0, revision: 1 },
      { baseRevision: 1, revision: 2 },
      { baseRevision: 2, revision: 3 },
      { baseRevision: 3, revision: 4 },
    ])
  })

  test('isolates stored state when a caller mutates an object after assigning it via set(draft) or set(partial)', () => {
    const { store } = fixture()
    const external1 = { label: 'v1' }
    store.set((draft) => {
      draft.payload = external1
    })
    external1.label = 'mutated-externally-1'
    expect(store.getState().payload.label).toBe('v1')

    const external2 = { label: 'v2' }
    store.set({ payload: external2 })
    external2.label = 'mutated-externally-2'
    expect(store.getState().payload.label).toBe('v2')
  })

  test('allows async actions to interleave without treating the action as a transaction', async () => {
    const { gates, store } = fixture()
    const gate = deferred()
    gates.set('slow', gate)

    const slow = store.actions.staged('slow')
    expect(await store.actions.increment(10)).toBe(10)
    gate.resolve()
    expect(await slow).toBe(11)
    expect(store.getState()).toMatchObject({ count: 11, log: ['slow'] })
    expect(store.revision).toBe(2)
  })

  test('keeps commits made before an action failure and isolates throwing listeners', async () => {
    const onListenerError = vi.fn()
    const store = createStore('isolated', {
      autoRegister: false,
      state: { count: 0 },
      actions: (set, get) => ({
        commitThenFail() {
          set({ count: get().count + 1 })
          throw new Error('after commit')
        },
      }),
      onListenerError,
    })

    const secondListener = vi.fn()
    subscribeHostCommits(store, () => {
      throw new Error('commit-listener-boom')
    })
    const unsub1 = store.subscribe(() => {
      throw new Error('state-listener-boom')
    })
    const unsub2 = store.subscribe(secondListener)

    await expect(store.actions.commitThenFail()).rejects.toThrow('after commit')
    expect(store.getState().count).toBe(1)
    expect(store.revision).toBe(1)
    expect(secondListener).toHaveBeenCalledTimes(1)
    expect(onListenerError).toHaveBeenCalledTimes(2)
    unsub1()
    unsub2()
  })

  test('rejects invalid recipes/partials, unknown actions, bad options, and observes abort signals', async () => {
    const { store } = fixture()
    expect(() => store.set('not-a-fn' as unknown as () => void)).toThrow(
      /plain partial state object or a synchronous/,
    )
    expect(() => store.set((() => Promise.resolve()) as unknown as () => void)).toThrow(/synchronous/)
    expect(() => store.set((() => ({ count: 1 })) as unknown as () => void)).toThrow(/replacement/)
    await expect(store.invoke('missing' as 'twice', [] as never)).rejects.toThrow(/Unknown action/)

    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    await expect(store.invoke('increment', [1], { signal: alreadyAborted.signal })).rejects.toThrow(
      /aborted before/,
    )

    const controller = new AbortController()
    const actionPromise = store.invoke('waitForAbort', [], { signal: controller.signal })
    controller.abort()
    await expect(actionPromise).rejects.toThrow('aborted')

    expect(() => createStore('1bad', { state: {}, autoRegister: false })).toThrow(/Store name/)
    expect(() =>
      createStore('bad', { state: [] as unknown as Record<string, never>, autoRegister: false }),
    ).toThrow(/plain object/)
    expect(() =>
      createStore('bad', {
        state: {},
        actions: (() => ({ 'bad-name': () => {} })) as never,
        autoRegister: false,
      }),
    ).toThrow(/Invalid action name/)
  })

  test('treats Date, RegExp, ArrayBuffer, DataView, and TypedArray as replacement-only atomic values', () => {
    const store = createStore('atomic', {
      autoRegister: false,
      state: {
        date: new Date(0),
        re: /a/g,
        ab: new ArrayBuffer(4),
        dv: new DataView(new ArrayBuffer(4)),
        bytes: new Uint8Array([1]),
      },
    })

    expect(() =>
      store.set((draft) => {
        draft.date.setTime(1)
      }),
    ).toThrow(/replacement-only/)
    expect(() =>
      store.set((draft) => {
        draft.re.exec('a')
      }),
    ).toThrow(/replacement-only/)
    expect(() =>
      store.set((draft) => {
        new Uint8Array(draft.ab)[0] = 1
      }),
    ).toThrow(/replacement-only/)
    expect(() =>
      store.set((draft) => {
        draft.dv.setUint8(0, 1)
      }),
    ).toThrow(/replacement-only/)
    expect(() =>
      store.set((draft) => {
        draft.bytes[0] = 2
      }),
    ).toThrow(/replacement-only/)
    expect(store.revision).toBe(0)

    store.set((draft) => {
      draft.date = new Date(1)
      draft.re = /b/i
      draft.ab = new ArrayBuffer(8)
      draft.dv = new DataView(new ArrayBuffer(8))
      draft.bytes = new Uint8Array([2])
    })
    expect(store.revision).toBe(1)
    expect(store.getState().date).toEqual(new Date(1))
    expect(store.getState().bytes).toEqual(new Uint8Array([2]))
  })

  test('supports unshift, shift, and splice on arrays whose elements contain Date, RegExp, ArrayBuffer, DataView, and TypedArray', async () => {
    interface Entry {
      id: string
      createdAt: Date
      pattern: RegExp
      bytes: Uint8Array
      buffer: ArrayBuffer
      view: DataView
    }
    const store = createStore('atomic-list', {
      autoRegister: false,
      state: { items: [] as Entry[] },
      actions: (set) => ({
        prepend(id: string, ts: number) {
          const buffer = new ArrayBuffer(4)
          new Uint8Array(buffer).set([ts & 255, 2, 3, 4])
          set((draft) => {
            draft.items.unshift({
              id,
              createdAt: new Date(ts),
              pattern: /task-\d+/i,
              bytes: new Uint8Array([ts & 255, 9]),
              buffer,
              view: new DataView(buffer.slice(0)),
            })
          })
        },
        removeAt(index: number) {
          set((draft) => {
            draft.items.splice(index, 1)
          })
        },
      }),
    })

    const commits: import('../src/internal/protocol').Commit[] = []
    subscribeHostCommits(store, (commit) => commits.push(commit))

    await store.actions.prepend('a', 100)
    await store.actions.prepend('b', 200)
    await store.actions.prepend('c', 300)
    expect(store.getState().items.map((item) => item.id)).toEqual(['c', 'b', 'a'])
    expect(store.getState().items[1]?.createdAt).toEqual(new Date(200))
    expect(store.getState().items[2]?.bytes).toEqual(new Uint8Array([100, 9]))

    await store.actions.removeAt(1)
    expect(store.getState().items.map((item) => item.id)).toEqual(['c', 'a'])
    expect(store.revision).toBe(4)

    const { applyWireChanges } = await import('../src/internal/changes')
    let replayed: { items: Entry[] } = { items: [] }
    for (const commit of commits) {
      replayed = applyWireChanges(replayed, commit.changes, true)
    }
    expect(replayed.items.map((item) => item.id)).toEqual(['c', 'a'])
    expect(replayed.items[0]?.createdAt).toEqual(new Date(300))
    expect(replayed.items[1]?.pattern).toEqual(/task-\d+/i)
    expect(replayed.items[1]?.bytes).toEqual(new Uint8Array([100, 9]))
  })

  test('accepts and normalizes Node.js Buffer and Object.create(null) across state, set(partial), set(draft), and action results', async () => {
    const initMeta = Object.assign(Object.create(null) as Record<string, string>, { source: 'init' })
    const store = createStore('node-ergonomics', {
      autoRegister: false,
      state: {
        bytes: Buffer.from([1, 2, 3]) as Uint8Array,
        meta: initMeta,
      },
      actions: (set) => ({
        writeViaPartial(payload: Uint8Array) {
          const nextMeta = Object.assign(Object.create(null) as Record<string, string>, {
            source: 'partial',
          })
          set({ bytes: payload, meta: nextMeta })
          return Buffer.from([9, 8]) as Uint8Array
        },
        writeViaDraft(payload: Uint8Array) {
          set((draft) => {
            draft.bytes = payload
            draft.meta = Object.assign(Object.create(null) as Record<string, string>, { source: 'draft' })
          })
        },
      }),
    })

    expect(Buffer.isBuffer(store.getState().bytes)).toBe(false)
    expect(Object.getPrototypeOf(store.getState().bytes)).toBe(Uint8Array.prototype)
    expect(store.getState().bytes.buffer.byteLength).toBe(3)
    expect(Object.getPrototypeOf(store.getState().meta)).toBe(Object.prototype)

    const returned = await store.actions.writeViaPartial(Buffer.from([4, 5]))
    expect(Buffer.isBuffer(returned)).toBe(false)
    expect(Object.getPrototypeOf(returned)).toBe(Uint8Array.prototype)
    expect(Array.from(returned)).toEqual([9, 8])
    expect(Buffer.isBuffer(store.getState().bytes)).toBe(false)
    expect(Array.from(store.getState().bytes)).toEqual([4, 5])
    expect(Object.getPrototypeOf(store.getState().meta)).toBe(Object.prototype)
    expect(store.getState().meta).toEqual({ source: 'partial' })

    await store.actions.writeViaDraft(Buffer.from([6, 7, 8]))
    expect(Buffer.isBuffer(store.getState().bytes)).toBe(false)
    expect(Array.from(store.getState().bytes)).toEqual([6, 7, 8])
    expect(Object.getPrototypeOf(store.getState().meta)).toBe(Object.prototype)
    expect(store.getState().meta).toEqual({ source: 'draft' })
  })

  test('isolates throwing onListenerError callbacks without skipping sibling state or commit listeners', () => {
    const seenState: number[] = []
    const seenCommits: number[] = []
    const store = createStore('listener-error-isolation', {
      autoRegister: false,
      state: { count: 0 },
      onListenerError() {
        throw new Error('diagnostic failed')
      },
    })
    subscribeHostCommits(store, () => {
      throw new Error('commit listener 1 failed')
    })
    subscribeHostCommits(store, (commit) => {
      seenCommits.push(commit.revision)
    })
    store.subscribe(() => {
      throw new Error('state listener 1 failed')
    })
    store.subscribe((state) => {
      seenState.push(state.count)
    })
    expect(store.set({ count: 1 })).toBe(1)
    expect(seenCommits).toEqual([1])
    expect(seenState).toEqual([1])
    store.dispose()
  })

  test('has explicit disposer semantics', () => {
    const { store } = fixture()
    expect(store.disposed).toBe(false)
    store.dispose()
    expect(store.disposed).toBe(true)
    expect(() => store.getState()).toThrow(MirelError)
    expect(() => store.dispose()).toThrow(/already disposed/)
  })
})

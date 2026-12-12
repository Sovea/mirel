import fc from 'fast-check'
import { describe, expect, test, vi } from 'vitest'
import type { Commit } from '../src/internal/protocol'
import { createScopedStore, createStore } from '../src/main'
import { subscribeHostCommits } from '../src/main/store'
import { createStore as createReactStore } from '../src/react'
import { createStore as createRendererStore } from '../src/renderer'
import { createTestRuntime } from '../src/testing'

function makeHost() {
  return createStore('counter', {
    autoRegister: false,
    state: { x: 0, y: 0 },
    actions: (set, get) => ({
      inc() {
        set({ x: get().x + 1 })
      },
    }),
  })
}
type Counter = ReturnType<typeof makeHost>
test('nested recipes fail atomically, while a listener can start a fresh commit', async () => {
  const host = makeHost()
  const env = createTestRuntime({ stores: [host] })
  const client = env.createStore<Counter>('counter')
  client.subscribe(() => {})
  await client.ready()
  expect(() =>
    host.set((d) => {
      d.x++
      host.set((inner) => {
        inner.y++
      })
    }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_RECIPE' }))
  expect(host.revision).toBe(0)
  const off = host.subscribe(() => {
    off()
    host.set((d) => {
      d.y++
    })
  })
  await client.actions.inc()
  expect(host.revision).toBe(2)
  expect(client.getState()).toEqual(host.getState())
  env.dispose()
})
test('a stale disposer cannot remove a new registration of the same instance', async () => {
  const env = createTestRuntime()
  const host = makeHost()
  const off = env.runtime.register(host)
  off()
  env.runtime.register(host)
  off()
  await env.createStore<Counter>('counter').actions.inc()
  expect(host.revision).toBe(1)
  env.dispose()
})
test('one connection shares a snapshot, with independent client and hook lifetimes', async () => {
  const host = makeHost()
  const env = createTestRuntime({ stores: [host] })
  const transport = env.createTransport()
  const requests = vi.spyOn(transport, 'request')
  const a = createRendererStore<Counter>('counter', { transport })
  const b = createReactStore<Counter>('counter', { transport })
  const off = a.subscribe(() => {})
  b.subscribe(() => {})
  await Promise.all([a.ready(), b.ready()])
  expect(requests.mock.calls.filter(([r]) => (r as { type: string }).type === 'SUBSCRIBE')).toHaveLength(1)
  await a.actions.inc()
  expect(a.getState()).toBe(b.getState())
  off()
  a.dispose()
  await b.actions.inc()
  expect(b.getState()?.x).toBe(2)
  expect(a.getStatus().phase).toBe('disposed')
  b.dispose()
  expect(requests.mock.calls.filter(([r]) => (r as { type: string }).type === 'UNSUBSCRIBE')).toHaveLength(1)
  env.dispose()
})
test('independent transports on one WebContents cannot replace each other', async () => {
  const host = makeHost()
  const env = createTestRuntime({ stores: [host] })
  const t = env.createTransport()
  const clients = [t, { ...t }].map((transport) => createRendererStore<Counter>('counter', { transport }))
  for (const client of clients) {
    client.subscribe(() => {})
    await client.ready()
  }
  host.set((d) => {
    d.x++
  })
  await Promise.resolve()
  expect(clients.map((c) => c.getState()?.x)).toEqual([1, 1])
  clients[1].resync()
  await clients[1].ready()
  clients[1].dispose()
  await clients[0].actions.inc()
  expect(clients[0].getState()?.x).toBe(2)
  env.dispose()
})
test.each(['dispose', 'navigate', 'replace', 'disconnect', 'crash', 'destroy'])(
  'invalidates an authorizing action on %s',
  async (kind) => {
    const host = makeHost()
    let allow!: (v: boolean) => void
    const env = createTestRuntime({
      stores: [host],
      authorize: () =>
        new Promise((resolve) => {
          allow = resolve
        }),
    })
    const w = env.createWindow()
    const pending = w.createStore<Counter>('counter').actions.inc()
    if (kind === 'dispose') env.runtime.dispose()
    if (kind === 'destroy') w.destroy()
    if (kind === 'crash') w.crash()
    if (kind === 'navigate') w.navigate('app://other')
    if (kind === 'replace') {
      env.runtime.unregister('counter')
      env.runtime.register(host)
    }
    if (kind === 'disconnect') env.runtime.disconnect(w.webContentsId)
    allow(true)
    await expect(pending).rejects.toBeDefined()
    expect(host.revision).toBe(0)
    if (kind !== 'dispose') env.dispose()
  },
)

test('disposing a waiting client releases only its own demand and never invokes its queued action', async () => {
  const host = makeHost()
  let allow!: (allowed: boolean) => void
  const env = createTestRuntime({
    stores: [host],
    authorize: ({ type }) =>
      type === 'SUBSCRIBE'
        ? new Promise((resolve) => {
            allow = resolve
          })
        : true,
  })
  const window = env.createWindow()
  const a = window.createStore<Counter>('counter')
  const b = window.createStore<Counter>('counter')
  const pending = a.ready()
  const queued = a.actions.inc()
  const live = b.ready()
  a.dispose()
  await Promise.all(
    [pending, queued].map((p) => expect(p).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })),
  )
  allow(true)
  await live
  expect(host.revision).toBe(0)
  await b.actions.inc()
  expect(b.getState()?.x).toBe(1)
  b.dispose()
  env.dispose()
})

test('an authorizer that never resolves receives cancellation before a command starts', async () => {
  const host = makeHost()
  let signal!: AbortSignal
  const env = createTestRuntime({
    stores: [host],
    authorize: (context) => {
      if (context.type !== 'ACTION') return true
      signal = context.signal
      return new Promise(() => {})
    },
  })
  const controller = new AbortController()
  const client = env.createStore<Counter>('counter')
  const pending = client.invoke('inc', [], { signal: controller.signal })
  controller.abort()
  await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
  expect(signal.aborted).toBe(true)
  expect(host.revision).toBe(0)
  client.dispose()
  env.dispose()
})

test('an aborted handler cannot commit after a late continuation', async () => {
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const host = createStore('counter', {
    autoRegister: false,
    state: { x: 0, y: 0 },
    actions: (set) => ({
      async inc() {
        set((d) => {
          d.x++
        })
        await gate
        set((d) => {
          d.y++
        })
      },
    }),
  })
  const controller = new AbortController()
  const result = host.invoke('inc', [], { signal: controller.signal })
  controller.abort()
  resume()
  await expect(result).rejects.toMatchObject({ code: 'ABORTED' })
  expect(host.getState()).toEqual({ x: 1, y: 0 })
  expect(host.revision).toBe(1)
})

test('shared and independent clients converge after writes, resyncs and handle replacements', async () => {
  const operation = fc.record({
    index: fc.integer({ min: 0, max: 2 }),
    kind: fc.constantFrom('action', 'write', 'resync', 'replace'),
  })
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 30 }), async (operations) => {
      const host = makeHost()
      const env = createTestRuntime({ stores: [host] })
      const first = env.createWindow()
      const windows = [first, first, env.createWindow()]
      const open = (index: number) => {
        const client = windows[index].createStore<Counter>('counter')
        client.subscribe(() => {})
        return client
      }
      const clients = windows.map((_, i) => open(i))
      try {
        for (const { index, kind } of operations) {
          const client = clients[index]
          if (kind === 'replace') {
            client.dispose()
            clients[index] = open(index)
          } else if (kind === 'action') await client.actions.inc()
          else if (kind === 'resync') client.resync()
          else
            host.set((draft) => {
              draft.y++
            })
          await Promise.all(clients.map((c) => c.ready()))
          for (const current of clients) {
            expect(current.getStatus().revision).toBe(host.revision)
            expect(current.getState()).toEqual(host.getState())
          }
        }
      } finally {
        for (const client of clients) client.dispose()
        env.dispose()
      }
    }),
    { numRuns: 50 },
  )
})

test('partial writes cannot reenter a recipe, even if the recipe then fails', () => {
  const host = makeHost()
  expect(() =>
    host.set((d) => {
      d.x++
      host.set({ y: 1 })
    }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_RECIPE' }))
  expect(host.getState()).toEqual({ x: 0, y: 0 })
  expect(host.set({ x: 1 })).toBe(1)
})
test('two scoped pools share only the same scope and retain independent fallbacks', async () => {
  const docs = createScopedStore('doc', { autoRegister: false, state: { n: 1 } })
  const env = createTestRuntime({ stores: [docs] })
  const w = env.createWindow()
  const a = w.createScopedStore<typeof docs>('doc', { initialState: { n: 0 } })
  const b = w.createScopedStore<typeof docs>('doc')
  const one = a.get('a')
  const two = b.get('a')
  const other = b.get('b')
  one.subscribe(() => {})
  two.subscribe(() => {})
  other.subscribe(() => {})
  expect(one.getState().n).toBe(0)
  expect(two.getState()).toBeUndefined()
  await Promise.all([one.ready(), two.ready(), other.ready()])
  expect(one.getState()).toBe(two.getState())
  docs.get('a')?.set({ n: 2 })
  await Promise.resolve()
  expect(one.getState().n).toBe(2)
  expect(other.getState()?.n).toBe(1)
  a.release('a')
  docs.get('a')?.set({ n: 3 })
  await Promise.resolve()
  expect(two.getState()?.n).toBe(3)
  expect(one.getState().n).toBe(2)
  b.dispose()
  env.dispose()
})
test('a stale scoped disposer cannot remove a re-registration of the same manager', () => {
  const docs = createScopedStore('doc', { autoRegister: false, state: { n: 1 } })
  const env = createTestRuntime()
  const off = env.runtime.register(docs)
  env.runtime.unregister('doc')
  env.runtime.register(docs)
  off()
  expect(env.runtime.unregister('doc')).toBe(true)
  env.dispose()
})
test.each(['cancel', 'replace', 'navigate'] as const)(
  'does not materialize a scoped store after %s during authorization',
  async (kind) => {
    const docs = createScopedStore('doc', {
      autoRegister: false,
      state: { n: 1 },
      actions: (set) => ({
        inc() {
          set({ n: 2 })
        },
      }),
    })
    let allow!: (v: boolean) => void
    const env = createTestRuntime({
      stores: [docs],
      authorize: ({ type }) =>
        type === 'ACTION'
          ? new Promise((resolve) => {
              allow = resolve
            })
          : true,
    })
    const w = env.createWindow()
    const client = w.createScopedStore<typeof docs>('doc').get('a')
    const controller = new AbortController()
    const action = client.invoke('inc', [], { signal: controller.signal })
    if (kind === 'cancel') controller.abort()
    if (kind === 'replace') {
      env.runtime.unregister('doc')
      env.runtime.register(docs)
    }
    if (kind === 'navigate') w.navigate('app://new')
    allow(true)
    await expect(action).rejects.toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(docs.keys()).toEqual([])
    env.dispose()
  },
)
test.each([true, false])(
  'Main and Mirror agree on key order after a delete and re-insert (one recipe: %s)',
  async (together) => {
    const host = createStore('order', {
      autoRegister: false,
      state: {
        obj: { a: 1, b: 2 } as Record<string, number>,
        map: new Map([
          ['a', 1],
          ['b', 2],
        ]),
        set: new Set(['a', 'b']),
      },
    })
    const env = createTestRuntime({ stores: [host] })
    const a = env.createStore<typeof host>('order')
    a.subscribe(() => {})
    await a.ready()
    type State = ReturnType<typeof host.getState>
    function drop(d: State) {
      delete d.obj.a
      d.map.delete('a')
      d.set.delete('a')
    }
    function add(d: State) {
      d.obj.a = 3
      d.map.set('a', 3)
      d.set.add('a')
    }
    if (together)
      host.set((d) => {
        drop(d)
        add(d)
      })
    else {
      host.set(drop)
      host.set(add)
    }
    await Promise.resolve()
    const actual = a.getState()!
    const expected = host.getState()
    if (!together) expect([...expected.set]).toEqual(['b', 'a'])
    expect([...actual.map]).toEqual([...expected.map])
    expect([...actual.set]).toEqual([...expected.set])
    expect(Object.keys(actual.obj)).toEqual(Object.keys(expected.obj))
    expect(actual).toEqual(expected)
    expect(a.getStatus().revision).toBe(host.revision)
    env.dispose()
  },
)

test('repeated bridge listeners are independent and callbacks added during delivery wait for the next message', async () => {
  const env = createTestRuntime({ stores: [makeHost()] })
  const w = env.createWindow()
  const client = w.createStore<Counter>('counter')
  const next = vi.fn()
  const seen = vi.fn()
  const first = w.transport.listen(seen)
  const second = w.transport.listen(seen)
  first()
  client.subscribe(() => {
    w.transport.listen(next)
  })
  await client.ready()
  expect(seen).toHaveBeenCalledTimes(1)
  expect(next).not.toHaveBeenCalled()
  second()
  await client.actions.inc()
  expect(next).toHaveBeenCalledTimes(1)
  expect(seen).toHaveBeenCalledTimes(1)
  env.dispose()
})

test('a listener reading a sibling sees the same published revision and state', async () => {
  const host = makeHost()
  const env = createTestRuntime({ stores: [host] })
  const w = env.createWindow()
  const a = w.createStore<Counter>('counter')
  const b = w.createStore<Counter>('counter')
  const seen: unknown[] = []
  a.subscribe(() => {
    seen.push([a.getState() === b.getState(), b.getStatus().revision])
  })
  b.subscribe(() => {})
  await Promise.all([a.ready(), b.ready()])
  await a.actions.inc()
  expect(seen).toEqual([
    [true, 0],
    [true, 1],
  ])
  env.dispose()
})

describe.each([0, 100])('scalar draft writes with %i extra root fields', (width) => {
  function setup() {
    const state = {
      ...Object.fromEntries(Array.from({ length: width }, (_, i) => [`field${i}`, i])),
      first: 1 as number | bigint | undefined,
      count: 0,
      obj: { a: 1, b: 2 } as Record<string, number>,
      map: new Map([
        ['a', 1],
        ['b', 2],
      ]),
      set: new Set(['a', 'b']),
      label: 'a'.repeat(40),
    }
    return createStore('scalars', {
      autoRegister: false,
      state: Object.assign(Object.create(null), state) as typeof state,
    })
  }

  test('preserves sibling identities and compact string changes for scalar replacements', async () => {
    const host = setup()
    const env = createTestRuntime({ stores: [host] })
    const client = env.createStore<typeof host>('scalars')
    client.subscribe(() => {})
    await client.ready()
    const initial = host.getState()
    const sibling = client.getState()!.obj
    const commits: Commit[] = []
    subscribeHostCommits(host, (commit) => commits.push(commit))
    const values = [undefined, Number.NaN, -0, 0, 2n ** 64n, 2]
    for (const [index, value] of values.entries()) {
      const write = () =>
        host.set((draft) => {
          draft.first = value
        })
      expect(write()).toBe(index + 1)
      expect(write()).toBe(index + 1)
      await Promise.resolve()
      expect(host.getState().first).toBe(value)
      expect(client.getState()?.first).toBe(value)
      expect(client.getStatus().revision).toBe(index + 1)
      expect(host.getState().obj).toBe(initial.obj)
      expect(client.getState()?.obj).toBe(sibling)
      expect(Object.getPrototypeOf(host.getState())).toBe(Object.prototype)
    }
    host.set((draft) => {
      draft.label += '!'
    })
    await Promise.resolve()
    expect(commits).toHaveLength(values.length + 1)
    expect(commits.at(-1)?.changes).toEqual([{ kind: 'string', op: 'append', path: ['label'], value: '!' }])
    expect(host.getState().label).toBe(`${initial.label}!`)
    expect(client.getState()?.label).toBe(host.getState().label)
    expect(client.getStatus().revision).toBe(host.revision)
    expect(initial.first).toBe(1)
    env.dispose()
    host.dispose()
  })

  test('an inherited getter cannot reorder the committed root behind the Mirror', async () => {
    const host = setup()
    const env = createTestRuntime({ stores: [host] })
    const client = env.createStore<typeof host>('scalars')
    client.subscribe(() => {})
    await client.ready()
    const keys = Object.keys(host.getState())
    const key = 'mirelTestReinsert'
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      get() {
        Reflect.deleteProperty(this, 'first')
        this.first = 1
        return 1
      },
    })
    try {
      host.set((draft) => {
        draft.count += Reflect.get(draft, key)
      })
    } finally {
      Reflect.deleteProperty(Object.prototype, key)
    }
    await Promise.resolve()
    expect(host.getState().count).toBe(1)
    expect(Object.keys(host.getState())).toEqual(keys)
    expect(Object.keys(client.getState()!)).toEqual(keys)
    expect(client.getStatus().revision).toBe(1)
    env.dispose()
    host.dispose()
  })

  test('ignores hidden reorders and replays delete/reinsert replacements in Mirror order', async () => {
    const host = setup()
    const env = createTestRuntime({ stores: [host] })
    const client = env.createStore<typeof host>('scalars')
    client.subscribe(() => {})
    await client.ready()
    const original = host.getState()
    const keys = Object.keys(original)
    const reinsert = (d: typeof original) => {
      Reflect.deleteProperty(d, 'first')
      d.first = 1
    }
    expect(host.set(reinsert)).toBe(0)
    expect(host.getState()).toBe(original)
    host.set((d) => {
      reinsert(d)
      d.count++
    })
    expect(Object.keys(host.getState())).toEqual(keys)
    host.set((d) => {
      delete d.obj.a
      d.obj.a = 1
      d.map.delete('a')
      d.map.set('a', 1)
      d.set.delete('a')
      d.set.add('a')
      d.count++
    })
    host.set((d) => {
      Reflect.deleteProperty(d, 'first')
      d.first = 3
    })
    await Promise.resolve()
    const state = host.getState()
    expect(state.count).toBe(2)
    expect(state.first).toBe(3)
    expect(client.getStatus().revision).toBe(3)
    for (const current of [state, client.getState()!]) {
      expect(Object.keys(current)).toEqual(keys)
      expect(Object.keys(current.obj)).toEqual(['a', 'b'])
      expect([...current.map.keys()]).toEqual(['a', 'b'])
      expect([...current.set]).toEqual(['a', 'b'])
    }
    expect(client.getState()).toEqual(state)
    env.dispose()
  })

  test('a discarded assignment cannot leak the committed root to a caller', () => {
    const host = setup()
    const original = host.getState()
    const external: { ref?: typeof original } = {}
    host.set((d) => {
      external.ref = d
      Reflect.set(d.obj, 'discarded', external)
      d.obj = original.obj
      d.count++
    })
    expect(host.getState()).not.toBe(external.ref)
    // Mutative may replace a nested draft reference by its finalized copy.
    if (external.ref && !isDraftRevoked(external.ref)) external.ref.count = 99
    expect(host.getState().count).toBe(1)
    expect(host.getState().obj).toBe(original.obj)
    host.dispose()
  })
})

function isDraftRevoked(value: object) {
  try {
    Reflect.getPrototypeOf(value)
    return false
  } catch {
    return true
  }
}

test('a solo listener may replace itself and add a sibling during delivery', async () => {
  const host = makeHost()
  const env = createTestRuntime({ stores: [host] })
  const w = env.createWindow()
  const client = w.createStore<Counter>('counter')
  const sibling = w.createStore<Counter>('counter')
  const next = vi.fn()
  const other = vi.fn()
  const off = client.subscribe((state) => {
    if (state?.x !== 1) return
    off()
    client.subscribe(next)
    sibling.subscribe(other)
  })
  await client.ready()
  host.set({ x: 1 })
  await Promise.resolve()
  expect(next).not.toHaveBeenCalled()
  expect(other).not.toHaveBeenCalled()
  expect(sibling.getState()?.x).toBe(1)
  host.set({ x: 2 })
  await Promise.resolve()
  expect(next).toHaveBeenCalledOnce()
  expect(other).toHaveBeenCalledOnce()
  client.dispose()
  host.set({ x: 3 })
  await Promise.resolve()
  expect(next).toHaveBeenCalledOnce()
  expect(other).toHaveBeenCalledTimes(2)
  env.dispose()
})

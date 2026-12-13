import { beforeEach, describe, expect, test, vi } from 'vitest'
import { MirelError } from '../src'
import type { RendererRequest, RequestResult } from '../src/internal/protocol'
import {
  type CreateRuntimeOptions,
  configureMain,
  createRuntime,
  createScopedStore,
  createStore,
  getActionContext,
} from '../src/main'

interface FakeEvent {
  sender: FakeSender
  senderFrame: FakeFrame | null
  frameId: number
}

interface FakeFrame {
  url: string
}

class FakeSender {
  readonly id: number
  readonly mainFrame: FakeFrame = { url: 'app://main' }
  readonly messages: { channel: string; message: unknown }[] = []
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  destroyed = false
  throwOnSend = false

  constructor(id: number) {
    this.id = id
  }

  send(channel: string, message: unknown): void {
    if (this.throwOnSend) throw new Error('send failed')
    this.messages.push({ channel, message })
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }

  once(event: string, listener: (...args: unknown[]) => void): void {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped)
      listener(...args)
    }
    this.on(event, wrapped)
  }

  off(event: string, listener: (...args: unknown[]) => void): void {
    const set = this.listeners.get(event)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) this.listeners.delete(event)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
  }

  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

const electronMock = (() => {
  const state: {
    handler?: (event: unknown, request: unknown) => Promise<unknown>
    channel?: string
  } = {}
  const ipcMain = {
    handle: vi.fn((channel: string, handler: (event: unknown, request: unknown) => Promise<unknown>) => {
      state.channel = channel
      state.handler = handler
    }),
    removeHandler: vi.fn(() => {
      state.handler = undefined
      state.channel = undefined
    }),
  }
  return { state, ipcMain }
})()

function setupTestRuntime(options: Omit<CreateRuntimeOptions, 'ipcMain'> = {}) {
  return createRuntime({ ...options, ipcMain: electronMock.ipcMain })
}

type BareRequest = RendererRequest extends infer Request
  ? Request extends RendererRequest
    ? Omit<Request, 'protocolVersion' | 'contractVersion' | 'store'>
    : never
  : never

function makeRequest(request: BareRequest, store = 'main-store', contractVersion = 1): RendererRequest {
  return {
    protocolVersion: 1,
    contractVersion,
    store,
    ...request,
  } as RendererRequest
}

function subscribeRequest(requestId: string, store?: string, contractVersion?: number) {
  return makeRequest({ type: 'SUBSCRIBE', subscriptionId: 'sub-1', requestId }, store, contractVersion)
}

function event(sender = new FakeSender(1), mainFrame = true): FakeEvent {
  return {
    sender,
    senderFrame: mainFrame ? sender.mainFrame : { url: 'app://subframe' },
    frameId: mainFrame ? 0 : 1,
  }
}

async function invoke(fakeEvent: FakeEvent, request: unknown): Promise<RequestResult> {
  if (!electronMock.state.handler) throw new Error('IPC handler not installed')
  return (await electronMock.state.handler(fakeEvent, request)) as RequestResult
}

beforeEach(() => {
  electronMock.ipcMain.handle.mockClear()
  electronMock.ipcMain.removeHandler.mockClear()
})

describe('createRuntime, configureMain & MirelRuntime', () => {
  test.each(['SUBSCRIBE', 'RESYNC', 'UNSUBSCRIBE'])(
    'rejects %s without a valid subscriptionId before authorization',
    async (type) => {
      const store = createStore('main-store', { autoRegister: false, state: {} })
      const authorize = vi.fn(() => true)
      const runtime = setupTestRuntime({ stores: [store], authorize })
      const ev = event()
      const request = {
        type,
        protocolVersion: 1,
        contractVersion: 1,
        store: store.name,
        ...(type === 'UNSUBSCRIBE' ? {} : { requestId: 'req' }),
      }
      try {
        for (const fields of [
          {},
          { subscriptionId: '' },
          { subscriptionId: 1 },
          { subscriptionId: 'x'.repeat(129) },
        ]) {
          await expect(invoke(ev, { ...request, ...fields })).resolves.toMatchObject({
            ok: false,
            error: { code: 'INVALID_MESSAGE', message: expect.stringContaining('subscriptionId') },
          })
        }
        expect(authorize).not.toHaveBeenCalled()
        expect(ev.sender.listeners.size).toBe(0)
        expect(ev.sender.messages).toHaveLength(0)
      } finally {
        runtime.dispose()
        store.dispose()
      }
    },
  )

  test('subscribes before snapshot, streams commits, echoes requestId, and returns action barriers', async () => {
    const store = createStore('main-store', {
      autoRegister: false,
      state: { count: 0 },
      actions: (set, get) => ({
        increment(amount: number) {
          set({ count: get().count + amount })
          return get().count
        },
      }),
    })
    const runtime = setupTestRuntime({ stores: [store] })
    const sender = new FakeSender(1)
    const fakeEvent = event(sender)

    expect(await invoke(fakeEvent, subscribeRequest('req-1'))).toEqual({
      ok: true,
    })
    expect(sender.messages[0]?.message).toMatchObject({
      type: 'SNAPSHOT',
      subscriptionId: 'sub-1',
      requestId: 'req-1',
      revision: 0,
      state: { count: 0 },
    })

    const actionResult = await invoke(
      fakeEvent,
      makeRequest({
        type: 'ACTION',
        action: 'increment',
        args: [2],
        commandId: 'command-1',
      }),
    )
    expect(actionResult).toMatchObject({
      type: 'ACTION_RESULT',
      ok: true,
      result: 2,
      visibleThroughRevision: 1,
    })
    await Promise.resolve()
    expect(sender.messages[1]?.message).toMatchObject({
      type: 'COMMITS',
      commits: [{ baseRevision: 0, revision: 1, commandId: 'command-1' }],
    })
    runtime.dispose()
  })

  test('configureMain automatically binds autoRegistered stores created before or after configureMain', async () => {
    const beforeStore = createStore('auto-before', { state: { v: 1 } })
    const runtime = configureMain({ ipcMain: electronMock.ipcMain })
    const afterStore = createStore('auto-after', { state: { v: 2 } })
    const afterScoped = createScopedStore('auto-scoped', {
      state: (id) => ({ id }),
    })

    const sender = new FakeSender(55)
    expect(await invoke(event(sender), subscribeRequest('r1', 'auto-before'))).toEqual({ ok: true })
    expect(await invoke(event(sender), subscribeRequest('r2', 'auto-after'))).toEqual({ ok: true })
    expect(await invoke(event(sender), subscribeRequest('r3', 'auto-scoped:x'))).toEqual({ ok: true })

    expect(sender.messages.map((m) => (m.message as { store: string }).store)).toEqual([
      'auto-before',
      'auto-after',
      'auto-scoped:x',
    ])

    runtime.dispose()
    beforeStore.dispose()
    afterStore.dispose()
    afterScoped.dispose()
  })

  test('supports unified dynamic register/unregister, disconnect(webContentsId), and interval batching', async () => {
    vi.useFakeTimers()
    const storeA = createStore('store-a', { autoRegister: false, state: { n: 0 } })
    const storeB = createStore('store-b', { autoRegister: false, state: { n: 0 } })

    const runtime = setupTestRuntime({ batching: { intervalMs: 20 } })
    const unregisterA = runtime.register(storeA)
    runtime.register(storeB)

    const sender = new FakeSender(10)
    const fakeEvent = event(sender)
    expect(await invoke(fakeEvent, subscribeRequest('req-a', 'store-a'))).toEqual({ ok: true })
    expect(await invoke(fakeEvent, subscribeRequest('req-b', 'store-b'))).toEqual({ ok: true })

    storeA.set({ n: 1 })
    storeA.set({ n: 2 })
    expect(sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(20)
    const commitMsgs = sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    expect(commitMsgs).toHaveLength(1)
    const batchedCommits = (
      commitMsgs[0]?.message as {
        commits: Array<{ baseRevision: number; revision: number; changes: unknown[] }>
      }
    ).commits
    expect(batchedCommits).toHaveLength(1)
    expect(batchedCommits[0]).toMatchObject({
      baseRevision: 0,
      revision: 2,
      changes: [{ kind: 'prop', op: 'set', path: ['n'], value: 2 }],
    })

    unregisterA()
    expect(sender.messages.at(-1)?.message).toMatchObject({
      type: 'STREAM_CLOSED',
      subscriptionId: 'sub-1',
      store: 'store-a',
      error: { code: 'STORE_NOT_FOUND' },
    })

    runtime.disconnect(sender.id)
    expect(sender.messages.at(-1)?.message).toMatchObject({
      type: 'STREAM_CLOSED',
      subscriptionId: 'sub-1',
      store: 'store-b',
      error: { code: 'FORBIDDEN' },
    })

    runtime.dispose()
    vi.useRealTimers()
  })

  test('supports CANCEL_ACTION from renderer, enforces sender ownership, and provides getActionContext()', async () => {
    let aborted = false
    let observedSource: unknown
    const store = createStore('main-store', {
      autoRegister: false,
      state: {},
      actions: () => ({
        async wait() {
          const ctx = getActionContext()
          observedSource = ctx?.source
          await new Promise<void>((_resolve, reject) => {
            ctx?.signal.addEventListener(
              'abort',
              () => {
                aborted = true
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
        },
      }),
    })
    const runtime = setupTestRuntime({ stores: [store] })
    const sender1 = new FakeSender(11)
    const sender2 = new FakeSender(12)

    const pending = invoke(
      event(sender1),
      makeRequest({
        type: 'ACTION',
        action: 'wait',
        args: [],
        commandId: 'cmd-cancel',
      }),
    )
    await Promise.resolve()
    expect(observedSource).toEqual({
      kind: 'renderer',
      webContentsId: 11,
      frameRoutingId: 0,
      url: 'app://main',
    })

    expect(
      await invoke(event(sender2), makeRequest({ type: 'CANCEL_ACTION', commandId: 'cmd-cancel' })),
    ).toEqual({ ok: true })
    expect(aborted).toBe(false)

    expect(
      await invoke(event(sender1), makeRequest({ type: 'CANCEL_ACTION', commandId: 'cmd-cancel' })),
    ).toEqual({ ok: true })
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ABORTED' } })
    expect(aborted).toBe(true)
    runtime.dispose()
  })

  test('enforces main-frame, authorize, envelope validation, and onError diagnostics', async () => {
    const onError = vi.fn()
    const store = createStore('main-store', {
      autoRegister: false,
      version: 2,
      state: { count: 0 },
      actions: () => ({
        failWithUncloneableData() {
          throw new MirelError('ACTION_FAILED', 'bad', { fn: () => {} })
        },
      }),
    })
    const runtime = setupTestRuntime({
      stores: [store],
      authorize: (context) => context.url !== 'app://denied',
      onError,
    })

    const sender = new FakeSender(2)
    expect(await invoke(event(sender, false), subscribeRequest('r1', 'main-store', 2))).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN' },
    })

    const deniedSender = new FakeSender(3)
    deniedSender.mainFrame.url = 'app://denied'
    expect(await invoke(event(deniedSender), subscribeRequest('r2', 'main-store', 2))).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN' },
    })

    expect(await invoke(event(sender), null)).toMatchObject({ ok: false, error: { code: 'INVALID_MESSAGE' } })
    expect(
      await invoke(event(sender), {
        protocolVersion: 99,
        contractVersion: 2,
        store: 'main-store',
        type: 'SUBSCRIBE',
      }),
    ).toMatchObject({ ok: false, error: { code: 'PROTOCOL_MISMATCH' } })
    expect(await invoke(event(sender), subscribeRequest('r3', 'missing', 2))).toMatchObject({
      ok: false,
      error: { code: 'STORE_NOT_FOUND' },
    })
    expect(await invoke(event(sender), subscribeRequest('r4', 'main-store', 1))).toMatchObject({
      ok: false,
      error: { code: 'CONTRACT_MISMATCH' },
    })
    expect(
      await invoke(event(sender), {
        protocolVersion: 1,
        contractVersion: 2,
        store: 'main-store',
        type: 'NOPE',
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_MESSAGE' } })

    const actionFail = await invoke(
      event(sender),
      makeRequest(
        {
          type: 'ACTION',
          action: 'failWithUncloneableData',
          args: [],
          commandId: 'c-err',
        },
        'main-store',
        2,
      ),
    )
    expect(actionFail).toMatchObject({ ok: false, error: { code: 'ACTION_FAILED', message: 'bad' } })
    expect(actionFail.ok).toBe(false)
    if (!actionFail.ok) expect('data' in actionFail.error).toBe(false)
    expect(onError).toHaveBeenCalled()

    runtime.dispose()
  })

  test('cleans up on navigation, renderer crash, destroy, and detaches listeners on dispose', async () => {
    let aborts = 0
    const store = createStore('main-store', {
      autoRegister: false,
      state: { count: 0 },
      actions: () => ({
        async wait() {
          const ctx = getActionContext()
          await new Promise<void>((_resolve, reject) => {
            ctx?.signal.addEventListener(
              'abort',
              () => {
                aborts += 1
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
        },
      }),
    })
    const runtime = setupTestRuntime({ stores: [store] })
    const sender = new FakeSender(6)
    const fakeEvent = event(sender)

    expect(await invoke(fakeEvent, subscribeRequest('req-nav'))).toEqual({
      ok: true,
    })
    expect(sender.messages).toHaveLength(1)

    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    store.set({ count: 1 })
    await Promise.resolve()
    expect(sender.messages).toHaveLength(2)

    const navAction = invoke(
      fakeEvent,
      makeRequest({ type: 'ACTION', action: 'wait', args: [], commandId: 'nav-wait' }),
    )
    await Promise.resolve()
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(await navAction).toMatchObject({ ok: false, error: { code: 'ABORTED' } })
    expect(aborts).toBe(1)

    store.set({ count: 2 })
    await Promise.resolve()
    expect(sender.messages).toHaveLength(2)

    expect(await invoke(fakeEvent, subscribeRequest('req-crash'))).toEqual({
      ok: true,
    })
    const crashAction = invoke(
      fakeEvent,
      makeRequest({ type: 'ACTION', action: 'wait', args: [], commandId: 'crash-wait' }),
    )
    await Promise.resolve()
    sender.emit('render-process-gone')
    expect(await crashAction).toMatchObject({ ok: false, error: { code: 'ABORTED' } })
    expect(aborts).toBe(2)

    const destroyedSender = new FakeSender(7)
    const destroyAction = invoke(
      event(destroyedSender),
      makeRequest({ type: 'ACTION', action: 'wait', args: [], commandId: 'dest-wait' }),
    )
    await Promise.resolve()
    destroyedSender.destroy()
    expect(await destroyAction).toMatchObject({ ok: false, error: { code: 'ABORTED' } })

    runtime.dispose()
    expect(sender.listeners.size).toBe(0)
  })

  test('rejects duplicate active runtime, duplicate stores, invalid batching, and duplicate dispose', () => {
    const store = createStore('main-store', { autoRegister: false, state: {} })
    expect(() => setupTestRuntime({ stores: [store, store] })).toThrow(/more than once/)
    expect(() => setupTestRuntime({ batching: { intervalMs: -1 } })).toThrow(/intervalMs/)
    expect(() => setupTestRuntime({ batching: { intervalMs: 2_147_483_647 } })).toThrow(/intervalMs/)

    const runtime = setupTestRuntime({ stores: [store] })
    expect(() => setupTestRuntime({ stores: [store] })).toThrow(/already active/)
    runtime.dispose()
    expect(() => runtime.dispose()).toThrow(/already disposed/)

    // Outside Electron without an injected ipcMain, createRuntime fails lazily with TRANSPORT_DISCONNECTED.
    expect(() => createRuntime({ stores: [store] })).toThrow(/Electron ipcMain is unavailable/)
  })

  test('includes store and action metadata in onError for request-phase authorization denials', async () => {
    const errors: Array<{ phase: string; store?: string; action?: string; webContentsId?: number }> = []
    const store = createStore('secured-store', {
      autoRegister: false,
      state: { count: 0 },
      actions: () => ({
        secret() {},
      }),
    })
    const runtime = setupTestRuntime({
      stores: [store],
      authorize: ({ action: actionName }) => actionName !== 'secret',
      onError: (evt) => errors.push(evt),
    })

    const sender = new FakeSender(21)
    expect(
      await invoke(
        event(sender),
        makeRequest({ type: 'ACTION', action: 'secret', args: [], commandId: 'cmd-deny' }, 'secured-store'),
      ),
    ).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    expect(errors).toEqual([
      expect.objectContaining({
        phase: 'request',
        store: 'secured-store',
        action: 'secret',
        webContentsId: 21,
      }),
    ])
    runtime.dispose()
  })

  test('shares commit batching per store across windows and skips pre-snapshot commits for mid-batch joiners', async () => {
    vi.useFakeTimers()
    const store = createStore('shared-batch', { autoRegister: false, state: { n: 0, label: 'init' } })
    const runtime = setupTestRuntime({ stores: [store], batching: { intervalMs: 25 } })

    const sender1 = new FakeSender(31)
    const sender2 = new FakeSender(32)
    const sender3 = new FakeSender(33)

    expect(await invoke(event(sender1), subscribeRequest('r-1', 'shared-batch'))).toEqual({ ok: true })

    store.set({ n: 1 })

    expect(await invoke(event(sender2), subscribeRequest('r-2', 'shared-batch'))).toEqual({ ok: true })

    await vi.advanceTimersByTimeAsync(25)
    const s1Commits1 = sender1.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    const s2Commits1 = sender2.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    expect(s1Commits1).toHaveLength(1)
    expect(s2Commits1).toHaveLength(0)

    store.set({ n: 2, label: 'v2' })
    expect(await invoke(event(sender3), subscribeRequest('r-3', 'shared-batch'))).toEqual({ ok: true })
    store.set({ n: 3 })

    await vi.advanceTimersByTimeAsync(25)
    const s1Batch2 = (
      sender1.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS').at(-1)?.message as {
        commits: Array<{ baseRevision: number; revision: number; changes: unknown[] }>
      }
    ).commits
    const s2Batch2 = (
      sender2.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS').at(-1)?.message as {
        commits: Array<{ baseRevision: number; revision: number; changes: unknown[] }>
      }
    ).commits
    const s3Batch2 = (
      sender3.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS').at(-1)?.message as {
        commits: Array<{ baseRevision: number; revision: number; changes: unknown[] }>
      }
    ).commits

    expect(s1Batch2).toHaveLength(1)
    expect(s1Batch2[0]).toMatchObject({
      baseRevision: 1,
      revision: 3,
      changes: [
        // Existing-key replacements cannot change key order, so the earlier write to `n` is pruned.
        { kind: 'prop', op: 'set', path: ['label'], value: 'v2' },
        { kind: 'prop', op: 'set', path: ['n'], value: 3 },
      ],
    })
    expect(s2Batch2).toEqual(s1Batch2)

    expect(s3Batch2).toHaveLength(1)
    expect(s3Batch2[0]).toMatchObject({
      baseRevision: 2,
      revision: 3,
      changes: [{ kind: 'prop', op: 'set', path: ['n'], value: 3 }],
    })

    store.set({ n: 4 })
    await invoke(
      event(sender1),
      makeRequest({ type: 'UNSUBSCRIBE', subscriptionId: 'sub-1' }, 'shared-batch'),
    )
    await invoke(
      event(sender2),
      makeRequest({ type: 'UNSUBSCRIBE', subscriptionId: 'sub-1' }, 'shared-batch'),
    )
    await invoke(
      event(sender3),
      makeRequest({ type: 'UNSUBSCRIBE', subscriptionId: 'sub-1' }, 'shared-batch'),
    )
    const countsBeforeTimer = [sender1.messages.length, sender2.messages.length, sender3.messages.length]
    await vi.advanceTimersByTimeAsync(25)
    expect([sender1.messages.length, sender2.messages.length, sender3.messages.length]).toEqual(
      countsBeforeTimer,
    )

    runtime.dispose()
    vi.useRealTimers()
  })
})

test('identical active command IDs are isolated per sender and a duplicate from the same sender is rejected', async () => {
  const signals = new Map<number, AbortSignal>()
  const store = createStore('main-store', {
    autoRegister: false,
    state: {},
    actions: () => ({
      wait() {
        const { signal, source } = getActionContext()
        signals.set(source.webContentsId!, signal)
        return new Promise<void>(() => {})
      },
    }),
  })
  const runtime = setupTestRuntime({ stores: [store] })
  const a = event(new FakeSender(100))
  const b = event(new FakeSender(101))
  const command = makeRequest({ type: 'ACTION', commandId: 'one', action: 'wait', args: [] })
  const first = invoke(a, command)
  const second = invoke(b, command)
  await expect(invoke(a, command)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_MESSAGE' } })
  await invoke(a, makeRequest({ type: 'CANCEL_ACTION', commandId: 'one' }))
  expect(signals.get(100)?.aborted).toBe(true)
  expect(signals.get(101)?.aborted).toBe(false)
  await expect(first).resolves.toMatchObject({ ok: false, error: { code: 'ABORTED' } })
  expect(a.sender.listeners.size).toBe(0)
  runtime.dispose()
  expect(signals.get(101)?.aborted).toBe(true)
  await expect(second).resolves.toMatchObject({ ok: false, error: { code: 'TRANSPORT_DISCONNECTED' } })
})

test('late unsubscribe only closes the pending subscription it observed on arrival', async () => {
  const store = createStore('main-store', { autoRegister: false, state: { n: 0 } })
  let allowSubscribe!: (v: boolean) => void
  let allowUnsubscribe!: (v: boolean) => void
  const runtime = setupTestRuntime({
    stores: [store],
    authorize: ({ type }) => {
      if (type === 'SUBSCRIBE')
        return new Promise((r) => {
          allowSubscribe = r
        })
      if (type === 'UNSUBSCRIBE')
        return new Promise((r) => {
          allowUnsubscribe = r
        })
      return true
    },
  })
  const sender = new FakeSender(200)
  const ev = event(sender)
  const start = () =>
    invoke(ev, makeRequest({ type: 'SUBSCRIBE', requestId: 'first', subscriptionId: 'shared' }))
  const stop = () => invoke(ev, makeRequest({ type: 'UNSUBSCRIBE', subscriptionId: 'shared' }))
  const first = start()
  const release = stop()
  allowSubscribe(true)
  await first
  allowUnsubscribe(true)
  await release
  expect(sender.listeners.size).toBe(0)
  const second = start()
  allowSubscribe(true)
  await second
  const late = stop()
  await invoke(ev, makeRequest({ type: 'RESYNC', subscriptionId: 'shared', requestId: 'replacement' }))
  allowUnsubscribe(true)
  await late
  store.set({ n: 1 })
  await Promise.resolve()
  expect(sender.messages.at(-1)?.message).toMatchObject({ type: 'COMMITS', commits: [{ revision: 1 }] })
  runtime.dispose()
})

test('disposing an auto-registered store cannot remove a replacement registered under the same name', async () => {
  const original = createStore('auto-identity', { state: { n: 0 } })
  const runtime = configureMain({ ipcMain: electronMock.ipcMain })
  try {
    runtime.unregister(original.name)
    runtime.register(createStore(original.name, { autoRegister: false, state: { n: 1 } }))
    original.dispose()
    expect(runtime.unregister(original.name)).toBe(true)
  } finally {
    runtime.dispose()
  }
})

test('rejects duplicate auto-registered store names before configureMain() runs', () => {
  const first = createStore('auto-duplicate-preboot', { state: { n: 0 } })
  try {
    expect(() => createStore('auto-duplicate-preboot', { state: { n: 1 } })).toThrow(/more than once/)
  } finally {
    first.dispose()
  }
})

test('isolates throwing onError callbacks across request, action, and send phases without dropping sibling delivery', async () => {
  const store = createStore('on-error-isolation', {
    autoRegister: false,
    state: { count: 0 },
    actions: () => ({
      boom() {
        throw new Error('handler failure')
      },
    }),
  })
  const onError = vi.fn(() => {
    throw new Error('onError crashed')
  })
  const runtime = setupTestRuntime({ stores: [store], onError })
  try {
    const failingSender = new FakeSender(301)
    const healthySender = new FakeSender(302)
    await expect(invoke(event(failingSender), null)).resolves.toMatchObject({
      ok: false,
      error: { code: 'INVALID_MESSAGE' },
    })
    await expect(
      invoke(
        event(failingSender),
        makeRequest({ type: 'ACTION', action: 'boom', args: [], commandId: 'cmd-boom' }, store.name),
      ),
    ).resolves.toMatchObject({
      type: 'ACTION_RESULT',
      ok: false,
      error: { code: 'ACTION_FAILED', message: 'handler failure' },
    })

    expect(await invoke(event(failingSender), subscribeRequest('req-fail', store.name))).toEqual({ ok: true })
    expect(await invoke(event(healthySender), subscribeRequest('req-ok', store.name))).toEqual({ ok: true })
    failingSender.throwOnSend = true
    store.set({ count: 1 })
    await Promise.resolve()
    expect(healthySender.messages.at(-1)?.message).toMatchObject({
      type: 'COMMITS',
      commits: [{ baseRevision: 0, revision: 1 }],
    })
    expect(failingSender.listeners.size).toBe(0)
    expect(onError).toHaveBeenCalledTimes(3)
  } finally {
    runtime.dispose()
    store.dispose()
  }
})

test('supports leading-edge interval batching for immediate idle delivery and coalesced bursts', async () => {
  vi.useFakeTimers()
  const store = createStore('leading-batch', { autoRegister: false, state: { n: 0 } })
  const runtime = setupTestRuntime({ stores: [store], batching: { intervalMs: 20, leading: true } })
  try {
    const sender = new FakeSender(310)
    expect(await invoke(event(sender), subscribeRequest('req-lead', store.name))).toEqual({ ok: true })
    expect(sender.messages[0]?.message).toMatchObject({ type: 'SNAPSHOT', batchIntervalMs: 20 })

    // First write after idle flushes on the next microtask without waiting for intervalMs.
    store.set({ n: 1 })
    await Promise.resolve()
    const afterFirst = sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0]?.message).toMatchObject({ commits: [{ baseRevision: 0, revision: 1 }] })

    // Subsequent writes within the cooldown window coalesce into one timed Range Commit.
    await vi.advanceTimersByTimeAsync(5)
    store.set({ n: 2 })
    store.set({ n: 3 })
    await Promise.resolve()
    expect(sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(14)
    expect(sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    const afterBurst = sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    expect(afterBurst).toHaveLength(2)
    expect(afterBurst[1]?.message).toMatchObject({
      commits: [
        { baseRevision: 1, revision: 3, changes: [{ kind: 'prop', op: 'set', path: ['n'], value: 3 }] },
      ],
    })

    // After the cooldown expires, the next isolated write flushes immediately again.
    await vi.advanceTimersByTimeAsync(20)
    store.set({ n: 4 })
    await Promise.resolve()
    expect(sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')).toHaveLength(3)
  } finally {
    runtime.dispose()
    store.dispose()
    vi.useRealTimers()
  }
})

test('flushes queued commits early when maxBatchSize is reached and validates batching options', async () => {
  vi.useFakeTimers()
  expect(() => setupTestRuntime({ batching: { intervalMs: 16, maxBatchSize: 0 } })).toThrow(/maxBatchSize/)
  expect(() => setupTestRuntime({ batching: { intervalMs: 16, maxBatchSize: 1.5 } })).toThrow(/maxBatchSize/)
  expect(() =>
    setupTestRuntime({ batching: { intervalMs: 16, leading: 'yes' as unknown as boolean } }),
  ).toThrow(/leading/)

  const store = createStore('max-batch', { autoRegister: false, state: { n: 0 } })
  const runtime = setupTestRuntime({ stores: [store], batching: { intervalMs: 25, maxBatchSize: 2 } })
  try {
    const sender = new FakeSender(311)
    expect(await invoke(event(sender), subscribeRequest('req-cap', store.name))).toEqual({ ok: true })

    for (let i = 1; i <= 5; i += 1) store.set({ n: i })
    const early = sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    expect(early).toHaveLength(2)
    expect(early[0]?.message).toMatchObject({ commits: [{ baseRevision: 0, revision: 2 }] })
    expect(early[1]?.message).toMatchObject({ commits: [{ baseRevision: 2, revision: 4 }] })

    await vi.advanceTimersByTimeAsync(25)
    const all = sender.messages.filter((m) => (m.message as { type: string }).type === 'COMMITS')
    expect(all).toHaveLength(3)
    expect(all[2]?.message).toMatchObject({ commits: [{ baseRevision: 4, revision: 5 }] })
  } finally {
    runtime.dispose()
    store.dispose()
    vi.useRealTimers()
  }
})

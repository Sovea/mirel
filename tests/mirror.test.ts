import { beforeEach, describe, expect, test, vi } from 'vitest'
import { MirelError, type StoreLike } from '../src'
import type { RendererRequest, RequestResult, SnapshotMessage } from '../src/internal/protocol'
import {
  type Transport,
  configureRenderer,
  createBridgeTransport,
  createStore,
  resetRendererConfig,
} from '../src/renderer'

class FakeTransport implements Transport {
  requests: RendererRequest[] = []
  listener?: (message: unknown) => void
  actionResult?: (
    request: Extract<RendererRequest, { type: 'ACTION' }>,
  ) => RequestResult | Promise<RequestResult>
  subscribeResult?: () => RequestResult | Promise<RequestResult>

  get lastSubscription() {
    for (let index = this.requests.length - 1; index >= 0; index -= 1) {
      const request = this.requests[index]
      if (request && (request.type === 'SUBSCRIBE' || request.type === 'RESYNC')) return request
    }
    throw new Error('No SUBSCRIBE or RESYNC request recorded')
  }

  async request(rawRequest: unknown): Promise<RequestResult> {
    const request = rawRequest as RendererRequest
    this.requests.push(request)
    if (request.type === 'ACTION' && this.actionResult) return this.actionResult(request)
    if (request.type === 'SUBSCRIBE' && this.subscribeResult) return this.subscribeResult()
    return { ok: true }
  }

  listen(listener: (message: unknown) => void): () => void {
    this.listener = listener
    return () => {
      this.listener = undefined
    }
  }

  emit(message: unknown): void {
    this.listener?.(message)
  }
}

type MirrorStore = StoreLike<
  'mirror',
  { count: number; unrelated: number },
  {
    increment(amount: number): number
    slow(): void
  }
>

const defaultInitial = { count: 0, unrelated: 0 }

function snapshot(
  { subscriptionId, requestId }: Pick<SnapshotMessage, 'subscriptionId' | 'requestId'>,
  streamId = 'stream-1',
  revision = 0,
  state: Record<string, unknown> = { count: 0, unrelated: 0 },
) {
  return {
    type: 'SNAPSHOT',
    protocolVersion: 1,
    contractVersion: 1,
    store: 'mirror',
    subscriptionId,
    requestId,
    hostEpoch: 'epoch-1',
    streamId,
    revision,
    state,
  }
}

function commits(streamId: string, baseRevision: number, revision: number, prop: string, value: number) {
  return {
    type: 'COMMITS',
    protocolVersion: 1,
    contractVersion: 1,
    store: 'mirror',
    hostEpoch: 'epoch-1',
    streamId,
    commits: [{ baseRevision, revision, changes: [{ kind: 'prop', op: 'set', path: [prop], value }] }],
  }
}

async function tick(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('RendererStore (createStore)', () => {
  test('resolves bridge lazily, supports optional initialState, and returns referentially stable Proxy actions', async () => {
    // Creating a store with no bridge on globalThis must NOT throw!
    const lazyStore = createStore<MirrorStore>('mirror')
    expect(lazyStore.getState()).toBeUndefined()
    expect(lazyStore.actions.increment).toBe(lazyStore.actions.increment)
    expect((lazyStore.actions as Record<string, unknown>).then).toBeUndefined()

    // Subscribing without a bridge transitions gracefully to stale rather than throwing synchronously.
    const unsubMissing = lazyStore.subscribe(() => {})
    expect(lazyStore.getStatus().phase).toBe('stale')
    expect(lazyStore.getStatus().error?.code).toBe('TRANSPORT_DISCONNECTED')
    unsubMissing()

    // configureRenderer() switches transport cleanly across generations.
    const transport = new FakeTransport()
    configureRenderer({ transport })
    try {
      const unsub = lazyStore.subscribe(() => {})
      expect(lazyStore.getState()).toBeUndefined()
      transport.emit(snapshot(transport.lastSubscription, 's1', 1, { count: 9, unrelated: 1 }))
      expect(lazyStore.getState()).toEqual({ count: 9, unrelated: 1 })
      unsub()
    } finally {
      resetRendererConfig()
    }
    // After resetRendererConfig(), local state resets cleanly to initialState (undefined).
    expect(lazyStore.getState()).toBeUndefined()
    lazyStore.dispose()
  })

  test('dispatches unsubscribed one-shot actions directly without downloading a Snapshot', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    transport.actionResult = (request) => ({
      type: 'ACTION_RESULT',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-1',
      commandId: request.commandId,
      visibleThroughRevision: 1,
      ok: true,
      result: 5,
    })

    await expect(store.actions.increment(5)).resolves.toBe(5)
    expect(transport.requests.map((r) => r.type)).toEqual(['ACTION'])
    expect(store.getStatus().phase).toBe('idle')
  })

  test('queues actions while subscribing and settles only after visibleThroughRevision arrives', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const unsubscribe = store.subscribe(() => {})
    transport.actionResult = (request) => ({
      type: 'ACTION_RESULT',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-1',
      commandId: request.commandId,
      visibleThroughRevision: 1,
      ok: true,
      result: 1,
    })

    let settled = false
    const result = store.actions.increment(1).then((value) => {
      settled = true
      return value
    })
    expect(transport.requests.map((request) => request.type)).toEqual(['SUBSCRIBE'])

    transport.emit(snapshot(transport.lastSubscription))
    await tick()
    expect(transport.requests.some((request) => request.type === 'ACTION')).toBe(true)
    expect(settled).toBe(false)

    transport.emit(commits('stream-1', 0, 1, 'count', 1))
    await expect(result).resolves.toBe(1)
    expect(store.getState().count).toBe(1)
    unsubscribe()
  })

  test('propagates AbortSignal and timeoutMs via CANCEL_ACTION', async () => {
    vi.useFakeTimers()
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    transport.actionResult = () => new Promise(() => {})

    const controller = new AbortController()
    const aborted = store.invoke('slow', [], { signal: controller.signal })
    await Promise.resolve()
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ code: 'ABORTED' })
    expect(transport.requests.some((r) => r.type === 'CANCEL_ACTION')).toBe(true)

    const timedOut = store.invoke('slow', [], { timeoutMs: 50 })
    const timedOutExpectation = expect(timedOut).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(50)
    await timedOutExpectation
    expect(transport.requests.filter((r) => r.type === 'CANCEL_ACTION')).toHaveLength(2)
    vi.useRealTimers()
  })

  test('buffers pre-snapshot commits and publishes snapshot plus buffered commits in one notification', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)

    transport.emit(commits('stream-1', 0, 1, 'count', 1))
    transport.emit(snapshot(transport.lastSubscription))
    await tick()

    expect(store.getState().count).toBe(1)
    expect(listener).toHaveBeenCalledTimes(1)
    listener.mockClear()

    transport.emit({
      type: 'COMMITS',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-1',
      streamId: 'stream-1',
      commits: [
        { baseRevision: 1, revision: 2, changes: [{ kind: 'prop', op: 'set', path: ['count'], value: 2 }] },
        {
          baseRevision: 2,
          revision: 3,
          changes: [{ kind: 'prop', op: 'set', path: ['unrelated'], value: 3 }],
        },
      ],
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getState()).toEqual({ count: 2, unrelated: 3 })
    unsubscribe()
  })

  test('ignores snapshots and stream closures with missing or mismatched subscription IDs', () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { transport })
    store.subscribe(() => {})
    const { subscriptionId, ...untagged } = snapshot(transport.lastSubscription)
    expect(subscriptionId).toEqual(expect.any(String))
    transport.emit(untagged)
    transport.emit({ ...untagged, subscriptionId: 'another-mirror' })
    expect(store.getStatus().phase).toBe('syncing')
    expect(store.getState()).toBeUndefined()

    transport.emit({ ...untagged, subscriptionId })
    const closed = {
      type: 'STREAM_CLOSED',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: untagged.hostEpoch,
      streamId: untagged.streamId,
      error: { code: 'FORBIDDEN', message: 'revoked' },
    }
    transport.emit(closed)
    transport.emit({ ...closed, subscriptionId: 'another-mirror' })
    expect(store.getStatus().phase).toBe('ready')
    transport.emit({ ...closed, subscriptionId })
    expect(store.getStatus().phase).toBe('stale')
    store.dispose()
  })

  test('resyncs gaps, ignores old streams and stale snapshots, and recovers from a matching snapshot', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const unsubscribe = store.subscribe(() => {})
    const firstSubscription = transport.lastSubscription
    transport.emit(snapshot(firstSubscription))

    transport.emit(commits('stream-1', 1, 2, 'count', 2))
    await tick()
    expect(transport.lastSubscription).toMatchObject({
      type: 'RESYNC',
      subscriptionId: firstSubscription.subscriptionId,
    })
    expect(transport.lastSubscription.requestId).not.toBe(firstSubscription.requestId)
    expect(store.getStatus().phase).toBe('resyncing')

    transport.emit(snapshot(firstSubscription, 'stream-1', 0, { count: 999, unrelated: 0 }))
    expect(store.getStatus().phase).toBe('resyncing')
    expect(store.getState().count).toBe(0)

    transport.emit(commits('stream-1', 0, 1, 'count', 99))
    expect(store.getState().count).toBe(0)

    transport.emit(snapshot(transport.lastSubscription, 'stream-2', 2, { count: 2, unrelated: 0 }))
    expect(store.getState().count).toBe(2)
    expect(store.getStatus()).toMatchObject({ phase: 'ready', revision: 2 })
    unsubscribe()
  })

  test('fails closed to stale on malformed resync snapshot or STREAM_CLOSED and recovers via resync()', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const unsubscribe = store.subscribe(() => {})
    transport.emit(snapshot(transport.lastSubscription))

    transport.emit(commits('stream-1', 2, 3, 'count', 3))
    expect(store.getStatus().phase).toBe('resyncing')

    transport.emit({
      type: 'SNAPSHOT',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      subscriptionId: transport.lastSubscription.subscriptionId,
      requestId: transport.lastSubscription.requestId,
      hostEpoch: 'epoch-1',
      streamId: 'stream-2',
      revision: 3,
      state: { bad: () => undefined },
    })
    expect(store.getStatus().phase).toBe('stale')
    expect(store.getStatus().error?.code).toBe('INVALID_SYNC_VALUE')

    store.resync()
    expect(store.getStatus().phase).toBe('syncing')
    transport.emit(snapshot(transport.lastSubscription, 'stream-3', 3, { count: 3, unrelated: 0 }))
    expect(store.getStatus()).toMatchObject({ phase: 'ready', revision: 3 })

    transport.emit({
      type: 'STREAM_CLOSED',
      subscriptionId: transport.lastSubscription.subscriptionId,
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-1',
      streamId: 'stream-3',
      error: { code: 'FORBIDDEN', message: 'revoked' },
    })
    expect(store.getStatus().phase).toBe('stale')
    expect(store.getStatus().error?.code).toBe('FORBIDDEN')
    unsubscribe()
  })

  test('resyncs without resolving ready() when a buffered pre-snapshot commit has a gap', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    let readyResolved = false
    const readyPromise = store.ready().then(() => {
      readyResolved = true
    })

    transport.emit(commits('stream-1', 1, 2, 'count', 2))
    transport.emit(snapshot(transport.lastSubscription))
    await tick()

    expect(readyResolved).toBe(false)
    expect(store.getStatus().phase).toBe('resyncing')

    transport.emit(snapshot(transport.lastSubscription, 'stream-2', 2, { count: 2, unrelated: 0 }))
    await expect(readyPromise).resolves.toBeUndefined()
    expect(store.getState().count).toBe(2)
  })

  test('delays unsubscribe by one macrotask, detaches listener, marks retained data stale, and handles dispose()', async () => {
    vi.useFakeTimers()
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const unsubscribe = store.subscribe(() => {})
    transport.emit(snapshot(transport.lastSubscription))
    expect(transport.listener).toBeDefined()
    unsubscribe()

    expect(transport.requests.some((request) => request.type === 'UNSUBSCRIBE')).toBe(false)
    await vi.runAllTimersAsync()
    expect(transport.requests.at(-1)).toMatchObject({
      type: 'UNSUBSCRIBE',
      subscriptionId: transport.lastSubscription.subscriptionId,
    })
    expect(transport.listener).toBeUndefined()
    expect(store.getStatus().phase).toBe('stale')

    store.dispose()
    expect(store.getStatus().phase).toBe('disposed')
    expect(() => store.dispose()).toThrow(MirelError)
    const disposedCall = store.invoke('increment', [1])
    await expect(disposedCall).rejects.toMatchObject({ code: 'ALREADY_DISPOSED' })
    vi.useRealTimers()
  })

  test('createBridgeTransport resolves lazily and wires every request type (both key and direct bridge getter)', async () => {
    const missingTransport = createBridgeTransport({ key: '__missing_bridge__' })
    await expect(missingTransport.request({ type: 'SUBSCRIBE' })).rejects.toMatchObject({
      code: 'TRANSPORT_DISCONNECTED',
    })
    expect(() => missingTransport.listen(() => {})).toThrow(/preload bridge/)

    const listeners = new Map<number, (message: unknown) => void>()
    let nextId = 1
    const called: string[] = []
    const fakeBridge = {
      subscribe: async () => {
        called.push('SUBSCRIBE')
        return { ok: true }
      },
      unsubscribe: async () => {
        called.push('UNSUBSCRIBE')
        return { ok: true }
      },
      resync: async () => {
        called.push('RESYNC')
        return { ok: true }
      },
      ack: () => {
        called.push('ACK')
      },
      action: async () => {
        called.push('ACTION')
        return { ok: true }
      },
      cancelAction: async () => {
        called.push('CANCEL_ACTION')
        return { ok: true }
      },
      listen: (fn: (m: unknown) => void) => {
        const id = nextId++
        listeners.set(id, fn)
        return id
      },
      unlisten: (id: number) => {
        listeners.delete(id)
      },
    }

    const transport = createBridgeTransport({ bridge: () => fakeBridge as never })
    const received: unknown[] = []
    const unlisten = transport.listen((msg) => received.push(msg))
    for (const fn of listeners.values()) fn({ hello: true })
    expect(received).toEqual([{ hello: true }])
    unlisten()
    expect(listeners.size).toBe(0)

    const subscription = {
      protocolVersion: 1,
      contractVersion: 1,
      store: 's',
      subscriptionId: 'sub-1',
    }
    await transport.request({ ...subscription, type: 'SUBSCRIBE', requestId: 'r' })
    await transport.request({ ...subscription, type: 'RESYNC', requestId: 'r2' })
    await transport.request({ ...subscription, type: 'UNSUBSCRIBE' })
    await transport.request({
      type: 'ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 's',
      action: 'a',
      args: [],
      commandId: 'c',
    })
    await transport.request({
      type: 'CANCEL_ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 's',
      commandId: 'c',
    })
    transport.send?.({ ...subscription, type: 'ACK', streamId: 'st', revision: 1 })
    expect(called).toEqual(['SUBSCRIBE', 'RESYNC', 'UNSUBSCRIBE', 'ACTION', 'CANCEL_ACTION', 'ACK'])
  })

  test('enforces visibleThroughRevision barrier on action failures and rejects when hostEpoch changes', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const unsubscribe = store.subscribe(() => {})
    transport.emit(snapshot(transport.lastSubscription))

    transport.actionResult = (request) => ({
      type: 'ACTION_RESULT',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-1',
      commandId: request.commandId,
      visibleThroughRevision: 1,
      ok: false,
      error: { code: 'ACTION_FAILED', message: 'failed after commit' },
    })

    let rejected = false
    const failing = store.actions.increment(1).catch((err: MirelError) => {
      rejected = true
      return err
    })
    await tick()
    expect(rejected).toBe(false)

    transport.emit(commits('stream-1', 0, 1, 'count', 1))
    const err = await failing
    expect(err).toBeInstanceOf(MirelError)
    if (err instanceof MirelError) {
      expect(err.message).toBe('failed after commit')
    }
    expect(store.getState().count).toBe(1)

    transport.emit(commits('stream-1', 0, 1, 'count', 999))
    expect(store.getState().count).toBe(1)

    transport.actionResult = (request) => ({
      type: 'ACTION_RESULT',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-old',
      commandId: request.commandId,
      visibleThroughRevision: 2,
      ok: true,
      result: 2,
    })
    const epochMismatch = store.actions.increment(1)
    await tick()
    expect(store.getStatus().phase).toBe('resyncing')
    transport.emit({
      ...snapshot(transport.lastSubscription, 'stream-new', 2, { count: 2, unrelated: 0 }),
      hostEpoch: 'epoch-new',
    })
    await expect(epochMismatch).rejects.toMatchObject({ code: 'SYNC_FAILED' })
    unsubscribe()
  })

  test('applies squashed Range Commits, skips duplicate ranges, and resyncs partial overlaps or invalid ranges', async () => {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { initialState: defaultInitial, transport })
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)
    transport.emit(snapshot(transport.lastSubscription, 'stream-1', 0, { count: 0, unrelated: 0 }))
    listener.mockClear()

    transport.emit({
      type: 'COMMITS',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      hostEpoch: 'epoch-1',
      streamId: 'stream-1',
      commits: [
        {
          baseRevision: 0,
          revision: 5,
          changes: [
            { kind: 'prop', op: 'set', path: ['count'], value: 5 },
            { kind: 'prop', op: 'set', path: ['unrelated'], value: 10 },
          ],
        },
      ],
    })
    expect(store.getState()).toEqual({ count: 5, unrelated: 10 })
    expect(store.getStatus()).toMatchObject({ phase: 'ready', revision: 5 })
    expect(listener).toHaveBeenCalledTimes(1)

    transport.emit(commits('stream-1', 1, 5, 'count', 999))
    expect(store.getState()).toEqual({ count: 5, unrelated: 10 })
    expect(listener).toHaveBeenCalledTimes(1)

    transport.emit(commits('stream-1', 3, 7, 'count', 7))
    expect(store.getStatus().phase).toBe('resyncing')
    transport.emit(snapshot(transport.lastSubscription, 'stream-2', 7, { count: 7, unrelated: 10 }))
    expect(store.getStatus()).toMatchObject({ phase: 'ready', revision: 7 })

    transport.emit(commits('stream-2', 7, 7, 'count', 8))
    expect(store.getStatus().phase).toBe('resyncing')
    unsubscribe()
  })
})

describe('snapshot and revision deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    return () => vi.useRealTimers()
  })

  function start() {
    const transport = new FakeTransport()
    const store = createStore<MirrorStore>('mirror', { transport })
    store.subscribe(() => {})
    let target = 0
    transport.actionResult = ({ commandId }) => ({
      type: 'ACTION_RESULT',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'mirror',
      commandId,
      hostEpoch: 'epoch-1',
      visibleThroughRevision: ++target,
      ok: true,
      result: target,
    })
    return { store, transport }
  }

  test('ignores the first snapshot after the replacement request and clears the timer on success', async () => {
    const { store, transport } = start()
    const initial = transport.lastSubscription
    await vi.advanceTimersByTimeAsync(5_000)
    const recovery = transport.lastSubscription
    expect(recovery.type).toBe('RESYNC')
    expect(recovery.subscriptionId).toBe(initial.subscriptionId)
    expect(recovery.requestId).not.toBe(initial.requestId)
    transport.emit(snapshot(initial))
    expect(store.getStatus().phase).toBe('resyncing')
    transport.emit(snapshot(recovery, 'fresh', 1))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.getStatus()).toEqual({ phase: 'ready', revision: 1 })
    expect(vi.getTimerCount()).toBe(0)
    store.dispose()
  })

  test('checks recovery against the highest known revision after applying buffered commits', async () => {
    const { store, transport } = start()
    transport.emit(snapshot(transport.lastSubscription))
    const pending = store.actions.increment(1)
    await vi.advanceTimersByTimeAsync(250)
    expect(transport.lastSubscription.type).toBe('RESYNC')
    transport.emit(commits('fresh', 0, 1, 'count', 1))
    transport.emit(snapshot(transport.lastSubscription, 'fresh', 0))
    expect(await pending).toBe(1)
    expect(store.getState()?.count).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    store.dispose()
  })

  test('rejects an insufficient recovery once without publishing an older revision', async () => {
    const { store, transport } = start()
    transport.emit(snapshot(transport.lastSubscription))
    const results = [store.actions.increment(1), store.actions.increment(1)].map((action) =>
      expect(action).rejects.toMatchObject({
        code: 'SYNC_FAILED',
        data: { reason: 'revision-regression', target: 2 },
      }),
    )
    await vi.advanceTimersByTimeAsync(250)
    transport.emit(snapshot(transport.lastSubscription, 'fresh', 1))
    await Promise.all(results)
    expect(store.getStatus().phase).toBe('stale')
    expect(vi.getTimerCount()).toBe(0)
    store.dispose()
  })

  test('rejects old actions but accepts the new host starting at revision zero', async () => {
    const { store, transport } = start()
    transport.emit(snapshot(transport.lastSubscription))
    const result = expect(store.actions.increment(1)).rejects.toMatchObject({ code: 'SYNC_FAILED' })
    await vi.advanceTimersByTimeAsync(250)
    transport.emit({ ...snapshot(transport.lastSubscription, 'fresh', 0), hostEpoch: 'epoch-2' })
    await result
    expect(store.getStatus()).toEqual({ phase: 'ready', revision: 0 })
    store.dispose()
  })

  test('gives a later outstanding target time to arrive after the first is reached', async () => {
    const { store, transport } = start()
    transport.emit(snapshot(transport.lastSubscription))
    const first = store.actions.increment(1)
    await vi.advanceTimersByTimeAsync(200)
    const second = store.actions.increment(1)
    await vi.advanceTimersByTimeAsync(1)
    transport.emit(commits('stream-1', 0, 1, 'count', 1))
    expect(await first).toBe(1)
    await vi.advanceTimersByTimeAsync(49)
    expect(transport.lastSubscription.type).toBe('SUBSCRIBE')
    // Second action was observed at t=200ms, so its 250ms grace window expires at t=450ms (not t=500ms).
    await vi.advanceTimersByTimeAsync(199)
    expect(transport.lastSubscription.type).toBe('SUBSCRIBE')
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.lastSubscription.type).toBe('RESYNC')
    transport.emit(snapshot(transport.lastSubscription, 'fresh', 2, { count: 2, unrelated: 0 }))
    expect(await second).toBe(2)
    store.dispose()
  })

  test('rejects timeoutMs exceeding 32-bit timer bounds', async () => {
    const { store, transport } = start()
    transport.emit(snapshot(transport.lastSubscription))
    await expect(store.invoke('increment', [1], { timeoutMs: 2_147_483_648 })).rejects.toMatchObject({
      code: 'INVALID_ACTION',
    })
    store.dispose()
  })

  test('rejects invalid batch hints before scheduling a revision timer', () => {
    const { store, transport } = start()
    transport.emit({ ...snapshot(transport.lastSubscription), batchIntervalMs: -1 })
    expect(transport.lastSubscription.type).toBe('RESYNC')
    transport.emit({ ...snapshot(transport.lastSubscription), batchIntervalMs: 2 ** 31 })
    expect(store.getStatus()).toMatchObject({ phase: 'stale', error: { code: 'INVALID_MESSAGE' } })
    expect(vi.getTimerCount()).toBe(0)
    store.dispose()
  })
})

test('a late error from a disposed handle cannot invalidate a sibling', async () => {
  const transport = new FakeTransport()
  const a = createStore<MirrorStore>('mirror', { transport })
  const b = createStore<MirrorStore>('mirror', { transport })
  a.subscribe(() => {})
  b.subscribe(() => {})
  transport.emit(snapshot(transport.lastSubscription))
  let reject!: (e: unknown) => void
  transport.actionResult = () =>
    new Promise((_, r) => {
      reject = r
    })
  const result = a.actions.slow()
  a.dispose()
  await expect(result).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })
  reject(new MirelError('TRANSPORT_DISCONNECTED', 'late failure'))
  await tick()
  transport.emit(commits('stream-1', 0, 1, 'count', 8))
  expect(b.getStatus()).toEqual({ phase: 'ready', revision: 1 })
  expect(b.getState()?.count).toBe(8)
  b.dispose()
})

test('reconfiguring a live handle drops the old subscription and cancels its outstanding actions', async () => {
  const old = new FakeTransport()
  const next = new FakeTransport()
  configureRenderer({ transport: old })
  const a = createStore<MirrorStore>('mirror')
  try {
    a.subscribe(() => {})
    old.emit(snapshot(old.lastSubscription))
    old.actionResult = () => new Promise(() => {})
    const result = a.actions.slow()
    configureRenderer({ transport: next })
    expect(a.getStatus().phase).toBe('syncing')
    await expect(result).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })
    expect(old.requests.map((r) => r.type)).toEqual(['SUBSCRIBE', 'ACTION', 'UNSUBSCRIBE', 'CANCEL_ACTION'])
    next.emit(snapshot(next.lastSubscription, 'next', 3))
    await a.ready()
    expect(a.getStatus().revision).toBe(3)
  } finally {
    a.dispose()
    resetRendererConfig()
  }
})

test('ready rejects if the transport fails or disposes the handle synchronously', async () => {
  const transport = new FakeTransport()
  const store = createStore<MirrorStore>('mirror', { transport })
  transport.listen = () => {
    store.dispose()
    return () => {}
  }
  await expect(store.ready()).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })
  expect(store.getStatus().phase).toBe('disposed')
  const missing = createStore<MirrorStore>('mirror', { key: '__missing_bridge__' })
  await expect(missing.ready()).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })
  missing.dispose()
})

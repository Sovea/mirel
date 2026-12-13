import { afterEach, describe, expect, test, vi } from 'vitest'
import type { MainDiagnosticEvent, RendererDiagnosticEvent } from '../src'
import type { MainMessage, RendererRequest } from '../src/internal/protocol'
import { createRuntime, createScopedStore, createStore } from '../src/main'
import {
  type Transport,
  configureRenderer,
  createScopedStore as createRendererScopedStore,
  createStore as createRendererStore,
  resetRendererConfig,
} from '../src/renderer'
import { createTestRuntime } from '../src/testing'

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const microtick = () => Promise.resolve().then(() => Promise.resolve())

function createControllableTransport(base: Transport, options?: { readonly omitSend?: boolean }) {
  let held = false
  const heldMessages: unknown[] = []
  const listeners = new Set<(message: unknown) => void>()
  const requests: RendererRequest[] = []
  const sent: unknown[] = []
  const received: MainMessage[] = []

  const detach = base.listen((message) => {
    received.push(message as MainMessage)
    if (held) {
      heldMessages.push(message)
      return
    }
    for (const listener of [...listeners]) listener(message)
  })

  const transport: Transport = {
    request(request) {
      requests.push(request as RendererRequest)
      return base.request(request)
    },
    listen(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ...(options?.omitSend
      ? {}
      : {
          send(message: unknown) {
            sent.push(message)
            base.send?.(message)
          },
        }),
  }

  return {
    transport,
    requests,
    sent,
    received,
    hold() {
      held = true
    },
    release() {
      held = false
      const batch = heldMessages.splice(0)
      for (const message of batch) {
        for (const listener of [...listeners]) listener(message)
      }
    },
    dispose() {
      detach()
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  resetRendererConfig()
})

describe('Backpressure & slow consumer protection', () => {
  test('pauses a slow subscriber, squashes pending commits, and resumes incrementally without a snapshot while siblings stay real-time', async () => {
    const mainEvents: MainDiagnosticEvent[] = []
    const host = createStore('stream', {
      autoRegister: false,
      state: { count: 0, text: '' },
    })
    type StreamStore = typeof host

    const env = createTestRuntime({
      stores: [host],
      backpressure: {
        maxInFlight: 2,
        maxPendingCommits: 20,
        maxPendingChanges: 100,
        onOverflow: 'resync',
      },
      diagnostics: (event) => mainEvents.push(event),
    })

    const fastClient = env.createStore<StreamStore>('stream')
    const fastUnsub = fastClient.subscribe(() => {})
    const slowControl = createControllableTransport(env.createTransport())
    const slowClient = createRendererStore<StreamStore>('stream', { transport: slowControl.transport })
    const slowUnsub = slowClient.subscribe(() => {})

    await Promise.all([fastClient.ready(), slowClient.ready()])

    // Freeze delivery to the slow window so it cannot acknowledge in-flight batches.
    slowControl.hold()

    // First 2 flushes fill maxInFlight = 2; subsequent 6 flushes are paused and squashed on Main.
    for (let i = 1; i <= 8; i++) {
      host.set({ count: i, text: `v${i}` })
      await microtick()
    }

    // Fast sibling stayed completely up to date with zero backpressure interference.
    expect(fastClient.getStatus().revision).toBe(8)
    expect(fastClient.getState()).toEqual({ count: 8, text: 'v8' })

    // Slow window received only the 2 in-flight COMMITS batches (not 8).
    const commitMessagesWhileHeld = slowControl.received.filter((m) => m.type === 'COMMITS')
    expect(commitMessagesWhileHeld).toHaveLength(2)
    expect(commitMessagesWhileHeld.some((m) => m.ackRequested === true)).toBe(true)
    expect(slowControl.received.filter((m) => m.type === 'SNAPSHOT')).toHaveLength(1)

    // Release the slow window; it applies the 2 in-flight batches, ACKs, and catches up via 1 squashed Range Commit.
    slowControl.release()
    await tick()
    await microtick()

    expect(slowClient.getStatus().phase).toBe('ready')
    expect(slowClient.getStatus().revision).toBe(8)
    expect(slowClient.getState()).toEqual({ count: 8, text: 'v8' })

    // Total COMMITS delivered to the slow window: 2 initial + 1 squashed catch-up Range Commit (3, not 8).
    const totalCommitMessages = slowControl.received.filter((m) => m.type === 'COMMITS')
    expect(totalCommitMessages).toHaveLength(3)
    expect(totalCommitMessages[2]!.commits).toHaveLength(1)
    expect(totalCommitMessages[2]!.commits[0]!.baseRevision).toBe(2)
    expect(totalCommitMessages[2]!.commits[0]!.revision).toBe(8)
    expect(slowControl.received.filter((m) => m.type === 'SNAPSHOT')).toHaveLength(1)
    expect(slowControl.requests.filter((r) => r.type === 'RESYNC')).toHaveLength(0)

    await tick()
    expect(mainEvents.filter((e) => e.type === 'subscriber:backpressure').map((e) => e.action)).toEqual([
      'pause',
      'resume',
    ])

    fastUnsub()
    slowUnsub()
    fastClient.dispose()
    slowClient.dispose()
    slowControl.dispose()
    env.dispose()
  })

  test('overflows into a single RESYNC_REQUIRED control message and self-heals on resume with lastRevision', async () => {
    const mainEvents: MainDiagnosticEvent[] = []
    const rendererEvents: RendererDiagnosticEvent[] = []
    configureRenderer({ diagnostics: (event) => rendererEvents.push(event) })

    const host = createStore('overflow-resync', {
      autoRegister: false,
      state: { count: 0 },
    })
    type OverflowStore = typeof host

    const env = createTestRuntime({
      stores: [host],
      backpressure: {
        maxInFlight: 2,
        maxPendingCommits: 3,
        onOverflow: 'resync',
      },
      diagnostics: (event) => mainEvents.push(event),
    })

    const slowControl = createControllableTransport(env.createTransport())
    const client = createRendererStore<OverflowStore>('overflow-resync', {
      transport: slowControl.transport,
    })
    const unsub = client.subscribe(() => {})
    await client.ready()

    slowControl.hold()

    // 2 in-flight + 4 paused (> maxPendingCommits=3) + 20 more after overflow.
    for (let i = 1; i <= 26; i++) {
      host.set({ count: i })
      await microtick()
    }

    // Main must have stopped pushing after 2 COMMITS + 1 RESYNC_REQUIRED.
    expect(slowControl.received.filter((m) => m.type === 'COMMITS')).toHaveLength(2)
    expect(slowControl.received.filter((m) => m.type === 'RESYNC_REQUIRED')).toHaveLength(1)

    // Once the slow window resumes, it processes RESYNC_REQUIRED, sends RESYNC with lastRevision, and converges.
    slowControl.release()
    await tick()
    await client.ready()

    expect(client.getStatus().phase).toBe('ready')
    expect(client.getStatus().revision).toBe(26)
    expect(client.getState()).toEqual({ count: 26 })

    const resyncRequests = slowControl.requests.filter((r) => r.type === 'RESYNC')
    expect(resyncRequests).toHaveLength(1)
    expect(resyncRequests[0]!.lastRevision).toBe(2)

    await tick()
    expect(mainEvents.filter((e) => e.type === 'subscriber:backpressure').map((e) => e.action)).toEqual([
      'pause',
      'resync',
    ])
    expect(rendererEvents.some((e) => e.type === 'sync:recovery' && e.reason === 'backpressure')).toBe(true)

    unsub()
    client.dispose()
    slowControl.dispose()
    env.dispose()
  })

  test('triggers overflow when squashed pending changes exceed maxPendingChanges', async () => {
    const host = createStore('overflow-changes', {
      autoRegister: false,
      state: { a: 0, b: 0, c: 0, d: 0 },
    })
    type Store = typeof host

    const env = createTestRuntime({
      stores: [host],
      backpressure: {
        maxInFlight: 1,
        maxPendingCommits: 100,
        maxPendingChanges: 2,
        onOverflow: 'resync',
      },
    })

    const slowControl = createControllableTransport(env.createTransport())
    const client = createRendererStore<Store>('overflow-changes', { transport: slowControl.transport })
    const unsub = client.subscribe(() => {})
    await client.ready()

    slowControl.hold()
    host.set({ a: 1 })
    await microtick() // fills maxInFlight = 1

    // One commit with 3 changes exceeds maxPendingChanges = 2 even though pendingLogicalCommits = 1.
    host.set({ b: 2, c: 3, d: 4 })
    await microtick()

    expect(slowControl.received.filter((m) => m.type === 'RESYNC_REQUIRED')).toHaveLength(1)

    slowControl.release()
    await tick()
    await client.ready()
    expect(client.getState()).toEqual({ a: 1, b: 2, c: 3, d: 4 })

    unsub()
    client.dispose()
    slowControl.dispose()
    env.dispose()
  })

  test('disconnects overflowing subscribers with SLOW_CONSUMER when onOverflow is "disconnect"', async () => {
    const mainEvents: MainDiagnosticEvent[] = []
    const host = createStore('overflow-disconnect', {
      autoRegister: false,
      state: { count: 0 },
    })
    type Store = typeof host

    const env = createTestRuntime({
      stores: [host],
      backpressure: {
        maxInFlight: 1,
        maxPendingCommits: 2,
        onOverflow: 'disconnect',
      },
      diagnostics: (event) => mainEvents.push(event),
    })

    const slowControl = createControllableTransport(env.createTransport())
    const client = createRendererStore<Store>('overflow-disconnect', {
      transport: slowControl.transport,
    })
    const unsub = client.subscribe(() => {})
    await client.ready()

    slowControl.hold()
    for (let i = 1; i <= 4; i++) {
      host.set({ count: i })
      await microtick()
    }

    slowControl.release()
    await tick()

    expect(client.getStatus().phase).toBe('stale')
    expect(client.getStatus().error?.code).toBe('SLOW_CONSUMER')
    expect(mainEvents.filter((e) => e.type === 'subscriber:backpressure').map((e) => e.action)).toEqual([
      'pause',
      'disconnect',
    ])

    unsub()
    client.dispose()
    slowControl.dispose()
    env.dispose()
  })

  test('falls back cleanly to request() for custom two-method Transports without send() and skips authorize()', async () => {
    const authorize = vi.fn(() => true)
    const onError = vi.fn()
    const host = createStore('fallback-ack', {
      autoRegister: false,
      state: { count: 0 },
    })
    type Store = typeof host

    const env = createTestRuntime({
      stores: [host],
      authorize,
      onError,
      backpressure: {
        maxInFlight: 2,
        maxPendingCommits: 10,
      },
    })

    const control = createControllableTransport(env.createTransport(), { omitSend: true })
    const client = createRendererStore<Store>('fallback-ack', { transport: control.transport })
    const unsub = client.subscribe(() => {})
    await client.ready()

    const authCallsBefore = authorize.mock.calls.length
    control.hold()
    for (let i = 1; i <= 5; i++) {
      host.set({ count: i })
      await microtick()
    }
    control.release()
    await tick()
    await microtick()

    expect(client.getStatus().revision).toBe(5)
    expect(client.getState()).toEqual({ count: 5 })
    expect(control.requests.some((r) => r.type === 'ACK')).toBe(true)
    // ACK must never invoke user authorize() or report spurious errors.
    expect(authorize.mock.calls.length).toBe(authCallsBefore)
    expect(onError).not.toHaveBeenCalled()

    unsub()
    client.dispose()
    control.dispose()
    env.dispose()
  })

  test('action barriers still converge when a subscriber is paused or overflowed by backpressure', async () => {
    const host = createStore('barrier-bp', {
      autoRegister: false,
      state: { count: 0 },
      actions: (set, get) => ({
        bump() {
          set({ count: get().count + 1 })
          return get().count
        },
      }),
    })
    type Store = typeof host

    const env = createTestRuntime({
      stores: [host],
      backpressure: {
        maxInFlight: 2,
        maxPendingCommits: 20,
      },
    })

    const control = createControllableTransport(env.createTransport())
    const client = createRendererStore<Store>('barrier-bp', { transport: control.transport })
    const unsub = client.subscribe(() => {})
    await client.ready()

    control.hold()
    for (let i = 1; i <= 4; i++) {
      host.set({ count: i })
      await microtick()
    }

    const actionPromise = client.actions.bump()
    await tick()
    control.release()

    await expect(actionPromise).resolves.toBe(5)
    expect(client.getStatus().revision).toBe(5)
    expect(client.getState()).toEqual({ count: 5 })

    unsub()
    client.dispose()
    control.dispose()
    env.dispose()
  })

  test('backpressure: false disables ackRequested and pausing entirely', async () => {
    const host = createStore('no-bp', {
      autoRegister: false,
      state: { count: 0 },
    })
    type Store = typeof host

    const env = createTestRuntime({
      stores: [host],
      backpressure: false,
    })

    const control = createControllableTransport(env.createTransport())
    const client = createRendererStore<Store>('no-bp', { transport: control.transport })
    const unsub = client.subscribe(() => {})
    await client.ready()

    control.hold()
    for (let i = 1; i <= 25; i++) {
      host.set({ count: i })
      await microtick()
    }

    const commitMessages = control.received.filter((m) => m.type === 'COMMITS')
    expect(commitMessages).toHaveLength(25)
    expect(commitMessages.every((m) => m.ackRequested === undefined)).toBe(true)

    control.release()
    await tick()
    expect(client.getState()).toEqual({ count: 25 })

    unsub()
    client.dispose()
    control.dispose()
    env.dispose()
  })

  test('validates backpressure options and ResyncRequest.lastRevision strictly', async () => {
    const noopIpc = { handle() {}, removeHandler() {} }
    expect(() => createRuntime({ ipcMain: noopIpc, backpressure: { maxInFlight: 0 } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONTRACT' }),
    )
    expect(() => createRuntime({ ipcMain: noopIpc, backpressure: { maxPendingCommits: -1 } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONTRACT' }),
    )
    expect(() => createRuntime({ ipcMain: noopIpc, backpressure: { maxPendingChanges: 1.5 } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONTRACT' }),
    )
    expect(() => createRuntime({ ipcMain: noopIpc, backpressure: { onOverflow: 'drop' as never } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONTRACT' }),
    )

    const host = createStore('resync-check', { autoRegister: false, state: { v: 0 } })
    const env = createTestRuntime({ stores: [host] })
    const transport = env.createTransport()
    const badResync = await transport.request({
      type: 'RESYNC',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'resync-check',
      subscriptionId: 'sub-1',
      requestId: 'req-1',
      lastRevision: -1,
    })
    expect(badResync).toMatchObject({ ok: false, error: { code: 'INVALID_MESSAGE' } })
    env.dispose()
  })
})

describe('Store-level batching overrides', () => {
  test('applies precedence register() > store/scopedStore > runtime > microtask', async () => {
    vi.useFakeTimers()

    const fastStore = createStore('fast', {
      autoRegister: false,
      batching: 'microtask',
      state: { v: 0 },
    })
    const inheritedStore = createStore('inherited', {
      autoRegister: false,
      state: { v: 0 },
    })
    const overriddenStore = createStore('overridden', {
      autoRegister: false,
      batching: { intervalMs: 200 },
      state: { v: 0 },
    })
    const scoped = createScopedStore('stream-doc', {
      autoRegister: false,
      batching: { intervalMs: 30, leading: true },
      state: () => ({ v: 0 }),
    })

    const env = createTestRuntime({
      stores: [fastStore, inheritedStore],
      batching: { intervalMs: 80 },
    })
    env.runtime.register(overriddenStore, { batching: { intervalMs: 20, maxBatchSize: 2 } })
    env.runtime.register(scoped)

    const fastControl = createControllableTransport(env.createTransport())
    const inheritedControl = createControllableTransport(env.createTransport())
    const overriddenControl = createControllableTransport(env.createTransport())
    const scopedControl = createControllableTransport(env.createTransport())

    const fastClient = createRendererStore<typeof fastStore>('fast', { transport: fastControl.transport })
    const inheritedClient = createRendererStore<typeof inheritedStore>('inherited', {
      transport: inheritedControl.transport,
    })
    const overriddenClient = createRendererStore<typeof overriddenStore>('overridden', {
      transport: overriddenControl.transport,
    })
    const scopedClient = createRendererScopedStore<typeof scoped>('stream-doc', {
      transport: scopedControl.transport,
    }).get('doc-1')

    const unsubs = [
      fastClient.subscribe(() => {}),
      inheritedClient.subscribe(() => {}),
      overriddenClient.subscribe(() => {}),
      scopedClient.subscribe(() => {}),
    ]
    await Promise.all([
      fastClient.ready(),
      inheritedClient.ready(),
      overriddenClient.ready(),
      scopedClient.ready(),
    ])

    // Snapshot batchIntervalMs reflects each store's resolved strategy.
    const snap = (msgs: MainMessage[]) => msgs.find((m) => m.type === 'SNAPSHOT')
    expect(snap(fastControl.received)?.batchIntervalMs).toBeUndefined()
    expect(snap(inheritedControl.received)?.batchIntervalMs).toBe(80)
    expect(snap(overriddenControl.received)?.batchIntervalMs).toBe(20)
    expect(snap(scopedControl.received)?.batchIntervalMs).toBe(30)

    // fastStore flushes immediately on microtask despite runtime's 80ms default.
    fastStore.set({ v: 1 })
    inheritedStore.set({ v: 1 })
    await microtick()
    expect(fastClient.getState()?.v).toBe(1)
    expect(inheritedClient.getState()?.v).toBe(0)

    // overriddenStore flushes early at maxBatchSize = 2 (register override wins over store's 200ms).
    overriddenStore.set({ v: 1 })
    await microtick()
    expect(overriddenClient.getState()?.v).toBe(0)
    overriddenStore.set({ v: 2 })
    expect(overriddenClient.getState()?.v).toBe(2)

    // scoped store uses leading: true with 30ms cooldown: first write is microtask, second waits 30ms.
    const doc = scoped.getOrCreate('doc-1')
    doc.set({ v: 1 })
    await microtick()
    expect(scopedClient.getState()?.v).toBe(1)
    doc.set({ v: 2 })
    await microtick()
    expect(scopedClient.getState()?.v).toBe(1)
    vi.advanceTimersByTime(30)
    expect(scopedClient.getState()?.v).toBe(2)

    // inheritedStore finally flushes at 80ms.
    vi.advanceTimersByTime(50)
    expect(inheritedClient.getState()?.v).toBe(1)

    for (const off of unsubs) off()
    fastClient.dispose()
    inheritedClient.dispose()
    overriddenClient.dispose()
    scopedClient.dispose()
    fastControl.dispose()
    inheritedControl.dispose()
    overriddenControl.dispose()
    scopedControl.dispose()
    env.dispose()
  })

  test('validates store and register batching options eagerly', () => {
    expect(() =>
      createStore('bad-store-batch', {
        autoRegister: false,
        state: { v: 0 },
        batching: { intervalMs: -5 },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONTRACT' }))

    expect(() =>
      createScopedStore('bad-scoped-batch', {
        autoRegister: false,
        state: { v: 0 },
        batching: { intervalMs: 10, maxBatchSize: 0 },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_CONTRACT' }))

    const okStore = createStore('ok-store', { autoRegister: false, state: { v: 0 } })
    const env = createTestRuntime()
    expect(() => env.runtime.register(okStore, { batching: { intervalMs: Number.NaN } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONTRACT' }),
    )
    env.dispose()
  })
})

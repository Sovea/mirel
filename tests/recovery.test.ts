import { expect, onTestFinished, test, vi } from 'vitest'
import type { RendererDiagnosticEvent } from '../src'
import type { MainMessage, RendererRequest } from '../src/internal/protocol'
import { createStore as createMainStore } from '../src/main'
import { type Transport, configureRenderer, createStore, resetRendererConfig } from '../src/renderer'
import { type CreateTestRuntimeOptions, createTestRuntime } from '../src/testing'

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

function observeRenderer() {
  const events: RendererDiagnosticEvent[] = []
  configureRenderer({ diagnostics: (event) => events.push(event) })
  onTestFinished(resetRendererConfig)
  return events
}

// Drop selected pushes after Main sends them. Requests, replies and authorization run normally.
function connect(options: CreateTestRuntimeOptions = {}) {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const host = createMainStore('counter', {
    autoRegister: false,
    state: { count: 0 },
    actions: (set, get) => ({
      increment() {
        set({ count: get().count + 1 })
        return get().count
      },
      fail() {
        set({ count: get().count + 1 })
        throw new Error('Failed after writing.')
      },
      async slow() {
        await new Promise((resolve) => setTimeout(resolve, 35_000))
        set({ count: get().count + 1 })
      },
    }),
  })
  const env = createTestRuntime({ ...options, stores: [host] })
  const wire = env.createTransport()
  const requests: RendererRequest['type'][] = []
  const drop = new Set<MainMessage['type']>()
  const transport: Transport = {
    request(request) {
      requests.push((request as RendererRequest).type)
      return wire.request(request)
    },
    listen(listener) {
      return wire.listen((message) => {
        if (!drop.has((message as MainMessage).type)) listener(message)
      })
    },
  }
  const a = createStore<typeof host>('counter', { transport })
  const b = createStore<typeof host>('counter', { transport })
  onTestFinished(() => {
    if (a.getStatus().phase !== 'disposed') a.dispose()
    b.dispose()
    env.dispose()
    host.dispose()
  })
  return { a, b, host, drop, requests }
}

test('recovers a missing final commit once across two handles and 64 commands', async () => {
  const { a, b, drop, requests, host } = connect()
  const statuses = vi.fn()
  a.subscribeStatus(statuses)
  b.subscribe(() => {})
  await Promise.all([a.ready(), b.ready()])
  drop.add('COMMITS')
  const results = Array.from({ length: 64 }, (_, index) => (index % 2 ? a : b).actions.increment())
  await advance(249)
  expect(vi.getTimerCount()).toBe(1)
  expect(requests).not.toContain('RESYNC')
  expect(a.getState()?.count).toBe(0)
  await advance(1)
  await Promise.all(results)
  expect(requests.filter((type) => type !== 'ACTION')).toEqual(['SUBSCRIBE', 'RESYNC'])
  expect(host.revision).toBe(64)
  expect(a.getState()?.count).toBe(64)
  expect(a.getState()).toBe(b.getState())
  expect(statuses).toHaveBeenCalledWith(
    expect.objectContaining({
      phase: 'resyncing',
      error: expect.objectContaining({ data: expect.objectContaining({ reason: 'revision-timeout' }) }),
    }),
    expect.anything(),
  )
  expect(vi.getTimerCount()).toBe(0)
})

test('later action results cannot postpone recovery of the first missing write', async () => {
  const { a, drop, requests } = connect()
  a.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  const first = a.actions.increment()
  await advance(200)
  const second = a.actions.increment()
  await advance(50)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'ACTION', 'RESYNC'])
  expect(await Promise.all([first, second])).toEqual([1, 2])
  expect(a.getState()?.count).toBe(2)
})

test('respects a denied recovery and never retries the action', async () => {
  const { a, drop, requests, host } = connect({ authorize: ({ type }) => type !== 'RESYNC' })
  a.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  const result = expect(a.actions.increment()).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await advance(250)
  await result
  expect(a.getStatus().phase).toBe('stale')
  expect(host.revision).toBe(1)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'RESYNC', 'UNSUBSCRIBE'])
  expect(vi.getTimerCount()).toBe(0)
})

test('delivers the handler error only after recovering its final write', async () => {
  const { a, drop, requests } = connect()
  a.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  const rejected = vi.fn()
  const pending = a.actions.fail().catch(rejected)
  await advance(249)
  expect(rejected).not.toHaveBeenCalled()
  await advance(1)
  await pending
  expect(rejected).toHaveBeenCalledWith(
    expect.objectContaining({ code: 'ACTION_FAILED', message: 'Failed after writing.' }),
  )
  expect(a.getState()?.count).toBe(1)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'RESYNC'])
})

test('allows a slow flush, then includes its interval when an update goes missing', async () => {
  const { a, drop, requests } = connect({ batching: { intervalMs: 400 } })
  a.subscribe(() => {})
  await a.ready()
  const first = a.actions.increment()
  await advance(400)
  expect(await first).toBe(1)
  expect(vi.getTimerCount()).toBe(0)

  drop.add('COMMITS')
  const second = a.actions.increment()
  await advance(649)
  expect(requests).not.toContain('RESYNC')
  await advance(1)
  expect(await second).toBe(2)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'ACTION', 'RESYNC'])
})

test('does not time out a running action while waiting for its result', async () => {
  const { a, requests } = connect()
  a.subscribe(() => {})
  await a.ready()
  const action = a.actions.slow()
  await advance(35_000)
  await action
  expect(a.getState()?.count).toBe(1)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION'])
})

test('a slow authorization gets its own budget before the acknowledged snapshot deadline', async () => {
  const { a, requests, drop } = connect({
    async authorize({ type }) {
      if (type === 'SUBSCRIBE') await new Promise((resolve) => setTimeout(resolve, 28_000))
      return true
    },
  })
  drop.add('SNAPSHOT')
  const ready = a.ready()
  const queued = a.actions.increment()
  await advance(32_999)
  expect(requests).toEqual(['SUBSCRIBE'])
  drop.clear()
  await advance(1)
  await ready
  expect(await queued).toBe(1)
  expect(requests).toEqual(['SUBSCRIBE', 'RESYNC', 'ACTION'])
})

test('expires an unanswered handshake and releases the pending authorization', async () => {
  const aborted = vi.fn()
  const { a, requests } = connect({
    authorize({ type, signal }) {
      if (type !== 'SUBSCRIBE') return true
      signal.addEventListener('abort', aborted)
      return new Promise<boolean>(() => {})
    },
  })
  const ready = expect(a.ready()).rejects.toMatchObject({
    code: 'SYNC_FAILED',
    data: { reason: 'request-timeout' },
  })
  await advance(30_000)
  await ready
  expect(a.getStatus().phase).toBe('stale')
  expect(requests).toEqual(['SUBSCRIBE', 'UNSUBSCRIBE'])
  expect(aborted).toHaveBeenCalledTimes(1)
})

test('losing both snapshots rejects queued work without dispatch and permits explicit recovery', async () => {
  const { a, requests, drop, host } = connect()
  drop.add('SNAPSHOT')
  a.subscribe(() => {})
  const ready = expect(a.ready()).rejects.toMatchObject({ code: 'SYNC_FAILED' })
  const action = expect(a.actions.increment()).rejects.toMatchObject({ data: { reason: 'snapshot-timeout' } })
  await advance(10_000)
  await Promise.all([ready, action])
  expect(a.getStatus().phase).toBe('stale')
  expect(requests).toEqual(['SUBSCRIBE', 'RESYNC', 'UNSUBSCRIBE'])
  expect(host.revision).toBe(0)
  drop.clear()
  a.resync()
  await a.ready()
  expect(a.getState()?.count).toBe(0)
})

test('losing the recovery snapshot after a write fails closed without replay', async () => {
  const { a, requests, drop, host } = connect()
  const events = observeRenderer()
  a.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  drop.add('SNAPSHOT')
  const action = expect(a.actions.increment()).rejects.toMatchObject({
    code: 'SYNC_FAILED',
    data: { reason: 'snapshot-timeout' },
  })
  await advance(5_250)
  await action
  expect(a.getStatus().phase).toBe('stale')
  expect(host.revision).toBe(1)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'RESYNC', 'UNSUBSCRIBE'])
  expect(vi.getTimerCount()).toBe(0)
  expect(events.slice(-3)).toEqual([
    { type: 'sync:recovery', revision: 0, reason: 'revision-timeout' },
    { type: 'sync:stale', revision: 0, reason: 'snapshot-timeout' },
    { type: 'action:barrier', outcome: 'interrupted', targetRevision: 1, durationMs: 5250 },
  ])
})

test('a detected gap supersedes the delayed recovery immediately', async () => {
  const { a, drop, requests, host } = connect()
  const events = observeRenderer()
  a.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  const first = a.actions.increment()
  await advance(10)
  drop.clear()
  await host.actions.increment()
  await advance(1)
  expect(await first).toBe(1)
  expect(a.getState()?.count).toBe(2)
  await advance(1000)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'RESYNC'])
  expect(events.slice(-4)).toEqual([
    { type: 'sync:gap', expectedRevision: 0, baseRevision: 1 },
    { type: 'sync:recovery', revision: 0, reason: 'invalid-stream' },
    { type: 'snapshot:applied', revision: 2, recovery: true, durationMs: 0 },
    { type: 'action:barrier', outcome: 'reached', targetRevision: 1, durationMs: 10 },
  ])
})

test('a caller timeout leaves a known missing revision recoverable by a sibling', async () => {
  const { a, b, drop, requests } = connect()
  const events = observeRenderer()
  const stop = a.subscribe(() => {})
  b.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  const result = expect(a.invoke('increment', [], { timeoutMs: 50 })).rejects.toMatchObject({
    code: 'TIMEOUT',
  })
  stop()
  await advance(50)
  await result
  await advance(200)
  expect(b.getState()?.count).toBe(1)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'RESYNC'])
  expect(events.filter((event) => event.type === 'action:barrier')).toEqual([
    { type: 'action:barrier', outcome: 'timeout', targetRevision: 1, durationMs: 50 },
  ])
})

test('a caller abort before the result ends only the result wait', async () => {
  const main = vi.fn()
  const { a } = connect({ diagnostics: main })
  const events = observeRenderer()
  const controller = new AbortController()
  a.subscribe(() => {})
  await a.ready()
  const result = expect(a.invoke('slow', [], { signal: controller.signal })).rejects.toMatchObject({
    code: 'ABORTED',
  })
  await advance(100)
  controller.abort()
  await result
  await advance(0)
  expect(events.slice(1)).toEqual([{ type: 'action:result', outcome: 'aborted', durationMs: 100 }])
  expect(main).toHaveBeenCalledWith({
    type: 'action:completed',
    outcome: 'aborted',
    revision: 0,
    durationMs: 100,
  })
})

test('disposing the last handle cancels recovery and its timer', async () => {
  const { a, drop, requests } = connect()
  a.subscribe(() => {})
  await a.ready()
  drop.add('COMMITS')
  const result = expect(a.actions.increment()).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })
  await advance(10)
  a.dispose()
  await result
  expect(vi.getTimerCount()).toBe(0)
  await advance(30_000)
  expect(requests).toEqual(['SUBSCRIBE', 'ACTION', 'UNSUBSCRIBE'])
})

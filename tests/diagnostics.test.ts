import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import type { MainDiagnosticEvent, RendererDiagnosticEvent } from '../src'
import { createScopedStore, createStore } from '../src/main'
import {
  type Transport,
  configureRenderer,
  createStore as createRendererStore,
  resetRendererConfig,
} from '../src/renderer'
import { type CreateTestRuntimeOptions, createTestRuntime } from '../src/testing'

afterEach(() => {
  resetRendererConfig()
  vi.useRealTimers()
})

function setup(options: CreateTestRuntimeOptions = {}) {
  const host = createStore('counter', {
    autoRegister: false,
    state: { count: 0 },
    actions: (set, get) => ({
      increment() {
        set({ count: get().count + 1 })
      },
    }),
  })
  const env = createTestRuntime({ ...options, stores: [host] })
  const win = env.createWindow()
  const client = win.createStore<typeof host>('counter')
  onTestFinished(() => {
    client.dispose()
    env.dispose()
    host.dispose()
  })
  return { host, client, win, env }
}

test('counts shared subscriptions, partial batches and applied revisions across two windows', async () => {
  vi.useFakeTimers()
  const main: MainDiagnosticEvent[] = []
  const renderer: RendererDiagnosticEvent[] = []
  configureRenderer({ diagnostics: (event) => renderer.push(event) })
  const { host, client, win, env } = setup({
    diagnostics: (event) => main.push(event),
    batching: { intervalMs: 30 },
  })
  const sibling = win.createStore<typeof host>('counter')
  client.subscribe(() => {})
  sibling.subscribe(() => {})
  await Promise.all([client.ready(), sibling.ready()])
  host.set({ count: 1 })
  const other = env.createStore<typeof host>('counter')
  other.subscribe(() => {})
  await other.ready()
  host.set({ count: 2 })
  host.set({ count: 3 })
  await vi.advanceTimersByTimeAsync(30)
  expect(main).toEqual([
    { type: 'subscription:open', subscribers: 1 },
    { type: 'snapshot:sent', revision: 0, durationMs: 0 },
    { type: 'subscription:open', subscribers: 2 },
    { type: 'snapshot:sent', revision: 1, durationMs: 0 },
    { type: 'commit:flush', commits: 3, revision: 3, messages: 2, changes: 2, durationMs: 0 },
  ])
  expect(renderer).toEqual([
    { type: 'snapshot:applied', revision: 0, recovery: false, durationMs: 0 },
    { type: 'snapshot:applied', revision: 1, recovery: false, durationMs: 0 },
    { type: 'commit:applied', revision: 3, commits: 3, durationMs: 0 },
    { type: 'commit:applied', revision: 3, commits: 2, durationMs: 0 },
  ])
  client.resync()
  await client.ready()
  sibling.dispose()
  other.dispose()
  await vi.advanceTimersByTimeAsync(0)
  win.destroy()
  await Promise.resolve()
  expect(main.slice(5)).toEqual([
    { type: 'snapshot:sent', revision: 3, durationMs: 0 },
    { type: 'subscription:close', subscribers: 1 },
    { type: 'subscription:close', subscribers: 0 },
  ])
  expect(renderer.slice(4)).toEqual([
    { type: 'sync:recovery', reason: 'manual', revision: 3 },
    { type: 'snapshot:applied', revision: 3, recovery: true, durationMs: 0 },
  ])
})

test('keeps scoped data, caller metadata and handler errors out of diagnostics', async () => {
  vi.useFakeTimers()
  const main: MainDiagnosticEvent[] = []
  const renderer: RendererDiagnosticEvent[] = []
  configureRenderer({ diagnostics: (event) => renderer.push(event) })
  const host = createScopedStore('private', {
    autoRegister: false,
    state: (id) => ({ id, content: 'secret' }),
    actions: (set) => ({
      async writeSecret(content: string) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        set({ content })
        throw new Error(content)
      },
    }),
  })
  const env = createTestRuntime({
    stores: [host],
    diagnostics: (event) => main.push(event),
    batching: { intervalMs: 25 },
  })
  const docs = env.createScopedStore<typeof host>('private', { url: 'app://private', webContentsId: 98765 })
  const client = docs.get('private-document')
  try {
    client.subscribe(() => {})
    await client.ready()
    const failure = expect(client.actions.writeSecret('confidential')).rejects.toThrow('confidential')
    await vi.advanceTimersByTimeAsync(10)
    expect(main.at(-1)).toEqual({ type: 'action:completed', outcome: 'error', durationMs: 10, revision: 1 })
    expect(renderer.at(-1)).toEqual({ type: 'action:result', outcome: 'error', durationMs: 10 })
    await vi.advanceTimersByTimeAsync(25)
    await failure
    expect(client.getState()?.content).toBe('confidential')
    expect(renderer.filter((event) => event.type === 'action:barrier')).toEqual([
      { type: 'action:barrier', outcome: 'reached', targetRevision: 1, durationMs: 25 },
    ])
    expect(JSON.stringify([main, renderer])).not.toMatch(/private|secret|confidential|98765/i)
  } finally {
    docs.dispose()
    env.dispose()
    host.dispose()
  }
})

test('one-shot actions skip barriers and reset stops reporting for explicit transports', async () => {
  const renderer: RendererDiagnosticEvent[] = []
  const { client } = setup()
  configureRenderer({ diagnostics: (event) => renderer.push(event) })
  await client.actions.increment()
  expect(renderer).toEqual([{ type: 'action:result', outcome: 'success', durationMs: expect.any(Number) }])
  resetRendererConfig()
  await client.ready()
  await client.actions.increment()
  expect(renderer).toHaveLength(1)
  expect(client.getState()?.count).toBe(2)
})

test('throwing and rejecting observers cannot interrupt synchronization or report nested events', async () => {
  const main = vi.fn(() => {
    throw new Error('observer')
  })
  const renderer = vi.fn(async () => {
    throw new Error('observer')
  })
  const onError = vi.fn()
  configureRenderer({ diagnostics: renderer, onListenerError: onError })
  const { client } = setup({ diagnostics: main, onError })
  client.subscribe(() => {})
  await client.ready()
  await client.actions.increment()
  expect(client.getState()?.count).toBe(1)
  expect(main).toHaveBeenCalledTimes(4)
  expect(renderer).toHaveBeenCalledTimes(4)
  expect(onError).not.toHaveBeenCalled()
})

test('disabled diagnostics do not read the performance clock', async () => {
  const { client } = setup()
  const clock = vi.spyOn(performance, 'now')
  try {
    client.subscribe(() => {})
    await client.ready()
    await client.actions.increment()
    client.resync()
    await client.ready()
    expect(clock).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

test('toggling diagnostics preserves active default-transport stores when transport is unchanged', async () => {
  const host = createStore('diag-preserve', {
    autoRegister: false,
    state: { count: 0 },
    actions: (set, get) => ({
      increment() {
        set({ count: get().count + 1 })
        return get().count
      },
    }),
  })
  const env = createTestRuntime({ stores: [host] })
  const baseTransport = env.createTransport()
  const requestTypes: string[] = []
  const transport: Transport = {
    request(request) {
      requestTypes.push((request as { type: string }).type)
      return baseTransport.request(request)
    },
    listen: (listener) => baseTransport.listen(listener),
  }
  const renderer: RendererDiagnosticEvent[] = []
  configureRenderer({ transport })
  const client = createRendererStore<typeof host>('diag-preserve')
  try {
    const phases: string[] = []
    client.subscribeStatus((status) => phases.push(status.phase))
    await client.ready()
    await client.actions.increment()
    expect(client.getState()?.count).toBe(1)

    // Keeping the same transport while enabling and disabling diagnostics must not tear down the mirror.
    configureRenderer({ transport, diagnostics: (event) => renderer.push(event) })
    await client.actions.increment()
    expect(client.getState()?.count).toBe(2)
    expect(phases).toEqual(['ready', 'ready', 'ready'])
    expect(requestTypes.filter((type) => type !== 'ACTION')).toEqual(['SUBSCRIBE'])
    expect(renderer.some((event) => event.type === 'commit:applied')).toBe(true)

    const countBeforeDisable = renderer.length
    configureRenderer({ transport })
    await client.actions.increment()
    expect(client.getState()?.count).toBe(3)
    expect(phases).toEqual(['ready', 'ready', 'ready', 'ready'])
    expect(requestTypes.filter((type) => type !== 'ACTION')).toEqual(['SUBSCRIBE'])
    expect(renderer).toHaveLength(countBeforeDisable)
  } finally {
    client.dispose()
    resetRendererConfig()
    env.dispose()
    host.dispose()
  }
})

test('reports disconnected and invalid-stream reasons when subscription handshakes fail', async () => {
  const events: RendererDiagnosticEvent[] = []
  configureRenderer({ diagnostics: (event) => events.push(event) })
  const disconnectedTransport: Transport = {
    request: () => Promise.reject(new Error('ipc down')),
    listen: () => () => {},
  }
  const invalidReplyTransport: Transport = {
    request: () => Promise.resolve('not-an-object'),
    listen: () => () => {},
  }
  const a = createRendererStore('fail-a', { transport: disconnectedTransport })
  const b = createRendererStore('fail-b', { transport: invalidReplyTransport })
  try {
    await expect(a.ready()).rejects.toMatchObject({ code: 'TRANSPORT_DISCONNECTED' })
    await expect(b.ready()).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await Promise.resolve()
    expect(events).toEqual([
      { type: 'sync:stale', revision: 0, reason: 'disconnected' },
      { type: 'sync:stale', revision: 0, reason: 'invalid-stream' },
    ])
  } finally {
    a.dispose()
    b.dispose()
    resetRendererConfig()
  }
})

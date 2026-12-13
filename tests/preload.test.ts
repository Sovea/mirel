import { expect, test, vi } from 'vitest'
import type { StoreLike } from '../src'
import type { BridgeApi } from '../src/internal/protocol'

const electronMock = vi.hoisted(() => {
  const bridges = new Map<string, unknown>()
  const ipcListeners = new Map<string, (event: unknown, message: unknown) => void>()
  let rejectInvoke = false
  return {
    bridges,
    ipcListeners,
    setRejectInvoke(value: boolean) {
      rejectInvoke = value
    },
    contextBridge: {
      exposeInMainWorld: vi.fn((key: string, api: unknown) => {
        bridges.set(key, api)
      }),
    },
    ipcRenderer: {
      on: vi.fn((channel: string, listener: (event: unknown, message: unknown) => void) => {
        ipcListeners.set(channel, listener)
      }),
      send: vi.fn(),
      invoke: vi.fn(async () => {
        if (rejectInvoke) throw new Error('ipc failed')
        return { ok: true }
      }),
    },
  }
})

vi.mock('electron', () => ({
  contextBridge: electronMock.contextBridge,
  ipcRenderer: electronMock.ipcRenderer,
}))

const { createBridge, exposeBridge } = await import('../src/preload')

test('exposeBridge and createBridge validate requests, handle transport errors, and support namespaces', async () => {
  exposeBridge()
  const bridge = electronMock.bridges.get('__mirel__') as BridgeApi
  expect(bridge).toBeDefined()
  expect(Object.keys(bridge).sort()).toEqual([
    'ack',
    'action',
    'cancelAction',
    'listen',
    'resync',
    'subscribe',
    'unlisten',
    'unsubscribe',
  ])

  // Embedded createBridge() produces a standalone frozen bridge without touching contextBridge.
  const exposeCountBefore = electronMock.contextBridge.exposeInMainWorld.mock.calls.length
  const embedded = createBridge({ namespace: 'embedded' }) as unknown as BridgeApi
  expect(electronMock.contextBridge.exposeInMainWorld.mock.calls.length).toBe(exposeCountBefore)
  const embeddedListener = vi.fn()
  const embeddedId = embedded.listen(embeddedListener)
  electronMock.ipcListeners.get('@sovea/mirel:embedded:message')?.({}, { type: 'SNAPSHOT' })
  expect(embeddedListener).toHaveBeenCalledWith({ type: 'SNAPSHOT' })
  embedded.unlisten(embeddedId)

  const listener = vi.fn()
  const id = bridge.listen(listener)
  electronMock.ipcListeners.get('@sovea/mirel:mirel:message')?.({}, { type: 'SNAPSHOT' })
  expect(listener).toHaveBeenCalledWith({ type: 'SNAPSHOT' })
  bridge.unlisten(id)
  electronMock.ipcListeners.get('@sovea/mirel:mirel:message')?.({}, { type: 'SNAPSHOT' })
  expect(listener).toHaveBeenCalledTimes(1)

  expect(() => bridge.listen('bad' as never)).toThrow(/callback/)
  expect(() => bridge.action(null as never)).toThrow(/must be an object/)
  expect(() =>
    bridge.action({
      type: 'ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      action: 'bad',
      args: undefined as never,
      commandId: 'command',
    }),
  ).toThrow(/args must be an array/)
  expect(() =>
    bridge.action({
      type: 'ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      action: 'bad',
      args: [() => undefined],
      commandId: 'command',
    }),
  ).toThrow(/unsupported function/)
  expect(() => bridge.cancelAction({} as never)).toThrow(/malformed/)

  await expect(
    bridge.subscribe({
      type: 'SUBSCRIBE',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      subscriptionId: 'sub-1',
      requestId: 'req-1',
    }),
  ).resolves.toEqual({ ok: true })
  expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
    '@sovea/mirel:mirel:request',
    expect.objectContaining({ subscriptionId: 'sub-1', requestId: 'req-1' }),
  )
  await expect(
    bridge.unsubscribe({
      type: 'UNSUBSCRIBE',
      subscriptionId: 'sub-1',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
    }),
  ).resolves.toEqual({ ok: true })
  await expect(
    bridge.resync({
      type: 'RESYNC',
      subscriptionId: 'sub-1',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      requestId: 'req-2',
    }),
  ).resolves.toEqual({ ok: true })
  bridge.ack({
    type: 'ACK',
    subscriptionId: 'sub-1',
    protocolVersion: 1,
    contractVersion: 1,
    store: 'store',
    streamId: 'stream-1',
    revision: 7,
  })
  expect(electronMock.ipcRenderer.send).toHaveBeenCalledWith(
    '@sovea/mirel:mirel:ack',
    expect.objectContaining({ type: 'ACK', subscriptionId: 'sub-1', streamId: 'stream-1', revision: 7 }),
  )
  await expect(
    bridge.action({
      type: 'ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      action: 'valid',
      args: [{ value: 1 }],
      commandId: 'command',
    }),
  ).resolves.toEqual({ ok: true })
  await expect(
    bridge.cancelAction({
      type: 'CANCEL_ACTION',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      commandId: 'command',
    }),
  ).resolves.toEqual({ ok: true })

  electronMock.setRejectInvoke(true)
  await expect(
    bridge.subscribe({
      type: 'SUBSCRIBE',
      protocolVersion: 1,
      contractVersion: 1,
      store: 'store',
      subscriptionId: 'sub-2',
      requestId: 'req-fail',
    }),
  ).resolves.toMatchObject({ ok: false, error: { code: 'TRANSPORT_DISCONNECTED' } })
  electronMock.setRejectInvoke(false)

  expect(() => exposeBridge()).toThrow(/already been called/)

  exposeBridge({ namespace: 'custom' })
  expect(electronMock.bridges.has('__mirel_custom__')).toBe(true)
  exposeBridge({ namespace: 'custom', key: '__custom_mirel__' })
  expect(electronMock.bridges.has('__custom_mirel__')).toBe(true)
})

test('BridgeHub multiplexes a single bridge.listen lazily across multiple RendererStores with O(1) store routing', async () => {
  const { createBridgeTransport, createStore } = await import('../src/renderer')

  const rawBridge = electronMock.bridges.get('__mirel__') as BridgeApi
  const listenSpy = vi.fn((cb: (message: unknown) => void) => rawBridge.listen(cb))
  const unlistenSpy = vi.fn((id: number) => rawBridge.unlisten(id))
  const wrappedBridge: BridgeApi = {
    subscribe: rawBridge.subscribe,
    unsubscribe: rawBridge.unsubscribe,
    resync: rawBridge.resync,
    ack: rawBridge.ack,
    action: rawBridge.action,
    cancelAction: rawBridge.cancelAction,
    listen: listenSpy,
    unlisten: unlistenSpy,
  }

  type HubStore<Name extends string> = StoreLike<Name, { v: number }>

  // Creating stores is lazy: zero bridge.listen() calls before subscribing!
  const storeA = createStore<HubStore<'hub-a'>>('hub-a', {
    initialState: { v: 0 },
    bridge: wrappedBridge as never,
  })
  const storeB = createStore<HubStore<'hub-b'>>('hub-b', {
    initialState: { v: 0 },
    bridge: wrappedBridge as never,
  })
  const storeC = createStore<HubStore<'hub-c'>>('hub-c', {
    initialState: { v: 0 },
    bridge: wrappedBridge as never,
  })
  expect(listenSpy).toHaveBeenCalledTimes(0)

  const broadcastTransport = createBridgeTransport({ bridge: wrappedBridge as never })
  const broadcastReceived: unknown[] = []
  const unlistenBroadcast = broadcastTransport.listen((msg) => broadcastReceived.push(msg))

  const unsubA = storeA.subscribe(() => {})
  const unsubB = storeB.subscribe(() => {})
  const unsubC = storeC.subscribe(() => {})

  // Four logical listeners share exactly ONE bridge.listen registration.
  expect(listenSpy).toHaveBeenCalledTimes(1)
  expect(unlistenSpy).toHaveBeenCalledTimes(0)

  const invokeCalls = electronMock.ipcRenderer.invoke.mock.calls as unknown as Array<
    [string, Record<string, unknown>]
  >
  const subBReq = [...invokeCalls]
    .reverse()
    .find(([, req]) => req?.type === 'SUBSCRIBE' && req?.store === 'hub-b')?.[1]
  expect(subBReq).toBeDefined()

  const snapshotForB = {
    type: 'SNAPSHOT',
    protocolVersion: 1,
    contractVersion: 1,
    store: 'hub-b',
    subscriptionId: subBReq!.subscriptionId,
    requestId: subBReq!.requestId,
    hostEpoch: 'epoch-1',
    streamId: 'stream-b',
    revision: 1,
    state: { v: 42 },
  }
  electronMock.ipcListeners.get('@sovea/mirel:mirel:message')?.({}, snapshotForB)

  expect(storeB.getState()).toEqual({ v: 42 })
  expect(storeB.getStatus().phase).toBe('ready')
  expect(storeA.getState()).toEqual({ v: 0 })
  expect(storeC.getState()).toEqual({ v: 0 })
  expect(broadcastReceived).toEqual([snapshotForB])

  unsubA()
  unsubB()
  unsubC()
  storeA.dispose()
  storeB.dispose()
  storeC.dispose()
  // Broadcast listener still active -> bridge listener remains attached.
  expect(unlistenSpy).toHaveBeenCalledTimes(0)

  // Removing the last listener detaches the shared bridge listener once.
  unlistenBroadcast()
  expect(unlistenSpy).toHaveBeenCalledTimes(1)

  // Subscribing a new store registers a fresh shared bridge listener.
  const storeD = createStore<HubStore<'hub-a'>>('hub-a', {
    initialState: { v: 0 },
    bridge: wrappedBridge as never,
  })
  const unsubD = storeD.subscribe(() => {})
  expect(listenSpy).toHaveBeenCalledTimes(2)
  unsubD()
  storeD.dispose()
  expect(unlistenSpy).toHaveBeenCalledTimes(2)
})

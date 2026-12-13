import { contextBridge, ipcRenderer } from 'electron'
import { MirelError, serializeError } from './internal/errors'
import {
  type AckRequest,
  type ActionRequest,
  type BridgeApi,
  type CancelActionRequest,
  DEFAULT_NAMESPACE,
  type RendererRequest,
  type RequestResult,
  type ResyncRequest,
  type SubscribeRequest,
  type UnsubscribeRequest,
  ackChannel,
  defaultBridgeKey,
  messageChannel,
  requestChannel,
} from './internal/protocol'
import { assertSyncValue } from './internal/sync-value'
import type { MirelBridge } from './internal/types'

export type { MirelBridge } from './internal/types'

/**
 * Optional configuration for {@link createBridge}.
 */
export interface CreateBridgeOptions {
  /** Namespace matching Main's `configureMain({ namespace })` or `createRuntime({ namespace })`. Defaults to `'mirel'`. */
  readonly namespace?: string
}

/**
 * Optional configuration for {@link exposeBridge}.
 */
export interface ExposeBridgeOptions extends CreateBridgeOptions {
  /** Global property name exposed via `contextBridge.exposeInMainWorld`. Defaults to `'__mirel__'`. */
  readonly key?: string
}

interface ChannelDispatcher {
  readonly listeners: Map<number, (message: unknown) => void>
  nextId: number
}

const dispatchersByChannel = new Map<string, ChannelDispatcher>()
const exposedKeys = new Set<string>()

function getChannelDispatcher(msgChannel: string): ChannelDispatcher {
  let dispatcher = dispatchersByChannel.get(msgChannel)
  if (dispatcher) return dispatcher

  dispatcher = { listeners: new Map(), nextId: 1 }
  dispatchersByChannel.set(msgChannel, dispatcher)
  const listeners = dispatcher.listeners

  ipcRenderer.on(msgChannel, (_event, message: unknown) => {
    for (const listener of listeners.values()) {
      try {
        listener(message)
      } catch {
        // A failing renderer listener must not block delivery to other store clients.
      }
    }
  })

  return dispatcher
}

/**
 * Creates Mirel's frozen, minimal preload bridge object without touching `window`.
 * Embed the returned bridge inside your own `contextBridge.exposeInMainWorld('api', { mirel: createBridge() })`
 * to avoid global namespace pollution, then pass `bridge: () => window.api.mirel` to `configureRenderer()`.
 *
 * Never exposes `ipcRenderer`, channel names, or Electron event objects.
 */
export function createBridge(options: CreateBridgeOptions = {}): MirelBridge {
  const namespace = options.namespace ?? DEFAULT_NAMESPACE
  const reqChannel = requestChannel(namespace)
  const msgChannel = messageChannel(namespace)
  const ackCh = ackChannel(namespace)
  const dispatcher = getChannelDispatcher(msgChannel)

  const api: BridgeApi = Object.freeze({
    subscribe: (request: SubscribeRequest) => invoke(reqChannel, request),
    unsubscribe: (request: UnsubscribeRequest) => invoke(reqChannel, request),
    resync: (request: ResyncRequest) => invoke(reqChannel, request),
    ack: (request: AckRequest) => {
      if (typeof request !== 'object' || request === null) return
      try {
        ipcRenderer.send(ackCh, request)
      } catch {
        // Acknowledgements are best-effort flow-control signals.
      }
    },
    action: (request: ActionRequest) => {
      if (typeof request !== 'object' || request === null) {
        throw new MirelError('INVALID_MESSAGE', 'Action request must be an object.')
      }
      if (!Array.isArray(request.args)) {
        throw new MirelError('INVALID_MESSAGE', 'Action request args must be an array.')
      }
      const storeLabel = typeof request.store === 'string' ? request.store : 'store'
      const actionLabel = typeof request.action === 'string' ? request.action : 'action'
      assertSyncValue(request.args, { label: `${storeLabel}.${actionLabel}.args` })
      return invoke(reqChannel, request)
    },
    cancelAction: (request: CancelActionRequest) => {
      if (typeof request !== 'object' || request === null || typeof request.commandId !== 'string') {
        throw new MirelError('INVALID_MESSAGE', 'Cancel request is malformed.')
      }
      return invoke(reqChannel, request)
    },
    listen: (listener: (message: unknown) => void) => {
      if (typeof listener !== 'function') {
        throw new MirelError('INVALID_MESSAGE', 'listen() requires a callback.')
      }
      const id = dispatcher.nextId
      dispatcher.nextId += 1
      dispatcher.listeners.set(id, listener)
      return id
    },
    unlisten: (listenerId: number) => {
      dispatcher.listeners.delete(listenerId)
    },
  })

  return api as unknown as MirelBridge
}

/**
 * Convenience helper that creates and exposes Mirel's preload bridge directly on `window`.
 * Prefer {@link createBridge} when embedding Mirel into an existing `window.api` object.
 */
export function exposeBridge(options: ExposeBridgeOptions = {}): void {
  const namespace = options.namespace ?? DEFAULT_NAMESPACE
  const key = options.key ?? defaultBridgeKey(namespace)

  if (exposedKeys.has(key)) {
    throw new MirelError('ALREADY_EXPOSED', `exposeBridge() has already been called for "${key}".`)
  }

  const bridge = createBridge({ namespace })
  contextBridge.exposeInMainWorld(key, bridge)
  exposedKeys.add(key)
}

async function invoke(channel: string, request: RendererRequest): Promise<RequestResult> {
  try {
    return (await ipcRenderer.invoke(channel, request)) as RequestResult
  } catch (error) {
    return {
      ok: false,
      error: serializeError(
        new MirelError('TRANSPORT_DISCONNECTED', 'The Electron IPC transport is unavailable.', undefined, {
          cause: error,
        }),
      ),
    }
  }
}

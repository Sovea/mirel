import { type RendererDiagnosticEvent, createDiagnostics } from '../internal/diagnostics'
import { MirelError } from '../internal/errors'
import {
  type AckRequest,
  type BridgeApi,
  DEFAULT_NAMESPACE,
  type RendererRequest,
  defaultBridgeKey,
} from '../internal/protocol'
import type { MirelBridge } from '../internal/types'

export type { MirelBridge } from '../internal/types'

/**
 * Abstract renderer-to-Main message transport used by {@link RendererStore}.
 * Wire payloads are intentionally opaque (`unknown`) so custom transports (such as
 * MessagePort or in-memory test harnesses) can plug in without coupling to private
 * protocol types.
 */
export interface Transport {
  request(request: unknown): Promise<unknown>
  listen(listener: (message: unknown) => void): () => void
  /** Optional fire-and-forget channel used for lightweight flow-control acknowledgements. */
  send?(message: unknown): void
}

/**
 * Bridge source accepted by {@link configureRenderer} and {@link createBridgeTransport}:
 * either a direct bridge object returned by `createBridge()` or a lazy getter such as `() => window.api.mirel`.
 */
export type BridgeSource = MirelBridge | (() => MirelBridge | undefined)

/**
 * Options for {@link createBridgeTransport}.
 */
export interface BridgeTransportOptions {
  /** Explicit bridge instance or lazy getter (for example, `() => window.api.mirel`). */
  readonly bridge?: BridgeSource
  /** Namespace matching `exposeBridge({ namespace })`. Defaults to `'mirel'`. */
  readonly namespace?: string
  /** Explicit global key matching `exposeBridge({ key })`. Overrides `namespace` default key lookup. */
  readonly key?: string
}

/**
 * Global renderer defaults configured via {@link configureRenderer}.
 */
export interface ConfigureRendererOptions {
  /** Custom bridge object or lazy getter (for example, `() => window.api.mirel`). */
  readonly bridge?: BridgeSource
  /** Custom Transport implementation (for example, `env.createTransport()` in tests or a MessagePort transport). */
  readonly transport?: Transport
  /** Default namespace used when looking up a bridge exposed by `exposeBridge()`. Defaults to `'mirel'`. */
  readonly namespace?: string
  /** Default diagnostic callback invoked if a local state/status subscriber throws. */
  readonly onListenerError?: (error: unknown) => void
  /** Observe local measurements for all Mirrors and actions, including explicit transports. */
  readonly diagnostics?: (event: RendererDiagnosticEvent) => void
}

type MessageListener = (message: unknown) => void

class BridgeHub {
  #detach?: () => void
  #byStore = new Map<string, Set<MessageListener>>()
  #broadcast = new Set<MessageListener>()
  #totalCount = 0

  constructor(private readonly attach: (listener: MessageListener) => () => void) {}

  addBroadcast(listener: MessageListener): () => void {
    this.#ensureAttached()
    const registered: MessageListener = (message) => listener(message)
    this.#broadcast.add(registered)
    this.#totalCount += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      if (!this.#broadcast.delete(registered)) return
      this.#totalCount -= 1
      this.#detachIfIdle()
    }
  }

  addForStore(store: string, listener: MessageListener): () => void {
    this.#ensureAttached()
    let listeners = this.#byStore.get(store)
    if (!listeners) {
      listeners = new Set()
      this.#byStore.set(store, listeners)
    }
    const registered: MessageListener = (message) => listener(message)
    listeners.add(registered)
    this.#totalCount += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.#byStore.get(store)
      if (!current || !current.delete(registered)) return
      if (current.size === 0) this.#byStore.delete(store)
      this.#totalCount -= 1
      this.#detachIfIdle()
    }
  }

  #ensureAttached(): void {
    this.#detach ??= this.attach(this.#dispatch)
  }

  #detachIfIdle(): void {
    if (this.#totalCount !== 0) return
    const detach = this.#detach
    this.#detach = undefined
    detach?.()
  }

  #dispatch = (message: unknown): void => {
    const broadcast = this.#broadcast.size ? [...this.#broadcast] : undefined
    if (typeof message === 'object' && message !== null) {
      const store = (message as { readonly store?: unknown }).store
      if (typeof store === 'string') {
        const listeners = this.#byStore.get(store)
        if (listeners && listeners.size > 0) invokeListeners(listeners, message)
      }
    }
    if (broadcast) invokeListeners(broadcast, message)
  }
}

const bridgeSources = new WeakMap<Transport, BridgeTransportOptions>()
const connections = new WeakMap<BridgeApi, Transport>()

/** Pin a lazy bridge to the same endpoint for listen, requests and teardown. */
export function resolveConnection(transport: Transport): Transport {
  const source = bridgeSources.get(transport)
  if (!source) return transport
  const bridge = resolveBridgeApi(source)
  let connection = connections.get(bridge)
  if (!connection) {
    connection = createBridgeTransport({ bridge: bridge as unknown as MirelBridge })
    connections.set(bridge, connection)
  }
  return connection
}

const bridgeHubs = new WeakMap<BridgeApi, BridgeHub>()
const storeListenAdapters = new WeakMap<Transport, (store: string, listener: MessageListener) => () => void>()

let defaultConfig: ConfigureRendererOptions = {}
let defaultConfigGeneration = 0
let cachedDefaultTransport: Transport | undefined
let cachedDefaultTransportGeneration = -1

function hasTransportChanged(prev: ConfigureRendererOptions, next: ConfigureRendererOptions): boolean {
  return prev.transport !== next.transport || prev.bridge !== next.bridge || prev.namespace !== next.namespace
}

/**
 * Configures global defaults for renderer stores created without explicit transport options.
 * Ideal for wiring an embedded preload bridge (`configureRenderer({ bridge: () => window.api.mirel })`)
 * or injecting an in-memory test transport (`configureRenderer({ transport: env.createTransport() })`).
 */
export function configureRenderer(options: ConfigureRendererOptions): void {
  const previous = defaultConfig
  defaultConfig = { ...options, diagnostics: createDiagnostics(options.diagnostics) }
  if (hasTransportChanged(previous, defaultConfig)) {
    defaultConfigGeneration += 1
    cachedDefaultTransport = undefined
    cachedDefaultTransportGeneration = -1
  }
}

/**
 * Resets global renderer configuration back to its default state.
 */
export function resetRendererConfig(): void {
  const previous = defaultConfig
  defaultConfig = {}
  if (hasTransportChanged(previous, defaultConfig)) {
    defaultConfigGeneration += 1
    cachedDefaultTransport = undefined
    cachedDefaultTransportGeneration = -1
  }
}

export function getDefaultConfigGeneration(): number {
  return defaultConfigGeneration
}

export function getDefaultOnListenerError(): ((error: unknown) => void) | undefined {
  return defaultConfig.onListenerError
}

export function getRendererDiagnostics() {
  return defaultConfig.diagnostics
}

export function resolveDefaultTransport(): Transport {
  if (cachedDefaultTransport && cachedDefaultTransportGeneration === defaultConfigGeneration) {
    return cachedDefaultTransport
  }
  const transport =
    defaultConfig.transport ??
    createBridgeTransport({
      ...(defaultConfig.bridge !== undefined ? { bridge: defaultConfig.bridge } : {}),
      ...(defaultConfig.namespace !== undefined ? { namespace: defaultConfig.namespace } : {}),
    })
  cachedDefaultTransport = transport
  cachedDefaultTransportGeneration = defaultConfigGeneration
  return transport
}

/** Use the same store routing for in-memory windows as for a preload bridge. */
export function withStoreRouting(transport: Transport): Transport {
  const hub = new BridgeHub((listener) => transport.listen(listener))
  const routed: Transport = {
    request: (request) => transport.request(request),
    listen: (listener) => hub.addBroadcast(listener),
    ...(transport.send ? { send: (message: unknown) => transport.send!(message) } : {}),
  }
  storeListenAdapters.set(routed, (store, listener) => hub.addForStore(store, listener))
  return routed
}

function getBridgeHub(bridge: BridgeApi): BridgeHub {
  let hub = bridgeHubs.get(bridge)
  if (!hub) {
    hub = new BridgeHub((listener) => {
      const id = bridge.listen(listener)
      return () => bridge.unlisten(id)
    })
    bridgeHubs.set(bridge, hub)
  }
  return hub
}

function invokeListeners(listeners: Set<MessageListener> | MessageListener[], message: unknown): void {
  const pending = Array.isArray(listeners) || listeners.size === 1 ? listeners : [...listeners]
  for (const listener of pending) {
    try {
      listener(message)
    } catch {
      // Isolate individual listener errors so sibling stores still receive updates.
    }
    if (pending instanceof Set) break
  }
}

function isBridgeApi(value: unknown): value is BridgeApi {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<BridgeApi>
  return (
    typeof candidate.subscribe === 'function' &&
    typeof candidate.unsubscribe === 'function' &&
    typeof candidate.resync === 'function' &&
    typeof candidate.ack === 'function' &&
    typeof candidate.action === 'function' &&
    typeof candidate.cancelAction === 'function' &&
    typeof candidate.listen === 'function' &&
    typeof candidate.unlisten === 'function'
  )
}

function resolveBridgeApi(options: BridgeTransportOptions): BridgeApi {
  let candidate: unknown
  if (options.bridge !== undefined) {
    candidate = typeof options.bridge === 'function' ? options.bridge() : options.bridge
  } else {
    const key = options.key ?? defaultBridgeKey(options.namespace ?? DEFAULT_NAMESPACE)
    candidate = (globalThis as Record<string, unknown>)[key]
  }
  if (!isBridgeApi(candidate)) {
    const hint =
      options.bridge !== undefined
        ? 'Ensure createBridge() is exposed from preload and returned by your configured bridge.'
        : 'Call exposeBridge() in preload or configureRenderer({ bridge: () => window.api.mirel }).'
    throw new MirelError('TRANSPORT_DISCONNECTED', `Mirel preload bridge is unavailable. ${hint}`)
  }
  return candidate
}

/**
 * Package-internal helper allowing RendererStore to subscribe directly to store-scoped routing
 * when backed by createBridgeTransport(), while remaining transparent for custom Transports.
 */
export function listenTransportForStore(
  transport: Transport,
  store: string,
  listener: MessageListener,
): () => void {
  const adapter = storeListenAdapters.get(transport)
  if (adapter) return adapter(store, listener)
  return transport.listen(listener)
}

/**
 * Creates a lazy {@link Transport} backed by a preload bridge from `createBridge()` or `exposeBridge()`.
 * Bridge resolution is deferred until the first `request()` or `listen()` call so importing
 * store modules outside Electron (for example, in tests or Storybook) never throws.
 */
export function createBridgeTransport(options: BridgeTransportOptions = {}): Transport {
  const transport: Transport = {
    request(request) {
      let bridge: BridgeApi
      try {
        bridge = resolveBridgeApi(options)
      } catch (error) {
        return Promise.reject(error)
      }
      if (typeof request !== 'object' || request === null || !('type' in request)) {
        return Promise.reject(new MirelError('INVALID_MESSAGE', 'Bridge transport request is invalid.'))
      }
      const typed = request as RendererRequest
      switch (typed.type) {
        case 'SUBSCRIBE':
          return bridge.subscribe(typed)
        case 'UNSUBSCRIBE':
          return bridge.unsubscribe(typed)
        case 'RESYNC':
          return bridge.resync(typed)
        case 'ACK':
          bridge.ack(typed)
          return Promise.resolve({ ok: true })
        case 'ACTION':
          return bridge.action(typed)
        case 'CANCEL_ACTION':
          return bridge.cancelAction(typed)
        default:
          return Promise.reject(
            new MirelError(
              'INVALID_MESSAGE',
              `Unknown bridge transport request type "${String((typed as { readonly type?: unknown }).type)}".`,
            ),
          )
      }
    },
    listen(listener) {
      const bridge = resolveBridgeApi(options)
      return getBridgeHub(bridge).addBroadcast(listener)
    },
    send(message) {
      if (typeof message !== 'object' || message === null || !('type' in message)) return
      if ((message as { readonly type?: unknown }).type !== 'ACK') return
      try {
        resolveBridgeApi(options).ack(message as AckRequest)
      } catch {
        // Acknowledgements are best-effort flow-control signals.
      }
    },
  }
  bridgeSources.set(transport, options)
  storeListenAdapters.set(transport, (store, listener) => {
    const bridge = resolveBridgeApi(options)
    return getBridgeHub(bridge).addForStore(store, listener)
  })
  return transport
}

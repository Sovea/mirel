import { createRequire } from 'node:module'
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import { squashCommitBatch } from '../internal/changes'
import { type MainDiagnosticEvent, createDiagnostics } from '../internal/diagnostics'
import { MirelError, type SerializedMirelError, serializeError } from '../internal/errors'
import {
  type AckRequest,
  type ActionRequest,
  type ActionResultMessage,
  type Commit,
  DEFAULT_NAMESPACE,
  type MainMessage,
  PROTOCOL_VERSION,
  type RendererRequest,
  type RequestResult,
  ackChannel,
  messageChannel,
  requestChannel,
} from '../internal/protocol'
import { type SyncRecord, assertSyncValue, cloneSyncTree } from '../internal/sync-value'
import { isValidScopeId } from '../internal/types'
import {
  type CommitBatchingStrategy,
  MICROTASK_BATCHING,
  type ResolvedBatchingPolicy,
  resolveBatchingPolicy,
} from './batching'
import { type DefaultStoreRegistrationTarget, bindDefaultRegistryHooks } from './default-registry'
import { Requests, guard, operationKey, throwIfAborted } from './requests'
import { type MainScopedStore, getScopedStoreInternal, isMainScopedStore } from './scoped'
import {
  type MainStore,
  getHostEpoch,
  getStoreBatching,
  invokeHostAction,
  isMainStore,
  subscribeHostCommits,
} from './store'

export type { CommitBatchingStrategy } from './batching'

/**
 * Union of Main-process store types accepted by {@link createRuntime} and {@link MirelRuntime.register}.
 */
export type AnyMainStore = MainStore | MainScopedStore

/**
 * Request types passed to {@link CreateRuntimeOptions.authorize}.
 */
export type AuthorizationRequestType = 'SUBSCRIBE' | 'UNSUBSCRIBE' | 'RESYNC' | 'ACTION' | 'CANCEL_ACTION'

/**
 * Authorization metadata evaluated for every main-frame IPC request.
 */
export interface AuthorizationContext {
  /** Aborted if the request is cancelled or loses its sender or registration. */
  readonly signal: AbortSignal
  readonly type: AuthorizationRequestType
  readonly store: string
  readonly action?: string
  readonly webContents: WebContents
  readonly frame: WebFrameMain | null
  readonly url: string
}

/**
 * Diagnostic error event forwarded to {@link CreateRuntimeOptions.onError}.
 */
export interface MirelRuntimeErrorEvent {
  readonly phase: 'request' | 'send' | 'action'
  readonly store?: string
  readonly action?: string
  readonly webContentsId?: number
  readonly error: unknown
}

/**
 * Minimal Electron `ipcMain` contract, injectable for custom transports and tests.
 */
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void
  removeHandler(channel: string): void
  on?(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void
  off?(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void
  removeListener?(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void): void
}

/**
 * Per-subscriber sliding-window backpressure settings protecting Main and slow/occluded Renderers.
 */
export interface BackpressureOptions {
  /** Maximum unacknowledged `COMMITS` batches in flight per subscriber before pausing sends. Defaults to `64`. */
  readonly maxInFlight?: number
  /** Maximum logical commits queued for a paused subscriber before triggering overflow handling. Defaults to `256`. */
  readonly maxPendingCommits?: number
  /** Maximum squashed changes retained for a paused subscriber before triggering overflow handling. Defaults to `4096`. */
  readonly maxPendingChanges?: number
  /** Strategy when a paused subscriber exceeds its pending budget. Defaults to `'resync'`. */
  readonly onOverflow?: 'resync' | 'disconnect'
}

/**
 * Per-registration options for {@link MirelRuntime.register}.
 */
export interface RegisterStoreOptions {
  /** Overrides both the store's own `batching` setting and the runtime's default `batching` strategy. */
  readonly batching?: CommitBatchingStrategy
}

/**
 * Options for {@link createRuntime} and {@link configureMain}.
 */
export interface CreateRuntimeOptions {
  /** Initial singleton or scoped stores to register immediately. */
  readonly stores?: readonly AnyMainStore[]
  /** Optional policy tightening access by WebContents, URL, store, and action. Never bypasses the main-frame check. */
  readonly authorize?: (context: AuthorizationContext) => boolean | Promise<boolean>
  /** Default commit batching policy for stores that do not specify their own. Defaults to `'microtask'`. */
  readonly batching?: CommitBatchingStrategy
  /**
   * Sliding-window backpressure policy preventing slow or occluded renderers from accumulating unbounded IPC queues.
   * Enabled by default (`maxInFlight: 64, maxPendingCommits: 256, maxPendingChanges: 4096, onOverflow: 'resync'`).
   * Set to `false` to disable flow control.
   */
  readonly backpressure?: BackpressureOptions | false
  /** Namespace isolating IPC channels when running multiple independent runtimes. Defaults to `'mirel'`. */
  readonly namespace?: string
  /** Optional `ipcMain` implementation (defaults to Electron's `ipcMain`). */
  readonly ipcMain?: IpcMainLike
  /** Opt in to local, metadata-only synchronization measurements. */
  readonly diagnostics?: (event: MainDiagnosticEvent) => void
  /** Optional diagnostic callback invoked on IPC send or boundary failures. */
  readonly onError?: (event: MirelRuntimeErrorEvent) => void
}

/**
 * Handle controlling a Main-process Mirel IPC runtime.
 */
export interface MirelRuntime {
  /** Dynamically registers a singleton or scoped store and returns a disposer that unregisters it. */
  register(store: AnyMainStore, options?: RegisterStoreOptions): () => void
  /** Unregisters a singleton or scoped store by name, notifying active subscribers with `STREAM_CLOSED`. */
  unregister(name: string): boolean
  /** Disconnects a WebContents from all stores and aborts its in-flight actions. */
  disconnect(webContentsId: number): void
  /** Disposes the runtime, detaches all IPC/WebContents listeners, and aborts in-flight actions. */
  dispose(): void
}

interface ResolvedBackpressurePolicy {
  readonly maxInFlight: number
  readonly ackInterval: number
  readonly maxPendingCommits: number
  readonly maxPendingChanges: number
  readonly onOverflow: 'resync' | 'disconnect'
}

interface ScopeBinding {
  readonly manager: MainScopedStore
  readonly scopeId: string
}

interface StoreEntry {
  readonly store: MainStore
  readonly batching: ResolvedBatchingPolicy
  readonly scope?: ScopeBinding
  disposeCommits: () => void
  readonly subscribers: Set<Subscriber>
  readonly queuedCommits: Commit[]
  activeActionCount: number
  flushScheduled: boolean
  flushGeneration: number
  cooldownUntil: number
  flushTimer?: ReturnType<typeof setTimeout>
}

interface Subscriber {
  readonly subscriptionId: string
  readonly attempt: AbortSignal
  readonly key: string
  readonly sender: WebContents
  readonly store: MainStore
  readonly entry: StoreEntry
  readonly streamId: string
  initializing: boolean
  snapshotRevision: number
  active: boolean
  readonly inFlightRevisions: number[]
  pendingCommits: Commit[]
  pendingLogicalCommits: number
  paused: boolean
  overflowed: boolean
}

const activeChannelsByIpc = new WeakMap<IpcMainLike, Set<string>>()

// Default auto-managed Main runtime state.
const defaultPendingStores = new Map<string, AnyMainStore>()
let defaultRuntime: MirelRuntime | undefined
let unregisterDefaultTarget: ((target: DefaultStoreRegistrationTarget) => void) | undefined
let defaultRuntimeExplicit = false
let defaultBootScheduled = false

bindDefaultRegistryHooks({
  onStoreCreated(target: DefaultStoreRegistrationTarget) {
    if (!isMainStore(target) && !isMainScopedStore(target)) return
    if (defaultRuntime) {
      defaultRuntime.register(target)
      defaultPendingStores.set(target.name, target)
      return
    }
    const existing = defaultPendingStores.get(target.name)
    if (existing && !existing.disposed && existing !== target) {
      throw new MirelError('DUPLICATE_STORE', `Store "${target.name}" is registered more than once.`)
    }
    defaultPendingStores.set(target.name, target)
    scheduleDefaultRuntimeBoot()
  },
  onStoreDisposed(target: DefaultStoreRegistrationTarget) {
    if (defaultPendingStores.get(target.name) === target) {
      defaultPendingStores.delete(target.name)
    }
    unregisterDefaultTarget?.(target)
  },
})

function isElectronMainProcess(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.versions?.electron === 'string' &&
    (process as NodeJS.Process & { readonly type?: string }).type === 'browser' &&
    !process.env?.ELECTRON_RUN_AS_NODE
  )
}

function scheduleDefaultRuntimeBoot(): void {
  if (defaultBootScheduled || defaultRuntime || !isElectronMainProcess()) return
  defaultBootScheduled = true
  queueMicrotask(() => {
    defaultBootScheduled = false
    if (defaultRuntime || defaultPendingStores.size === 0 || !isElectronMainProcess()) return
    const ipc = tryResolveDefaultIpcMain()
    if (!ipc) return
    const reqCh = requestChannel(DEFAULT_NAMESPACE)
    // Yield cleanly if user code explicitly called createRuntime() on the default channel.
    if (activeChannelsByIpc.get(ipc)?.has(reqCh)) return
    const liveStores = collectLivePendingStores()
    if (liveStores.length === 0) return
    defaultRuntime = createRuntimeInternal({ stores: liveStores, ipcMain: ipc }, () => {
      defaultRuntime = undefined
      defaultRuntimeExplicit = false
    })
  })
}

function collectLivePendingStores(): AnyMainStore[] {
  const result: AnyMainStore[] = []
  for (const [name, store] of defaultPendingStores) {
    if (store.disposed) {
      defaultPendingStores.delete(name)
      continue
    }
    result.push(store)
  }
  return result
}

/**
 * Configures and starts the default auto-managed Main runtime.
 * Automatically attaches any stores already created with `createStore()` / `createScopedStore()`
 * as well as stores created later.
 */
export function configureMain(options: CreateRuntimeOptions = {}): MirelRuntime {
  if (defaultRuntime && defaultRuntimeExplicit) {
    throw new MirelError('ALREADY_SETUP', 'configureMain() has already been called for the active runtime.')
  }
  if (defaultRuntime && !defaultRuntimeExplicit) {
    // Seamlessly upgrade an auto-booted default runtime (for example, when configureMain()
    // is called inside app.whenReady() after store modules were imported).
    defaultRuntime.dispose()
  }

  const initialStores: AnyMainStore[] = []
  const seen = new Set<string>()
  for (const store of options.stores ?? []) {
    initialStores.push(store)
    seen.add(store.name)
  }
  for (const store of collectLivePendingStores()) {
    if (!seen.has(store.name)) {
      initialStores.push(store)
      seen.add(store.name)
    }
  }

  const runtime = createRuntimeInternal({ ...options, stores: initialStores }, () => {
    defaultRuntime = undefined
    defaultRuntimeExplicit = false
  })
  defaultRuntime = runtime
  defaultRuntimeExplicit = true
  return runtime
}

/**
 * Creates an explicit, isolated Main-process IPC runtime.
 * Prefer default auto-registration + {@link configureMain} for standard Electron apps;
 * use `createRuntime()` when running multiple isolated runtimes or managing lifecycles manually.
 */
export function createRuntime(options: CreateRuntimeOptions = {}): MirelRuntime {
  return createRuntimeInternal(options)
}

function createRuntimeInternal(options: CreateRuntimeOptions, onDisposed?: () => void): MirelRuntime {
  const namespace = options.namespace ?? DEFAULT_NAMESPACE
  const reqChannel = requestChannel(namespace)
  const msgChannel = messageChannel(namespace)
  const ackCh = ackChannel(namespace)
  const ipc = options.ipcMain ?? resolveDefaultIpcMain()
  const diagnostics = createDiagnostics(options.diagnostics)

  let ipcChannels = activeChannelsByIpc.get(ipc)
  if (ipcChannels?.has(reqChannel)) {
    throw new MirelError('ALREADY_SETUP', `A Mirel runtime is already active on namespace "${namespace}".`)
  }
  if (options.stores !== undefined && !Array.isArray(options.stores)) {
    throw new MirelError(
      'INVALID_CONTRACT',
      'stores must be an array of MainStore or MainScopedStore instances.',
    )
  }
  const defaultBatching = resolveBatchingPolicy(options.batching, MICROTASK_BATCHING)
  const backpressure = resolveBackpressurePolicy(options.backpressure)

  const stores = new Map<string, StoreEntry>()
  const scopes = new Map<string, { manager: MainScopedStore }>()
  const subscribers = new Map<string, Subscriber>()
  const requests = new Requests()
  const bySender = new Map<number, Set<Subscriber>>()
  const trackedSenders = new Map<number, () => void>()
  let disposed = false
  let requestHandlerAttached = false
  let ackListenerAttached = false

  try {
    for (const item of options.stores ?? []) {
      register(item)
    }
    ipc.handle(reqChannel, handleRequest)
    requestHandlerAttached = true
    if (typeof ipc.on === 'function') {
      ipc.on(ackCh, handleAckEvent)
      ackListenerAttached = true
    }
  } catch (error) {
    if (ackListenerAttached) detachAckListener()
    if (requestHandlerAttached) ipc.removeHandler(reqChannel)
    for (const { manager: scope } of scopes.values()) getScopedStoreInternal(scope).detachRuntime()
    scopes.clear()
    for (const entry of stores.values()) {
      cancelStoreFlush(entry)
      entry.disposeCommits()
    }
    stores.clear()
    throw error
  }

  if (!ipcChannels) {
    ipcChannels = new Set()
    activeChannelsByIpc.set(ipc, ipcChannels)
  }
  ipcChannels.add(reqChannel)
  if (onDisposed) {
    unregisterDefaultTarget = (target) => {
      if (stores.get(target.name)?.store === target || scopes.get(target.name)?.manager === target) {
        unregister(target.name)
      }
    }
  }

  return {
    register,
    unregister,
    disconnect: disconnectSender,
    dispose,
  }

  function register(target: AnyMainStore, registerOptions?: RegisterStoreOptions): () => void {
    assertRuntimeActive()
    if (registerOptions !== undefined && (typeof registerOptions !== 'object' || registerOptions === null)) {
      throw new MirelError('INVALID_CONTRACT', 'register() options must be an object.')
    }
    const batchingOverride =
      registerOptions?.batching !== undefined ? resolveBatchingPolicy(registerOptions.batching) : undefined
    if (isMainStore(target)) {
      return registerSingletonInternal(target, undefined, batchingOverride)
    }
    if (isMainScopedStore(target)) {
      return registerScopeInternal(target, batchingOverride)
    }
    throw new MirelError('INVALID_CONTRACT', 'register() received an invalid store.')
  }

  function registerSingletonInternal(
    store: MainStore,
    scope?: ScopeBinding,
    batchingOverride?: ResolvedBatchingPolicy,
  ): () => void {
    if (store.disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Store "${store.name}" has been disposed.`)
    }
    if (stores.has(store.name) || scopes.has(store.name)) {
      throw new MirelError('DUPLICATE_STORE', `Store "${store.name}" is registered more than once.`)
    }
    const batching = batchingOverride ?? getStoreBatching(store) ?? defaultBatching
    const entry: StoreEntry = {
      store,
      batching,
      ...(scope ? { scope } : {}),
      disposeCommits: () => {},
      subscribers: new Set(),
      queuedCommits: [],
      activeActionCount: 0,
      flushScheduled: false,
      flushGeneration: 0,
      cooldownUntil: 0,
    }
    entry.disposeCommits = subscribeHostCommits(store, (commit) => enqueueCommit(entry, commit))
    stores.set(store.name, entry)
    return () => {
      if (!disposed && stores.get(store.name) === entry) unregisterStoreInternal(store.name)
    }
  }

  function registerScopeInternal(
    manager: MainScopedStore,
    batchingOverride?: ResolvedBatchingPolicy,
  ): () => void {
    if (manager.disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Scoped store "${manager.name}" has been disposed.`)
    }
    if (scopes.has(manager.name) || stores.has(manager.name)) {
      throw new MirelError('DUPLICATE_STORE', `Scoped store "${manager.name}" is registered more than once.`)
    }
    const internal = getScopedStoreInternal(manager)
    const effectiveOverride = batchingOverride ?? internal.batching
    internal.attachRuntime({
      registerInstance(scopeId, store) {
        if (!disposed) registerSingletonInternal(store, { manager, scopeId }, effectiveOverride)
      },
      unregisterInstance(storeName) {
        if (!disposed) unregisterStoreInternal(storeName)
      },
      isInstanceIdle(storeName) {
        const entry = stores.get(storeName)
        return !entry || (entry.subscribers.size === 0 && entry.activeActionCount === 0)
      },
    })
    const registration = { manager }
    scopes.set(manager.name, registration)
    return () => {
      if (!disposed && scopes.get(manager.name) === registration) unregisterScopeInternal(manager.name)
    }
  }

  function unregister(name: string): boolean {
    assertRuntimeActive()
    if (scopes.has(name)) {
      return unregisterScopeInternal(name)
    }
    return unregisterStoreInternal(name)
  }

  function unregisterStoreInternal(storeName: string): boolean {
    const entry = stores.get(storeName)
    if (!entry) return false
    cancelStoreFlush(entry)
    entry.disposeCommits()
    stores.delete(storeName)
    requests.abortAll(storeName)

    const closedError = boundaryError(
      new MirelError('STORE_NOT_FOUND', `Store "${storeName}" was unregistered.`),
    )
    for (const subscriber of [...entry.subscribers]) {
      sendStreamClosed(subscriber, closedError)
      removeSubscriber(subscriber)
    }
    return true
  }

  function unregisterScopeInternal(scopeName: string): boolean {
    const manager = scopes.get(scopeName)?.manager
    if (!manager) return false
    scopes.delete(scopeName)
    requests.abortAll(scopeName, true)
    getScopedStoreInternal(manager).detachRuntime()
    for (const [storeName, entry] of [...stores.entries()]) {
      if (entry.scope?.manager === manager) {
        unregisterStoreInternal(storeName)
      }
    }
    return true
  }

  function resolveScopedTarget(
    storeName: string,
  ): { readonly manager: MainScopedStore; readonly scopeId: string } | undefined {
    const sep = storeName.indexOf(':')
    if (sep <= 0) return undefined
    const scopeName = storeName.slice(0, sep)
    const scopeId = storeName.slice(sep + 1)
    const manager = scopes.get(scopeName)?.manager
    if (!manager || manager.disposed || !isValidScopeId(scopeId)) return undefined
    return { manager, scopeId }
  }

  function disconnectSender(webContentsId: number): void {
    assertRuntimeActive()
    const closedError = boundaryError(new MirelError('FORBIDDEN', 'Client connection was closed by Main.'))
    for (const subscriber of [...(bySender.get(webContentsId) ?? [])]) {
      sendStreamClosed(subscriber, closedError)
    }
    resetSender(webContentsId)
  }

  async function handleRequest(event: IpcMainInvokeEvent, input: unknown): Promise<RequestResult> {
    let requestStore: string | undefined
    let requestAction: string | undefined
    let attempt: ReturnType<Requests['begin']> | undefined
    try {
      if (disposed) throw new MirelError('TRANSPORT_DISCONNECTED', 'The Mirel runtime has been disposed.')
      if (isRecord(input) && input.type === 'ACK') {
        assertMainFrame(event)
        // Preserve asynchronous IPC ordering so an ACK never re-enters an in-flight delivery loop synchronously.
        await Promise.resolve()
        handleAckMessage(event.sender, input)
        return { ok: true }
      }
      const request = parseRequest(input)
      requestStore = request.store
      if (request.type === 'ACTION') requestAction = request.action

      let entry = stores.get(request.store)
      let scopedTarget: { readonly manager: MainScopedStore; readonly scopeId: string } | undefined
      let expectedVersion: number

      if (entry) {
        expectedVersion = entry.store.version
      } else {
        scopedTarget = resolveScopedTarget(request.store)
        if (!scopedTarget) {
          throw new MirelError('STORE_NOT_FOUND', `Store "${request.store}" is not registered.`)
        }
        expectedVersion = scopedTarget.manager.version
      }

      if (request.contractVersion !== expectedVersion) {
        throw new MirelError('CONTRACT_MISMATCH', `Store version mismatch for "${request.store}".`)
      }
      assertMainFrame(event)
      const { sender } = event
      if (sender.isDestroyed()) throw new MirelError('TRANSPORT_DISCONNECTED', 'The window was destroyed.')
      trackSender(sender)
      attempt = requests.begin(sender.id, request)
      const { signal, key } = attempt
      const previous = request.type === 'UNSUBSCRIBE' ? subscribers.get(key) : undefined
      const url = event.senderFrame?.url
      if (options.authorize) {
        const decision = options.authorize({
          type: request.type,
          signal,
          store: request.store,
          action: requestAction,
          webContents: sender,
          frame: event.senderFrame,
          url: url ?? '',
        })
        const allowed = typeof decision === 'boolean' ? await decision : await guard(decision, signal)
        if (!allowed) throw new MirelError('FORBIDDEN', `Access to store "${request.store}" was denied.`)
      } else {
        // Preserve asynchronous IPC ordering in the in-memory runtime.
        await Promise.resolve()
      }
      throwIfAborted(signal)
      if (disposed || sender.isDestroyed())
        throw new MirelError('TRANSPORT_DISCONNECTED', 'The request lost its connection.')
      assertMainFrame(event)
      if (event.senderFrame?.url !== url)
        throw new MirelError('FORBIDDEN', 'The requesting page changed during authorization.')

      if (request.type === 'CANCEL_ACTION') {
        attempt.cancelPrevious()
        return { ok: true }
      }
      if (request.type === 'UNSUBSCRIBE') {
        const current = subscribers.get(key)
        if (request.streamId === undefined) {
          attempt.cancelPrevious()
          if (current && (current === previous || current.attempt === attempt.pendingStream))
            removeSubscriber(current)
        } else if (current === previous && current?.streamId === request.streamId) {
          removeSubscriber(current)
        }
        return { ok: true }
      }

      if (scopedTarget) {
        // Other requests may have created this scope while authorization was pending.
        scopedTarget.manager.getOrCreate(scopedTarget.scopeId)
        throwIfAborted(signal)
        entry = stores.get(request.store)
      }
      if (!entry || stores.get(request.store) !== entry || entry.store.disposed) {
        throw new MirelError('STORE_NOT_FOUND', `Store "${request.store}" is no longer registered.`)
      }
      if (entry.scope) getScopedStoreInternal(entry.scope.manager).notifyActive(entry.scope.scopeId)
      if (request.type === 'ACTION') return await invokeAction(event, entry, request, signal)
      establishStream(sender, entry, request.requestId, request.subscriptionId, key, signal)
      return { ok: true }
    } catch (error) {
      reportError({
        phase: 'request',
        ...(requestStore !== undefined ? { store: requestStore } : {}),
        ...(requestAction !== undefined ? { action: requestAction } : {}),
        webContentsId: event.sender?.id,
        error,
      })
      return { ok: false, error: boundaryError(error) }
    } finally {
      if (attempt) {
        attempt.finish()
        detachIfIdle(event.sender.id)
      }
    }
  }

  async function invokeAction(
    event: IpcMainInvokeEvent,
    entry: StoreEntry,
    request: ActionRequest,
    signal: AbortSignal,
  ): Promise<ActionResultMessage | { readonly ok: false; readonly error: SerializedMirelError }> {
    const { store } = entry
    entry.activeActionCount += 1
    const started = diagnostics ? performance.now() : 0
    let succeeded = false
    try {
      // request.args was already validated by parseRequest() at the IPC boundary.
      const result = await guard(
        invokeHostAction(store, request.action, request.args, {
          signal,
          commandId: request.commandId,
          source: {
            kind: 'renderer',
            webContentsId: event.sender.id,
            frameRoutingId: event.frameId,
            url: event.senderFrame?.url ?? '',
          },
        }),
        signal,
      )
      throwIfAborted(signal)
      if (disposed) {
        return {
          ok: false,
          error: boundaryError(
            new MirelError('TRANSPORT_DISCONNECTED', 'The Mirel runtime was disposed during the action.'),
          ),
        }
      }
      succeeded = true
      return {
        type: 'ACTION_RESULT',
        protocolVersion: PROTOCOL_VERSION,
        contractVersion: store.version,
        store: store.name,
        hostEpoch: getHostEpoch(store),
        commandId: request.commandId,
        visibleThroughRevision: store.revision,
        ok: true,
        result,
      }
    } catch (error) {
      if (disposed) {
        return {
          ok: false,
          error: boundaryError(
            new MirelError('TRANSPORT_DISCONNECTED', 'The Mirel runtime was disposed during the action.'),
          ),
        }
      }
      reportError({
        phase: 'action',
        store: store.name,
        action: request.action,
        webContentsId: event.sender.id,
        error,
      })
      const normalized = signal.aborted
        ? new MirelError('ABORTED', `Action "${request.action}" was aborted.`)
        : error
      return {
        type: 'ACTION_RESULT',
        protocolVersion: PROTOCOL_VERSION,
        contractVersion: store.version,
        store: store.name,
        hostEpoch: getHostEpoch(store),
        commandId: request.commandId,
        visibleThroughRevision: store.revision,
        ok: false,
        error: boundaryError(normalized, 'ACTION_FAILED'),
      }
    } finally {
      diagnostics?.({
        type: 'action:completed',
        outcome: succeeded ? 'success' : signal.aborted ? 'aborted' : 'error',
        revision: store.revision,
        durationMs: performance.now() - started,
      })
      entry.activeActionCount = Math.max(0, entry.activeActionCount - 1)
      if (
        !disposed &&
        stores.get(store.name) === entry &&
        entry.scope &&
        entry.subscribers.size === 0 &&
        entry.activeActionCount === 0
      ) {
        getScopedStoreInternal(entry.scope.manager).notifyMaybeIdle(entry.scope.scopeId)
      }
    }
  }

  function establishStream(
    sender: WebContents,
    entry: StoreEntry,
    requestId: string,
    subscriptionId: string,
    key: string,
    attempt: AbortSignal,
  ): void {
    const { store } = entry
    const previous = subscribers.get(key)
    const streamId = createId()
    const subscriber: Subscriber = {
      key,
      subscriptionId,
      attempt,
      sender,
      store,
      entry,
      streamId,
      initializing: true,
      snapshotRevision: store.revision,
      active: true,
      inFlightRevisions: [],
      pendingCommits: [],
      pendingLogicalCommits: 0,
      paused: false,
      overflowed: false,
    }
    let group = bySender.get(sender.id)
    if (!group) {
      group = new Set()
      bySender.set(sender.id, group)
    }
    group.add(subscriber)
    entry.subscribers.add(subscriber)
    subscribers.set(key, subscriber)
    if (previous) removeSubscriber(previous)
    else diagnostics?.({ type: 'subscription:open', subscribers: subscribers.size })
    try {
      const started = diagnostics ? performance.now() : 0
      // MainStore state is already validated and immutable by contract; IPC serializes synchronously.
      const state = store.getState() as SyncRecord
      const sent = send(subscriber, {
        type: 'SNAPSHOT',
        ...(entry.batching.intervalMs !== undefined ? { batchIntervalMs: entry.batching.intervalMs } : {}),
        protocolVersion: PROTOCOL_VERSION,
        contractVersion: store.version,
        store: store.name,
        requestId,
        subscriptionId,
        hostEpoch: getHostEpoch(store),
        streamId,
        revision: subscriber.snapshotRevision,
        state,
      })
      if (!sent) throw new MirelError('TRANSPORT_DISCONNECTED', 'The subscribing WebContents is unavailable.')
      diagnostics?.({
        type: 'snapshot:sent',
        revision: subscriber.snapshotRevision,
        durationMs: performance.now() - started,
      })
    } catch (error) {
      removeSubscriber(subscriber)
      throw error
    }
    subscriber.initializing = false
    if (entry.queuedCommits.length > 0) scheduleStoreFlush(entry)
  }

  function enqueueCommit(entry: StoreEntry, commit: Commit): void {
    if (entry.subscribers.size === 0) return
    let hasActive = false
    let hasSteady = false
    let hasInitializing = false
    for (const subscriber of entry.subscribers) {
      if (!subscriber.active || subscriber.overflowed) continue
      hasActive = true
      if (subscriber.initializing) hasInitializing = true
      else hasSteady = true
      if (hasSteady && hasInitializing) break
    }
    if (!hasActive) return
    entry.queuedCommits.push(commit)
    if (!hasSteady) return
    if (
      entry.batching.maxBatchSize !== undefined &&
      !hasInitializing &&
      entry.queuedCommits.length >= entry.batching.maxBatchSize
    ) {
      flushStore(entry)
      return
    }
    scheduleStoreFlush(entry)
  }

  function flushStore(entry: StoreEntry): void {
    entry.flushGeneration += 1
    entry.flushScheduled = false
    if (entry.flushTimer !== undefined) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = undefined
    }
    if (disposed || entry.queuedCommits.length === 0 || entry.subscribers.size === 0) {
      entry.queuedCommits.length = 0
      return
    }
    if (entry.batching.leading && entry.batching.intervalMs !== undefined) {
      entry.cooldownUntil = Date.now() + entry.batching.intervalMs
    }
    const started = diagnostics ? performance.now() : 0
    let messages = 0
    let changes = 0
    const rawCommits = entry.queuedCommits.splice(0)
    const firstBaseRevision = rawCommits[0]!.baseRevision
    const lastRevision = rawCommits[rawCommits.length - 1]!.revision
    let squashedAll: readonly Commit[] | undefined

    for (const subscriber of [...entry.subscribers]) {
      if (!subscriber.active || subscriber.initializing || subscriber.overflowed) continue
      if (lastRevision <= subscriber.snapshotRevision) continue

      let payloadCommits: readonly Commit[]
      let logicalCount: number
      if (subscriber.snapshotRevision <= firstBaseRevision) {
        squashedAll ??= squashCommitBatch(rawCommits)
        payloadCommits = squashedAll
        logicalCount = rawCommits.length
      } else {
        const startIndex = rawCommits.findIndex((commit) => commit.revision > subscriber.snapshotRevision)
        if (startIndex === -1) continue
        payloadCommits = squashCommitBatch(rawCommits.slice(startIndex))
        logicalCount = rawCommits.length - startIndex
      }

      if (
        backpressure &&
        (subscriber.paused || subscriber.inFlightRevisions.length >= backpressure.maxInFlight)
      ) {
        queuePausedCommits(subscriber, payloadCommits, logicalCount)
        continue
      }

      const sent = deliverCommits(subscriber, payloadCommits)
      if (diagnostics && sent) {
        messages++
        changes += countCommitChanges(payloadCommits)
      }
    }
    diagnostics?.({
      type: 'commit:flush',
      revision: lastRevision,
      commits: rawCommits.length,
      messages,
      changes,
      durationMs: performance.now() - started,
    })
  }

  function deliverCommits(subscriber: Subscriber, payloadCommits: readonly Commit[]): boolean {
    if (!subscriber.active || payloadCommits.length === 0) return false
    const lastRevision = payloadCommits[payloadCommits.length - 1]!.revision
    let ackRequested = false
    if (backpressure) {
      const nextInFlight = subscriber.inFlightRevisions.length + 1
      ackRequested = nextInFlight % backpressure.ackInterval === 0 || nextInFlight >= backpressure.maxInFlight
      subscriber.inFlightRevisions.push(lastRevision)
    }
    const sent = send(subscriber, {
      type: 'COMMITS',
      protocolVersion: PROTOCOL_VERSION,
      contractVersion: subscriber.store.version,
      store: subscriber.store.name,
      hostEpoch: getHostEpoch(subscriber.store),
      streamId: subscriber.streamId,
      commits: payloadCommits,
      ...(ackRequested ? { ackRequested: true as const } : {}),
    })
    return sent
  }

  function queuePausedCommits(
    subscriber: Subscriber,
    payloadCommits: readonly Commit[],
    logicalCount: number,
  ): void {
    if (!backpressure || !subscriber.active || subscriber.overflowed) return
    if (!subscriber.paused) {
      subscriber.paused = true
      diagnostics?.({
        type: 'subscriber:backpressure',
        action: 'pause',
        pendingCommits: 0,
        inFlight: subscriber.inFlightRevisions.length,
      })
    }
    subscriber.pendingCommits.push(...payloadCommits)
    subscriber.pendingLogicalCommits += logicalCount
    if (subscriber.pendingCommits.length > 1) {
      subscriber.pendingCommits = [...squashCommitBatch(subscriber.pendingCommits)]
    }
    const pendingChanges = countCommitChanges(subscriber.pendingCommits)
    if (
      subscriber.pendingLogicalCommits > backpressure.maxPendingCommits ||
      pendingChanges > backpressure.maxPendingChanges
    ) {
      subscriber.pendingCommits.length = 0
      subscriber.pendingLogicalCommits = 0
      subscriber.overflowed = true
      if (backpressure.onOverflow === 'disconnect') {
        diagnostics?.({
          type: 'subscriber:backpressure',
          action: 'disconnect',
          pendingCommits: 0,
          inFlight: subscriber.inFlightRevisions.length,
        })
        sendStreamClosed(
          subscriber,
          boundaryError(
            new MirelError('SLOW_CONSUMER', 'Subscriber fell too far behind and was disconnected.'),
          ),
        )
        removeSubscriber(subscriber)
      } else {
        diagnostics?.({
          type: 'subscriber:backpressure',
          action: 'resync',
          pendingCommits: 0,
          inFlight: subscriber.inFlightRevisions.length,
        })
        sendResyncRequired(subscriber)
      }
    }
  }

  function handleAckEvent(event: IpcMainEvent, input: unknown): void {
    if (disposed || !event?.sender || event.sender.isDestroyed()) return
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return
    handleAckMessage(event.sender, input)
  }

  function handleAckMessage(sender: WebContents, input: unknown): void {
    if (disposed || !backpressure || sender.isDestroyed()) return
    const ack = tryParseAck(input)
    if (!ack) return
    const key = operationKey(sender.id, ack.store, ack.subscriptionId)
    const subscriber = subscribers.get(key)
    if (
      !subscriber ||
      !subscriber.active ||
      subscriber.initializing ||
      subscriber.overflowed ||
      subscriber.streamId !== ack.streamId ||
      subscriber.store.version !== ack.contractVersion
    ) {
      return
    }
    const inFlight = subscriber.inFlightRevisions
    let acknowledged = 0
    while (acknowledged < inFlight.length && inFlight[acknowledged]! <= ack.revision) {
      acknowledged += 1
    }
    if (acknowledged > 0) inFlight.splice(0, acknowledged)

    if (subscriber.paused && inFlight.length < backpressure.maxInFlight) {
      const pending = subscriber.pendingCommits
      const pendingLogical = subscriber.pendingLogicalCommits
      subscriber.pendingCommits = []
      subscriber.pendingLogicalCommits = 0
      subscriber.paused = false
      diagnostics?.({
        type: 'subscriber:backpressure',
        action: 'resume',
        pendingCommits: pendingLogical,
        inFlight: inFlight.length,
      })
      if (pending.length > 0) deliverCommits(subscriber, pending)
    }
  }

  function scheduleStoreFlush(entry: StoreEntry): void {
    if (entry.flushScheduled || entry.subscribers.size === 0 || disposed) return
    entry.flushScheduled = true
    const generation = entry.flushGeneration
    const run = () => {
      if (disposed || entry.flushGeneration !== generation) return
      flushStore(entry)
    }

    if (entry.batching.intervalMs !== undefined) {
      if (entry.batching.leading) {
        const remaining = entry.cooldownUntil - Date.now()
        if (remaining <= 0) {
          queueMicrotask(run)
          return
        }
        entry.flushTimer = setTimeout(run, remaining)
        return
      }
      entry.flushTimer = setTimeout(run, entry.batching.intervalMs)
    } else {
      queueMicrotask(run)
    }
  }

  function cancelStoreFlush(entry: StoreEntry): void {
    entry.flushGeneration += 1
    entry.flushScheduled = false
    entry.cooldownUntil = 0
    if (entry.flushTimer !== undefined) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = undefined
    }
    entry.queuedCommits.length = 0
  }

  function sendResyncRequired(subscriber: Subscriber): void {
    send(subscriber, {
      type: 'RESYNC_REQUIRED',
      protocolVersion: PROTOCOL_VERSION,
      contractVersion: subscriber.store.version,
      store: subscriber.store.name,
      subscriptionId: subscriber.subscriptionId,
      hostEpoch: getHostEpoch(subscriber.store),
      streamId: subscriber.streamId,
      reason: 'backpressure',
    })
  }

  function sendStreamClosed(subscriber: Subscriber, error: SerializedMirelError): void {
    send(subscriber, {
      type: 'STREAM_CLOSED',
      protocolVersion: PROTOCOL_VERSION,
      contractVersion: subscriber.store.version,
      store: subscriber.store.name,
      hostEpoch: getHostEpoch(subscriber.store),
      subscriptionId: subscriber.subscriptionId,
      streamId: subscriber.streamId,
      error,
    })
  }

  function send(subscriber: Subscriber, message: MainMessage): boolean {
    if (!subscriber.active || subscriber.sender.isDestroyed()) {
      removeSubscriber(subscriber)
      return false
    }
    try {
      subscriber.sender.send(msgChannel, message)
      return true
    } catch (error) {
      reportError({
        phase: 'send',
        store: subscriber.store.name,
        webContentsId: subscriber.sender.id,
        error,
      })
      removeSubscriber(subscriber)
      return false
    }
  }

  function reportError(event: MirelRuntimeErrorEvent): void {
    try {
      options.onError?.(event)
    } catch {
      /* A diagnostic callback must not break IPC error boundaries or sibling delivery. */
    }
  }

  function trackSender(sender: WebContents): void {
    if (trackedSenders.has(sender.id)) return
    const senderId = sender.id
    const onDestroyed = () => resetSender(senderId)
    const onRenderProcessGone = () => resetSender(senderId)
    const onDidStartNavigation = (
      detailsOrEvent: { readonly isMainFrame?: boolean; readonly isSameDocument?: boolean },
      _url?: string,
      isInPlace?: boolean,
      isMainFrameArg?: boolean,
    ) => {
      const isMainFrame =
        typeof detailsOrEvent?.isMainFrame === 'boolean'
          ? detailsOrEvent.isMainFrame
          : Boolean(isMainFrameArg)
      const isSameDocument =
        typeof detailsOrEvent?.isSameDocument === 'boolean'
          ? detailsOrEvent.isSameDocument
          : Boolean(isInPlace)
      if (isMainFrame && !isSameDocument) resetSender(senderId)
    }

    if (typeof sender.on === 'function') {
      sender.on('destroyed', onDestroyed)
      sender.on('render-process-gone', onRenderProcessGone)
      sender.on('did-start-navigation', onDidStartNavigation)
    } else {
      sender.once('destroyed', onDestroyed)
    }

    trackedSenders.set(senderId, () => {
      if (sender.isDestroyed()) return
      if (typeof sender.off === 'function') {
        sender.off('destroyed', onDestroyed)
        sender.off('render-process-gone', onRenderProcessGone)
        sender.off('did-start-navigation', onDidStartNavigation)
      } else if (typeof sender.removeListener === 'function') {
        sender.removeListener('destroyed', onDestroyed)
        sender.removeListener('render-process-gone', onRenderProcessGone)
        sender.removeListener('did-start-navigation', onDidStartNavigation)
      }
    })
  }

  function resetSender(senderId: number): void {
    requests.abortSender(senderId)
    for (const subscriber of [...(bySender.get(senderId) ?? [])]) removeSubscriber(subscriber)
  }

  function detachIfIdle(senderId: number): void {
    if (requests.hasSender(senderId) || bySender.has(senderId)) return
    const detach = trackedSenders.get(senderId)
    trackedSenders.delete(senderId)
    detach?.()
  }

  function removeSubscriber(subscriber: Subscriber): void {
    if (!subscriber.active) return
    subscriber.active = false
    subscriber.inFlightRevisions.length = 0
    subscriber.pendingCommits.length = 0
    subscriber.pendingLogicalCommits = 0
    subscriber.paused = false
    subscriber.overflowed = false
    if (subscribers.get(subscriber.key) === subscriber) {
      subscribers.delete(subscriber.key)
      diagnostics?.({ type: 'subscription:close', subscribers: subscribers.size })
    }
    const id = subscriber.sender.id
    const group = bySender.get(id)
    group?.delete(subscriber)
    if (!group?.size) bySender.delete(id)
    detachIfIdle(id)
    const { entry } = subscriber
    entry.subscribers.delete(subscriber)
    if (entry.subscribers.size === 0) {
      cancelStoreFlush(entry)
      if (!disposed && entry.scope && entry.activeActionCount === 0) {
        getScopedStoreInternal(entry.scope.manager).notifyMaybeIdle(entry.scope.scopeId)
      }
    }
  }

  function dispose(): void {
    if (disposed) throw new MirelError('ALREADY_DISPOSED', 'The Mirel runtime is already disposed.')
    disposed = true
    if (onDisposed) unregisterDefaultTarget = undefined
    const closedError = boundaryError(
      new MirelError('TRANSPORT_DISCONNECTED', 'The Mirel runtime was disposed.'),
    )
    for (const subscriber of [...subscribers.values()]) {
      sendStreamClosed(subscriber, closedError)
      removeSubscriber(subscriber)
    }

    activeChannelsByIpc.get(ipc)?.delete(reqChannel)
    if (ackListenerAttached) detachAckListener()
    ipc.removeHandler(reqChannel)
    for (const { manager: scope } of scopes.values()) {
      getScopedStoreInternal(scope).detachRuntime()
    }
    scopes.clear()
    for (const entry of stores.values()) {
      cancelStoreFlush(entry)
      entry.subscribers.clear()
      entry.disposeCommits()
    }
    stores.clear()
    requests.abortAll()
    for (const detach of trackedSenders.values()) detach()
    trackedSenders.clear()
    onDisposed?.()
  }

  function detachAckListener(): void {
    ackListenerAttached = false
    if (typeof ipc.off === 'function') ipc.off(ackCh, handleAckEvent)
    else if (typeof ipc.removeListener === 'function') ipc.removeListener(ackCh, handleAckEvent)
  }

  function assertRuntimeActive(): void {
    if (disposed) throw new MirelError('ALREADY_DISPOSED', 'The Mirel runtime has been disposed.')
  }
}

function tryResolveDefaultIpcMain(): IpcMainLike | undefined {
  if (
    typeof process !== 'undefined' &&
    typeof process.versions?.electron === 'string' &&
    !process.env?.ELECTRON_RUN_AS_NODE
  ) {
    try {
      const req = createRequire(import.meta.url)
      const specifier = 'electron'
      const api = req(specifier) as { readonly ipcMain?: IpcMainLike } | undefined
      return api?.ipcMain
    } catch {
      return undefined
    }
  }
  return undefined
}

function resolveDefaultIpcMain(): IpcMainLike {
  const ipc = tryResolveDefaultIpcMain()
  if (!ipc) {
    throw new MirelError(
      'TRANSPORT_DISCONNECTED',
      'Electron ipcMain is unavailable. Call configureMain() / createRuntime() inside Electron Main or provide options.ipcMain.',
    )
  }
  return ipc
}

function parseSubscriptionId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new MirelError('INVALID_MESSAGE', 'subscriptionId must be a string of 1 to 128 characters.')
  }
  return value
}

function parseRequest(input: unknown): Exclude<RendererRequest, AckRequest> {
  if (!isRecord(input)) throw new MirelError('INVALID_MESSAGE', 'IPC request must be an object.')
  if (input.protocolVersion !== PROTOCOL_VERSION) {
    throw new MirelError('PROTOCOL_MISMATCH', 'Unsupported protocol version.')
  }
  if (typeof input.store !== 'string' || input.store.length === 0) {
    throw new MirelError('INVALID_MESSAGE', 'Request store is invalid.')
  }
  if (!Number.isSafeInteger(input.contractVersion)) {
    throw new MirelError('INVALID_MESSAGE', 'Request version is invalid.')
  }

  const base = {
    protocolVersion: PROTOCOL_VERSION,
    contractVersion: input.contractVersion as number,
    store: input.store,
  }

  switch (input.type) {
    case 'SUBSCRIBE':
      if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
        throw new MirelError('INVALID_MESSAGE', 'SUBSCRIBE requestId must be a non-empty string.')
      }
      return {
        ...base,
        type: 'SUBSCRIBE',
        subscriptionId: parseSubscriptionId(input.subscriptionId),
        requestId: input.requestId,
      }
    case 'UNSUBSCRIBE':
      if (input.streamId !== undefined && typeof input.streamId !== 'string') {
        throw new MirelError('INVALID_MESSAGE', 'streamId must be a string.')
      }
      return {
        ...base,
        type: 'UNSUBSCRIBE',
        subscriptionId: parseSubscriptionId(input.subscriptionId),
        ...(input.streamId !== undefined ? { streamId: input.streamId } : {}),
      }
    case 'RESYNC':
      if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
        throw new MirelError('INVALID_MESSAGE', 'RESYNC requestId must be a non-empty string.')
      }
      if (input.streamId !== undefined && typeof input.streamId !== 'string') {
        throw new MirelError('INVALID_MESSAGE', 'streamId must be a string.')
      }
      if (input.hostEpoch !== undefined && typeof input.hostEpoch !== 'string') {
        throw new MirelError('INVALID_MESSAGE', 'hostEpoch must be a string.')
      }
      if (
        input.lastRevision !== undefined &&
        (!Number.isSafeInteger(input.lastRevision) || (input.lastRevision as number) < 0)
      ) {
        throw new MirelError('INVALID_MESSAGE', 'lastRevision must be a non-negative safe integer.')
      }
      return {
        ...base,
        type: 'RESYNC',
        subscriptionId: parseSubscriptionId(input.subscriptionId),
        requestId: input.requestId,
        ...(input.hostEpoch !== undefined ? { hostEpoch: input.hostEpoch } : {}),
        ...(input.streamId !== undefined ? { streamId: input.streamId } : {}),
        ...(input.lastRevision !== undefined ? { lastRevision: input.lastRevision as number } : {}),
      }
    case 'ACTION':
      if (
        typeof input.action !== 'string' ||
        input.action.length === 0 ||
        typeof input.commandId !== 'string' ||
        input.commandId.length === 0 ||
        !Array.isArray(input.args)
      ) {
        throw new MirelError('INVALID_MESSAGE', 'Action request is malformed.')
      }
      assertSyncValue(input.args, { label: 'action.args' })
      return {
        ...base,
        type: 'ACTION',
        action: input.action,
        args: input.args,
        commandId: input.commandId,
      }
    case 'CANCEL_ACTION':
      if (typeof input.commandId !== 'string' || input.commandId.length === 0) {
        throw new MirelError('INVALID_MESSAGE', 'CANCEL_ACTION commandId must be a non-empty string.')
      }
      return { ...base, type: 'CANCEL_ACTION', commandId: input.commandId }
    default:
      throw new MirelError('INVALID_MESSAGE', `Unknown request type "${String(input.type)}".`)
  }
}

function assertMainFrame(event: IpcMainInvokeEvent): void {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new MirelError('FORBIDDEN', 'Mirel requests are only accepted from the main frame.')
  }
}

function boundaryError(
  error: unknown,
  fallback: 'ACTION_FAILED' | 'UNEXPECTED' = 'UNEXPECTED',
): SerializedMirelError {
  const serialized = serializeError(error, fallback)
  if (serialized.data === undefined) return serialized
  try {
    return { ...serialized, data: cloneSyncTree(serialized.data, 'error.data') }
  } catch {
    return { code: serialized.code, message: serialized.message }
  }
}

function createId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  )
}

function resolveBackpressurePolicy(
  input: BackpressureOptions | false | undefined,
): ResolvedBackpressurePolicy | undefined {
  if (input === false) return undefined
  if (input !== undefined && (typeof input !== 'object' || input === null)) {
    throw new MirelError('INVALID_CONTRACT', 'backpressure must be false or an options object.')
  }
  const maxInFlight = input?.maxInFlight ?? 64
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new MirelError('INVALID_CONTRACT', 'backpressure.maxInFlight must be a positive safe integer.')
  }
  const maxPendingCommits = input?.maxPendingCommits ?? 256
  if (!Number.isSafeInteger(maxPendingCommits) || maxPendingCommits < 1) {
    throw new MirelError(
      'INVALID_CONTRACT',
      'backpressure.maxPendingCommits must be a positive safe integer.',
    )
  }
  const maxPendingChanges = input?.maxPendingChanges ?? 4_096
  if (!Number.isSafeInteger(maxPendingChanges) || maxPendingChanges < 1) {
    throw new MirelError(
      'INVALID_CONTRACT',
      'backpressure.maxPendingChanges must be a positive safe integer.',
    )
  }
  const onOverflow = input?.onOverflow ?? 'resync'
  if (onOverflow !== 'resync' && onOverflow !== 'disconnect') {
    throw new MirelError('INVALID_CONTRACT', 'backpressure.onOverflow must be "resync" or "disconnect".')
  }
  return {
    maxInFlight,
    ackInterval: Math.max(1, Math.min(16, Math.ceil(maxInFlight / 2))),
    maxPendingCommits,
    maxPendingChanges,
    onOverflow,
  }
}

function tryParseAck(input: unknown): AckRequest | undefined {
  if (!isRecord(input) || input.type !== 'ACK' || input.protocolVersion !== PROTOCOL_VERSION) return undefined
  if (
    typeof input.store !== 'string' ||
    input.store.length === 0 ||
    !Number.isSafeInteger(input.contractVersion) ||
    typeof input.subscriptionId !== 'string' ||
    input.subscriptionId.length === 0 ||
    input.subscriptionId.length > 128 ||
    typeof input.streamId !== 'string' ||
    input.streamId.length === 0 ||
    !Number.isSafeInteger(input.revision) ||
    (input.revision as number) < 0
  ) {
    return undefined
  }
  return {
    type: 'ACK',
    protocolVersion: PROTOCOL_VERSION,
    contractVersion: input.contractVersion as number,
    store: input.store,
    subscriptionId: input.subscriptionId,
    streamId: input.streamId,
    revision: input.revision as number,
  }
}

function countCommitChanges(commits: readonly Commit[]): number {
  let total = 0
  for (const commit of commits) total += commit.changes.length
  return total
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

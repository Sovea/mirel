import type { RendererDiagnosticEvent } from '../internal/diagnostics'
import {
  MirelError,
  type SerializedMirelError,
  deserializeError,
  isSerializedMirelError,
} from '../internal/errors'
import {
  type ActionResultMessage,
  MAX_TIMER_MS,
  PROTOCOL_VERSION,
  type RendererRequest,
  envelope,
  isValidTimerDelay,
} from '../internal/protocol'
import { cloneSyncTree, isPlainObject } from '../internal/sync-value'
import {
  type ActionArgs,
  type ActionMap,
  type ActionResult,
  type BoundActions,
  type StoreActions,
  type StoreLike,
  type StoreName,
  type StoreState,
  assertStoreName,
  normalizeVersion,
} from '../internal/types'
import { Listeners } from './listeners'
import { type Mirror, createId, isRecord, isRevision, sharedMirror, toMirelError } from './mirror'
import {
  type BridgeSource,
  type Transport,
  createBridgeTransport,
  getDefaultConfigGeneration,
  getDefaultOnListenerError,
  getRendererDiagnostics,
  resolveConnection,
  resolveDefaultTransport,
} from './transport'

/**
 * Lifecycle phase of a renderer {@link RendererStore}.
 */
export type MirrorPhase = 'idle' | 'subscribing' | 'syncing' | 'ready' | 'stale' | 'resyncing' | 'disposed'

/**
 * Observable synchronization status for a {@link RendererStore}.
 */
export interface MirelStatus {
  readonly phase: MirrorPhase
  readonly revision: number
  readonly error?: MirelError
}

/**
 * Options for renderer-side `invoke()` calls.
 */
export interface ClientInvokeOptions {
  /** Aborts waiting and sends `CANCEL_ACTION` to Main to abort `getActionContext()?.signal`. */
  readonly signal?: AbortSignal
  /** Rejects with `TIMEOUT` and cancels the remote action if it does not settle within this duration. */
  readonly timeoutMs?: number
}

/**
 * Shared transport and diagnostic options for renderer stores.
 */
export interface RendererStoreBaseOptions {
  /** Schema version matching Main's `createStore(..., { version })`. Defaults to `1`. */
  readonly version?: number
  /** Custom bridge instance or lazy getter (overrides `configureRenderer`). */
  readonly bridge?: BridgeSource
  /** Custom Transport implementation (overrides `configureRenderer`). */
  readonly transport?: Transport
  /** Namespace matching `exposeBridge({ namespace })`. Defaults to `'mirel'`. */
  readonly namespace?: string
  /** Explicit global key matching `exposeBridge({ key })`. Overrides `namespace` default key lookup. */
  readonly key?: string
  /** Optional diagnostic callback invoked if a local subscriber throws. */
  readonly onListenerError?: (error: unknown) => void
}

/**
 * Options for renderer {@link createStore} when an `initialState` fallback is provided.
 */
export interface CreateRendererStoreOptionsWithInitial<State extends object>
  extends RendererStoreBaseOptions {
  /** Fallback state returned before the first authoritative Snapshot arrives from Main. */
  readonly initialState: State
}

/**
 * Options for renderer {@link createStore} without an `initialState` fallback (`state` is `State | undefined`).
 */
export interface CreateRendererStoreOptionsWithoutInitial extends RendererStoreBaseOptions {
  readonly initialState?: undefined
}

/**
 * Options accepted by renderer {@link createStore}.
 */
export type CreateRendererStoreOptions<State extends object = object> =
  | CreateRendererStoreOptionsWithInitial<State>
  | CreateRendererStoreOptionsWithoutInitial

/**
 * Read-only external store facade compatible with React's `useSyncExternalStore`.
 */
export interface ReadonlyStoreFacade<State> {
  getState(): State
  getInitialState(): State
  subscribe(listener: (state: State, previousState: State) => void): () => void
}

/**
 * Package-internal hooks used by {@link RendererScopedStore} to track idle eviction.
 */
export interface RendererStoreLifecycleHooks {
  readonly onActive?: () => void
  readonly onIdle?: () => void
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
  readonly settled: boolean
}

interface PendingAction {
  readonly action: string
  readonly args: readonly unknown[]
  readonly commandId: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  readonly cleanup: () => void
  readonly release?: () => void
  settled: boolean
  transport?: Transport
  response?: ActionResultMessage
  timing?: {
    readonly report: (event: RendererDiagnosticEvent) => void
    started: number
  }
}

// The first wait ends with a result. Only subscribed calls enter a second wait for visibility.
function finishWait(action: PendingAction, outcome: 'reached' | 'aborted' | 'timeout' | 'interrupted') {
  const timing = action.timing
  if (!timing || timing.report !== getRendererDiagnostics()) return
  // A failed handler can reach its barrier before the action Promise rejects.
  action.timing = undefined
  const durationMs = performance.now() - timing.started
  if (action.response) {
    timing.report({
      type: 'action:barrier',
      outcome,
      targetRevision: action.response.visibleThroughRevision,
      durationMs,
    })
  } else if (outcome !== 'reached') {
    timing.report({ type: 'action:result', outcome, durationMs })
  }
}

type StateListener<State> = (state: State, previousState: State) => void

/**
 * Framework-agnostic renderer store maintaining a versioned read-only Mirror of a Main store.
 * Bridge/transport resolution is deferred until the first subscription, `resync()`, or `invoke()`,
 * so module-level `createStore()` calls never throw outside Electron.
 */
export class RendererStore<
  State = unknown,
  Actions extends ActionMap = Record<never, never>,
  Name extends string = string,
> {
  readonly name: Name
  readonly version: number
  readonly actions: BoundActions<Actions>
  readonly store: ReadonlyStoreFacade<State>
  readonly statusStore: ReadonlyStoreFacade<MirelStatus>

  #explicitTransport?: Transport
  #activeTransport?: Transport
  #transportGeneration = -1
  #onListenerError?: (error: unknown) => void
  #lifecycleHooks?: RendererStoreLifecycleHooks
  #initialData: State
  #data: State
  #status: MirelStatus = { phase: 'idle', revision: 0 }
  #initialStatus: MirelStatus = { phase: 'idle', revision: 0 }
  #stateListeners = new Listeners<StateListener<State>>()
  #statusListeners = new Listeners<StateListener<MirelStatus>>()
  #mirror?: Mirror
  #demand = 0
  #unsubscribeTimer?: ReturnType<typeof setTimeout>
  #readyDeferred?: Deferred<void>
  #queuedActions: PendingAction[] = []
  #inFlightActions = new Set<PendingAction>()
  #disposed = false

  constructor(
    name: Name,
    options: CreateRendererStoreOptions<object> = {},
    lifecycleHooks?: RendererStoreLifecycleHooks,
    skipNameCheck = false,
  ) {
    if (!skipNameCheck) assertStoreName(name)
    this.name = name
    this.version = normalizeVersion(options.version)
    this.#onListenerError = options.onListenerError
    this.#lifecycleHooks = lifecycleHooks

    if (options.transport !== undefined) {
      this.#explicitTransport = options.transport
    } else if (options.bridge !== undefined || options.namespace !== undefined || options.key !== undefined) {
      this.#explicitTransport = createBridgeTransport({
        ...(options.bridge !== undefined ? { bridge: options.bridge } : {}),
        ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
        ...(options.key !== undefined ? { key: options.key } : {}),
      })
    }

    if (options.initialState !== undefined) {
      const cloned = cloneSyncTree(options.initialState, `${name}.initialState`)
      if (!isPlainObject(cloned)) {
        throw new MirelError('INVALID_CONTRACT', 'initialState must be a plain object.')
      }
      this.#initialData = cloned as State
    } else {
      this.#initialData = undefined as State
    }
    this.#data = this.#initialData
    this.actions = this.#createActions()

    this.store = Object.freeze({
      getState: this.getState,
      getInitialState: () => this.#initialData,
      subscribe: this.subscribe,
    })
    this.statusStore = Object.freeze({
      getState: this.getStatus,
      getInitialState: () => this.#initialStatus,
      subscribe: this.subscribeStatus,
    })
  }

  /** Returns the latest locally mirrored immutable state (or `initialState` / `undefined` before first Snapshot). */
  getState = (): State => {
    this.#syncDefaultGenerationIfNeeded()
    // All active handles observe the published snapshot, even inside a sibling's listener.
    return this.#mirror?.status.phase === 'ready' ? (this.#mirror.state as State) : this.#data
  }

  /** Returns the current synchronization status `{ phase, revision, error? }`. */
  getStatus = (): MirelStatus => {
    this.#syncDefaultGenerationIfNeeded()
    return this.#mirror?.status.phase === 'ready' ? this.#mirror.status : this.#status
  }

  /** Subscribes to mirrored state changes, holding a subscription demand lease until unsubscribed. */
  subscribe = (listener: StateListener<State>): (() => void) => {
    const release = this.#acquireDemand()
    const registered: StateListener<State> = (next, previous) => listener(next, previous)
    if (!this.#disposed) this.#stateListeners.add(registered)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.#stateListeners.delete(registered)
      release()
    }
  }

  /** Subscribes to mirror lifecycle status changes, holding a subscription demand lease until unsubscribed. */
  subscribeStatus = (listener: StateListener<MirelStatus>): (() => void) => {
    const release = this.#acquireDemand()
    const registered: StateListener<MirelStatus> = (next, previous) => listener(next, previous)
    if (!this.#disposed) this.#statusListeners.add(registered)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.#statusListeners.delete(registered)
      release()
    }
  }

  /**
   * Invokes a Main action with optional `AbortSignal` and timeout support.
   *
   * When this store is subscribed, the returned Promise settles only after the local Mirror
   * reaches `visibleThroughRevision`. When unsubscribed (idle/stale), the action executes
   * directly without downloading a full Snapshot.
   */
  invoke = <ActionName extends keyof Actions & string>(
    actionName: ActionName,
    args: ActionArgs<Actions[ActionName]>,
    options: ClientInvokeOptions = {},
  ): Promise<ActionResult<Actions[ActionName]>> => {
    if (this.#disposed) {
      return Promise.reject(new MirelError('ALREADY_DISPOSED', `Store "${this.name}" has been disposed.`))
    }
    this.#syncDefaultGenerationIfNeeded()
    if (typeof actionName !== 'string' || actionName.length === 0) {
      return Promise.reject(new MirelError('INVALID_ACTION', 'Action name must be a non-empty string.'))
    }
    if (options.signal?.aborted) {
      return Promise.reject(new MirelError('ABORTED', `Action "${actionName}" was aborted before dispatch.`))
    }
    if (options.timeoutMs !== undefined && !isValidTimerDelay(options.timeoutMs, false)) {
      return Promise.reject(
        new MirelError('INVALID_ACTION', `timeoutMs must be a positive finite number up to ${MAX_TIMER_MS}.`),
      )
    }

    let clonedArgs: readonly unknown[]
    try {
      clonedArgs = cloneSyncTree(args, `${this.name}.${actionName}.args`)
    } catch (error) {
      return Promise.reject(error)
    }

    const commandId = createId()
    const holdSubscription = !!this.#mirror
    const release = holdSubscription ? this.#acquireDemand() : undefined
    this.#lifecycleHooks?.onActive?.()

    return new Promise((resolve, reject) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        cancelPending(new MirelError('ABORTED', `Action "${actionName}" was aborted.`))
      }
      const cleanup = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle)
          timeoutHandle = undefined
        }
        options.signal?.removeEventListener('abort', onAbort)
      }

      const pending: PendingAction = {
        action: actionName,
        args: clonedArgs,
        commandId,
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
        release,
        settled: false,
      }
      const report = getRendererDiagnostics()
      if (report) pending.timing = { report, started: performance.now() }

      const cancelPending = (cancelError: MirelError) => {
        if (pending.settled) return
        finishWait(pending, cancelError.code === 'TIMEOUT' ? 'timeout' : 'aborted')
        pending.settled = true
        pending.cleanup()

        const queueIdx = this.#queuedActions.indexOf(pending)
        if (queueIdx !== -1) this.#queuedActions.splice(queueIdx, 1)
        const wasInFlight = this.#inFlightActions.delete(pending)
        if (wasInFlight && pending.transport && !pending.response) {
          void this.#sendCancelAction(pending)
        }
        pending.release?.()
        pending.reject(cancelError)
        this.#notifyIdleIfUnused()
      }

      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      if (options.timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          cancelPending(
            new MirelError('TIMEOUT', `Action "${actionName}" timed out after ${options.timeoutMs}ms.`),
          )
        }, options.timeoutMs)
      }

      if (!holdSubscription) {
        void this.#dispatchAction(pending)
        return
      }

      this.#queuedActions.push(pending)
      if (this.#status.phase === 'ready') this.#flushActions()
    })
  }

  /** Acquires temporary demand and resolves once the Mirror has an authoritative Snapshot baseline. */
  ready = async (): Promise<void> => {
    this.#assertActive()
    const release = this.#acquireDemand()
    try {
      if (this.#disposed || this.#status.phase === 'stale')
        throw this.#status.error ?? new MirelError('TRANSPORT_DISCONNECTED', 'Store disconnected.')
      if (this.#status.phase === 'ready') return
      await this.#getReadyDeferred().promise
    } finally {
      release()
    }
  }

  /** Requests a fresh Snapshot stream when demand is held, recovering from `stale` if needed. */
  resync = (): void => {
    this.#assertActive()
    this.#syncDefaultGenerationIfNeeded()
    if (this.#mirror) this.#mirror.resync()
    else if (this.#demand > 0) this.#startSubscription()
  }

  /** Permanently disposes this store mirror, unsubscribing from Main and rejecting all pending promises. */
  dispose = (): void => {
    if (this.#disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Store "${this.name}" is already disposed.`)
    }
    if (this.#unsubscribeTimer) {
      clearTimeout(this.#unsubscribeTimer)
      this.#unsubscribeTimer = undefined
    }
    this.#disposed = true
    this.#detachMirror()
    const error = new MirelError('TRANSPORT_DISCONNECTED', `Store "${this.name}" was disposed.`)
    this.#rejectWork(error)
    this.#stateListeners.clear()
    this.#setStatus({ phase: 'disposed', revision: this.#status.revision, error })
    this.#statusListeners.clear()
  }

  #createActions(): BoundActions<Actions> {
    const cache = new Map<string, (...args: readonly unknown[]) => Promise<unknown>>()
    return new Proxy(Object.create(null) as BoundActions<Actions>, {
      get: (_target, prop) => {
        if (typeof prop !== 'string' || prop === 'then') return undefined
        let fn = cache.get(prop)
        if (!fn) {
          fn = (...args: readonly unknown[]) => this.invoke(prop as keyof Actions & string, args as never)
          cache.set(prop, fn)
        }
        return fn
      },
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
    })
  }

  #syncDefaultGenerationIfNeeded(): void {
    if (this.#explicitTransport !== undefined || this.#disposed) return
    const currentGen = getDefaultConfigGeneration()
    if (this.#transportGeneration === -1 || this.#transportGeneration === currentGen) return

    // Cancel on the original connection before resolving the replacement.
    this.#transportGeneration = -1
    this.#activeTransport = undefined
    this.#detachMirror()
    this.#rejectWork(new MirelError('TRANSPORT_DISCONNECTED', 'Renderer configuration changed.'))
    this.#data = this.#initialData
    this.#status = this.#initialStatus
    if (this.#demand > 0) this.#startSubscription()
  }

  #resolveTransport(): Transport {
    if (this.#explicitTransport) return resolveConnection(this.#explicitTransport)
    this.#transportGeneration = getDefaultConfigGeneration()
    this.#activeTransport ??= resolveDefaultTransport()
    return resolveConnection(this.#activeTransport)
  }

  #detachMirror(): void {
    const mirror = this.#mirror
    if (mirror?.status.phase === 'ready') {
      this.#data = mirror.state as State
      this.#status = mirror.status
    }
    this.#mirror = undefined
    mirror?.detach(this.#observe)
  }

  #rejectWork(error: MirelError): void {
    this.#readyDeferred?.reject(error)
    for (const action of this.#queuedActions.splice(0)) this.#rejectPending(action, error)
    for (const action of [...this.#inFlightActions]) {
      this.#inFlightActions.delete(action)
      if (action.transport && !action.response) void this.#sendCancelAction(action)
      this.#rejectPending(action, error)
    }
  }

  #notifyIdleIfUnused(): void {
    if (
      !this.#disposed &&
      this.#demand === 0 &&
      !this.#mirror &&
      this.#inFlightActions.size === 0 &&
      this.#queuedActions.length === 0
    ) {
      this.#lifecycleHooks?.onIdle?.()
    }
  }

  #flushActions(): void {
    if (this.#status.phase !== 'ready') return
    for (const action of this.#queuedActions.splice(0)) void this.#dispatchAction(action)
  }

  async #dispatchAction(action: PendingAction): Promise<void> {
    if (action.settled || this.#disposed) return
    this.#inFlightActions.add(action)
    const request: RendererRequest = {
      type: 'ACTION',
      ...envelope(this.name, this.version),
      action: action.action,
      args: action.args,
      commandId: action.commandId,
    }

    try {
      action.transport = this.#mirror?.transport ?? this.#resolveTransport()
      const response = await action.transport.request(request)
      if (action.settled) return
      if (!isActionResult(response, action.commandId, this.name, this.version)) {
        if (isRequestFailure(response)) throw deserializeError(response.error)
        throw new MirelError('INVALID_MESSAGE', `Invalid action response for "${action.action}".`)
      }
      const timing = action.timing
      if (timing && timing.report === getRendererDiagnostics()) {
        const now = performance.now()
        timing.report({
          type: 'action:result',
          outcome: response.ok ? 'success' : 'error',
          durationMs: now - timing.started,
        })
        if (action.release) timing.started = now
        else action.timing = undefined
      }
      action.response = response
      if (
        action.release &&
        this.#mirror &&
        this.#mirror.hostEpoch !== undefined &&
        this.#mirror.hostEpoch !== response.hostEpoch
      ) {
        this.#mirror.resync(
          new MirelError('SYNC_FAILED', 'Action result belongs to a different host epoch.'),
          'host-change',
        )
        return
      }
      this.#settleResponse(action)
    } catch (error) {
      if (action.settled) return
      this.#inFlightActions.delete(action)
      this.#rejectPending(action, error)
      if (action.release && isTransportError(error)) this.#mirror?.fail(error, 'disconnected')
      this.#notifyIdleIfUnused()
    }
  }

  // The response itself is the barrier. Cancellation removes it with the pending action.
  #settleResponse(action: PendingAction): void {
    const response = action.response
    if (!response || action.settled) return
    if (action.release) {
      if (this.#status.phase !== 'ready') return
      if (response.hostEpoch !== this.#mirror?.hostEpoch) {
        this.#inFlightActions.delete(action)
        this.#rejectPending(
          action,
          new MirelError(
            'SYNC_FAILED',
            'The authoritative host changed before the action barrier was visible.',
          ),
        )
        return
      }
      if (this.#status.revision < response.visibleThroughRevision) {
        this.#mirror?.expectRevision(response.visibleThroughRevision)
        return
      }
    }
    this.#inFlightActions.delete(action)
    finishWait(action, 'reached')
    if (response.ok) {
      try {
        this.#resolvePending(action, cloneSyncTree(response.result, `${this.name}.${action.action}.result`))
      } catch (error) {
        this.#rejectPending(action, error)
      }
    } else this.#rejectPending(action, deserializeError(response.error))
    this.#notifyIdleIfUnused()
  }

  async #sendCancelAction(action: PendingAction): Promise<void> {
    try {
      await action.transport?.request({
        type: 'CANCEL_ACTION',
        ...envelope(this.name, this.version),
        commandId: action.commandId,
      })
    } catch {
      // Cancellation is best-effort over IPC.
    }
  }

  #resolvePending(action: PendingAction, value: unknown): void {
    if (action.settled) return
    action.settled = true
    action.cleanup()
    action.release?.()
    action.resolve(value)
  }

  #rejectPending(action: PendingAction, error: unknown): void {
    if (action.settled) return
    finishWait(action, 'interrupted')
    action.settled = true
    action.cleanup()
    action.release?.()
    action.reject(error)
  }

  #acquireDemand(): () => void {
    this.#assertActive()
    this.#syncDefaultGenerationIfNeeded()
    if (this.#unsubscribeTimer) {
      clearTimeout(this.#unsubscribeTimer)
      this.#unsubscribeTimer = undefined
    }
    this.#lifecycleHooks?.onActive?.()
    this.#demand += 1
    if (!this.#mirror) this.#startSubscription()

    let active = true
    return () => {
      if (!active) return
      active = false
      this.#demand = Math.max(0, this.#demand - 1)
      if (!this.#disposed && this.#demand === 0) {
        this.#unsubscribeTimer = setTimeout(() => {
          this.#unsubscribeTimer = undefined
          if (this.#demand === 0) {
            if (this.#mirror) {
              this.#detachMirror()
              this.#setStatus({ phase: 'stale', revision: this.#status.revision })
            }
            this.#notifyIdleIfUnused()
          }
        }, 0)
      }
    }
  }

  #startSubscription(): void {
    try {
      const mirror = sharedMirror(this.#resolveTransport(), this.name, this.version)
      this.#mirror = mirror
      mirror.attach(this.#observe)
    } catch (error) {
      this.#detachMirror()
      const failure = toMirelError(error, 'TRANSPORT_DISCONNECTED')
      this.#rejectWork(failure)
      this.#setStatus({ phase: 'stale', revision: this.#status.revision, error: failure })
    }
  }

  #observe = (mirror: Mirror): void => {
    if (this.#disposed || mirror !== this.#mirror) return
    const status = mirror.status
    if (status.phase === 'stale') {
      this.#mirror = undefined
      this.#rejectWork(status.error ?? new MirelError('TRANSPORT_DISCONNECTED', 'Store disconnected.'))
      this.#setStatus({ ...status, revision: this.#status.revision })
      this.#notifyIdleIfUnused()
      return
    }
    if (status.phase !== 'ready') {
      this.#setStatus({ ...status, revision: this.#status.revision })
      return
    }
    const previous = this.#data
    this.#data = mirror.state as State
    this.#setStatus(status)
    if (this.#mirror !== mirror || status !== mirror.status) return
    if (previous !== this.#data) this.#notifyState(this.#data, previous)
    if (this.#mirror !== mirror || status !== mirror.status) return
    if (this.#readyDeferred) {
      this.#readyDeferred.resolve()
      this.#readyDeferred = undefined
    }
    if (this.#inFlightActions.size) {
      for (const action of this.#inFlightActions) this.#settleResponse(action)
    }
    if (this.#queuedActions.length) this.#flushActions()
  }

  #getReadyDeferred(): Deferred<void> {
    if (!this.#readyDeferred || this.#readyDeferred.settled) this.#readyDeferred = deferred<void>()
    return this.#readyDeferred
  }

  #reportListenerError(error: unknown): void {
    const handler = this.#onListenerError ?? getDefaultOnListenerError()
    try {
      handler?.(error)
    } catch {
      /* A diagnostic callback must not affect sibling consumers. */
    }
  }

  #notifyState(next: State, previous: State): void {
    for (const listener of this.#stateListeners.snapshot) {
      if (this.#disposed) break
      try {
        listener(next, previous)
      } catch (error) {
        this.#reportListenerError(error)
      }
    }
  }

  #setStatus(next: MirelStatus): void {
    const previous = this.#status
    if (previous.phase === next.phase && previous.revision === next.revision && previous.error === next.error)
      return
    this.#status = next
    if (!this.#statusListeners.size) return
    for (const listener of this.#statusListeners.snapshot) {
      if (this.#status !== next) break
      try {
        listener(next, previous)
      } catch (listenerError) {
        this.#reportListenerError(listenerError)
      }
    }
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Store "${this.name}" has been disposed.`)
    }
  }
}

/**
 * Package-internal factory allowing {@link RendererScopedStore} to instantiate scoped wire mirrors
 * with idle lifecycle callbacks without exposing internal options on the public API.
 */
export function createInternalRendererStore<State, Actions extends ActionMap, Name extends string = string>(
  name: Name,
  options: CreateRendererStoreOptions<object>,
  lifecycleHooks?: RendererStoreLifecycleHooks,
): RendererStore<State, Actions, Name> {
  return new RendererStore<State, Actions, Name>(name, options, lifecycleHooks, true)
}

/**
 * Creates a framework-agnostic renderer {@link RendererStore} synchronized with a Main store.
 *
 * Pass the Main store's type via `import type` for end-to-end compile-time safety with zero
 * runtime coupling:
 * ```ts
 * import type { CounterStore } from '../../main/stores/counter'
 * const counter = createStore<CounterStore>('counter', { initialState: { count: 0 } })
 * ```
 */
export function createStore<Store extends StoreLike>(
  name: StoreName<Store>,
  options: CreateRendererStoreOptionsWithInitial<StoreState<Store>>,
): RendererStore<StoreState<Store>, StoreActions<Store>, StoreName<Store>>
export function createStore<Store extends StoreLike>(
  name: StoreName<Store>,
  options?: CreateRendererStoreOptionsWithoutInitial,
): RendererStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>>
export function createStore<Store extends StoreLike>(
  name: StoreName<Store>,
  options: CreateRendererStoreOptions<StoreState<Store>> = {},
):
  | RendererStore<StoreState<Store>, StoreActions<Store>, StoreName<Store>>
  | RendererStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>> {
  return new RendererStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>>(
    name,
    options,
  )
}

function deferred<T>(): Deferred<T> {
  let settled = false
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  void promise.catch(() => {})
  return {
    promise,
    get settled() {
      return settled
    },
    resolve(value) {
      if (settled) return
      settled = true
      resolvePromise(value)
    },
    reject(error) {
      if (settled) return
      settled = true
      rejectPromise(error)
    },
  }
}

function isRequestFailure(
  value: unknown,
): value is { readonly ok: false; readonly error: SerializedMirelError } {
  return isRecord(value) && value.ok === false && isSerializedMirelError(value.error)
}

function isActionResult(
  result: unknown,
  commandId: string,
  store: string,
  contractVersion: number,
): result is ActionResultMessage {
  if (!isRecord(result)) return false
  const validEnvelope =
    result.type === 'ACTION_RESULT' &&
    result.protocolVersion === PROTOCOL_VERSION &&
    result.commandId === commandId &&
    result.store === store &&
    result.contractVersion === contractVersion &&
    typeof result.hostEpoch === 'string' &&
    isRevision(result.visibleThroughRevision)
  if (!validEnvelope) return false
  if (result.ok === true) return Object.prototype.hasOwnProperty.call(result, 'result')
  if (result.ok === false) return isSerializedMirelError(result.error)
  return false
}

function isTransportError(error: unknown): error is MirelError {
  return error instanceof MirelError && error.code === 'TRANSPORT_DISCONNECTED'
}

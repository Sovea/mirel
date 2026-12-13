import { MirelError } from '../internal/errors'
import { MAX_TIMER_MS, isValidTimerDelay } from '../internal/protocol'
import { type ValidSyncState, cloneSyncTree, isPlainObject } from '../internal/sync-value'
import {
  type ActionMap,
  type ScopedStoreTypeInfo,
  assertScopeId,
  assertStoreName,
  formatScopedStoreName,
  normalizeVersion,
} from '../internal/types'
import { type CommitBatchingStrategy, type ResolvedBatchingPolicy, resolveBatchingPolicy } from './batching'
import { notifyDefaultStoreCreated, notifyDefaultStoreDisposed } from './default-registry'
import { MainStore, type MainStoreSet } from './store'

/**
 * Configuration for {@link createScopedStore} in the Main process.
 */
export interface CreateScopedStoreOptions<
  State extends object,
  Actions extends ActionMap = Record<never, never>,
> {
  /** Initial state object or factory `(scopeId) => State` invoked when a scope instance is lazily created. */
  readonly state: (State & ValidSyncState<State>) | ((scopeId: string) => State & ValidSyncState<State>)
  /** Optional per-scope action factory `(set, get, scopeId) => ({ ... })`. */
  readonly actions?: (set: MainStoreSet<State>, get: () => State, scopeId: string) => Actions
  /** Optional schema version checked across Main/Renderer boundaries. Defaults to `1`. */
  readonly version?: number
  /** Invoked synchronously right after a new scoped store instance is created. */
  readonly onCreate?: (scopeId: string, store: MainStore<`${string}:${string}`, State, Actions>) => void
  /** Invoked right before a scoped store instance is disposed on eviction or manager disposal. */
  readonly onDispose?: (scopeId: string, store: MainStore<`${string}:${string}`, State, Actions>) => void
  /**
   * Optional idle eviction delay (ms) after the last subscriber and in-flight action leave.
   * When omitted, materialized instances stay alive until explicitly evicted or disposed.
   */
  readonly idleTtlMs?: number
  /**
   * Optional per-store outbound commit batching override for all materialized instances of this scope.
   * Overrides the runtime's default `batching` policy unless `runtime.register(scope, { batching })` specifies one.
   */
  readonly batching?: CommitBatchingStrategy
  /**
   * Automatically registers this scoped store with the default Main runtime (lazy in Electron Main).
   * Set to `false` when managing registration manually via `createRuntime()`. Defaults to `true`.
   */
  readonly autoRegister?: boolean
  /** Called if a state or internal commit listener throws during commit notification. */
  readonly onListenerError?: (error: unknown) => void
}

export interface ScopedRuntimeHooks {
  readonly registerInstance: (scopeId: string, store: MainStore) => void
  readonly unregisterInstance: (storeName: string) => void
  readonly isInstanceIdle: (storeName: string) => boolean
}

interface ScopedStoreInternal {
  attachRuntime(hooks: ScopedRuntimeHooks): void
  detachRuntime(): void
  notifyActive(scopeId: string): void
  notifyMaybeIdle(scopeId: string): void
  readonly idleTtlMs?: number
  readonly batching?: ResolvedBatchingPolicy
}

const scopedStoreInternals = new WeakMap<object, ScopedStoreInternal>()

/**
 * Authoritative Main-process factory for per-`scopeId` isolated stores
 * (for example, per-document, per-tab, or per-chat-session stores).
 * Lazily materializes per-`scopeId` {@link MainStore} instances and optionally evicts idle ones.
 */
export class MainScopedStore<
  Name extends string = string,
  // biome-ignore lint/suspicious/noExplicitAny: allows heterogeneous MainScopedStore collections while preserving exact generic types on createScopedStore()
  State extends object = any,
  // biome-ignore lint/suspicious/noExplicitAny: allows heterogeneous MainScopedStore collections while preserving exact generic types on createScopedStore()
  Actions extends ActionMap = any,
> {
  readonly name: Name
  readonly version: number
  readonly '~mirel'?: ScopedStoreTypeInfo<Name, State, Actions>

  #options: CreateScopedStoreOptions<State, Actions>
  #staticState?: State
  #stateFactory?: (scopeId: string) => State
  #stores = new Map<string, MainStore<`${Name}:${string}`, State, Actions>>()
  #idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  #runtimeHooks?: ScopedRuntimeHooks
  #disposed = false
  #autoRegistered: boolean

  constructor(name: Name, options: CreateScopedStoreOptions<State, Actions>) {
    assertStoreName(name)
    if (!options || typeof options !== 'object') {
      throw new MirelError('INVALID_CONTRACT', 'createScopedStore() requires an options object.')
    }
    if (options.idleTtlMs !== undefined && !isValidTimerDelay(options.idleTtlMs, true)) {
      throw new MirelError('INVALID_CONTRACT', `idleTtlMs must be between 0 and ${MAX_TIMER_MS}.`)
    }

    const version = normalizeVersion(options.version)
    const batching = options.batching !== undefined ? resolveBatchingPolicy(options.batching) : undefined
    if (typeof options.state === 'function') {
      this.#stateFactory = options.state as (scopeId: string) => State
    } else {
      const cloned = cloneSyncTree(options.state, `${name}.state`)
      if (!isPlainObject(cloned)) {
        throw new MirelError('INVALID_CONTRACT', 'state must be a plain object or factory function.')
      }
      this.#staticState = cloned as State
    }

    this.name = name
    this.version = version
    this.#options = options
    this.#autoRegistered = options.autoRegister ?? true

    scopedStoreInternals.set(this, {
      idleTtlMs: options.idleTtlMs,
      ...(batching ? { batching } : {}),
      attachRuntime: (hooks) => this.#attachRuntime(hooks),
      detachRuntime: () => this.#detachRuntime(),
      notifyActive: (scopeId) => this.#cancelIdleTimer(scopeId),
      notifyMaybeIdle: (scopeId) => this.#scheduleIdleEviction(scopeId),
    })

    if (this.#autoRegistered) {
      notifyDefaultStoreCreated(this)
    }
  }

  /** Whether this scoped store manager has been permanently disposed. */
  get disposed(): boolean {
    return this.#disposed
  }

  /** Returns an existing materialized store instance for `scopeId`, or `undefined`. */
  get = (scopeId: string): MainStore<`${Name}:${string}`, State, Actions> | undefined => {
    this.#assertActive()
    assertScopeId(scopeId)
    return this.#stores.get(scopeId)
  }

  /** Returns whether a store instance is currently materialized for `scopeId`. */
  has = (scopeId: string): boolean => {
    this.#assertActive()
    assertScopeId(scopeId)
    return this.#stores.has(scopeId)
  }

  /** Returns all currently materialized `scopeId` keys. */
  keys = (): string[] => {
    this.#assertActive()
    return [...this.#stores.keys()]
  }

  /**
   * Returns the existing store instance for `scopeId`, or creates and registers a new one lazily.
   * Cancels any pending idle eviction timer for `scopeId`.
   */
  getOrCreate = (scopeId: string): MainStore<`${Name}:${string}`, State, Actions> => {
    this.#assertActive()
    assertScopeId(scopeId)
    this.#cancelIdleTimer(scopeId)

    const existing = this.#stores.get(scopeId)
    if (existing) return existing

    const wireName = formatScopedStoreName(this.name, scopeId) as `${Name}:${string}`
    const initialState = this.#stateFactory ? this.#stateFactory(scopeId) : (this.#staticState as State)
    const actionsFactory = this.#options.actions

    const store = new MainStore<`${Name}:${string}`, State, Actions>(
      wireName,
      {
        state: initialState as State & ValidSyncState<State>,
        ...(actionsFactory
          ? {
              actions: (set, get) => actionsFactory(set, get, scopeId),
            }
          : {}),
        version: this.version,
        ...(this.#options.batching !== undefined ? { batching: this.#options.batching } : {}),
        autoRegister: false,
        onListenerError: this.#options.onListenerError,
      },
      { allowScopedName: true },
    )

    this.#stores.set(scopeId, store)
    try {
      this.#runtimeHooks?.registerInstance(scopeId, store as unknown as MainStore)
      this.#options.onCreate?.(scopeId, store)
    } catch (error) {
      this.#stores.delete(scopeId)
      this.#runtimeHooks?.unregisterInstance(store.name)
      if (!store.disposed) store.dispose()
      throw error
    }
    return store
  }

  /**
   * Evicts and disposes the materialized store instance for `scopeId`, notifying active subscribers
   * with `STREAM_CLOSED`. Returns `true` if an instance existed.
   */
  evict = (scopeId: string): boolean => {
    this.#assertActive()
    assertScopeId(scopeId)
    return this.#evictInternal(scopeId)
  }

  /** Permanently disposes this scoped store manager and every materialized instance. */
  dispose(): void {
    if (this.#disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Scoped store "${this.name}" is already disposed.`)
    }
    this.#disposed = true
    for (const timer of this.#idleTimers.values()) clearTimeout(timer)
    this.#idleTimers.clear()

    const entries = [...this.#stores.entries()]
    this.#stores.clear()
    let firstError: unknown
    let hasError = false
    for (const [scopeId, store] of entries) {
      this.#runtimeHooks?.unregisterInstance(store.name)
      try {
        this.#options.onDispose?.(scopeId, store)
      } catch (error) {
        if (!hasError) {
          firstError = error
          hasError = true
        }
      } finally {
        if (!store.disposed) store.dispose()
      }
    }
    this.#runtimeHooks = undefined
    if (this.#autoRegistered) {
      notifyDefaultStoreDisposed(this)
    }
    if (hasError) throw firstError
  }

  #evictInternal(scopeId: string): boolean {
    this.#cancelIdleTimer(scopeId)
    const store = this.#stores.get(scopeId)
    if (!store) return false
    this.#stores.delete(scopeId)
    this.#runtimeHooks?.unregisterInstance(store.name)
    try {
      this.#options.onDispose?.(scopeId, store)
    } finally {
      if (!store.disposed) store.dispose()
    }
    return true
  }

  #attachRuntime(hooks: ScopedRuntimeHooks): void {
    this.#assertActive()
    if (this.#runtimeHooks) {
      throw new MirelError(
        'ALREADY_SETUP',
        `Scoped store "${this.name}" is already attached to an active runtime.`,
      )
    }
    this.#runtimeHooks = hooks
    for (const [scopeId, store] of this.#stores) {
      hooks.registerInstance(scopeId, store as unknown as MainStore)
    }
  }

  #detachRuntime(): void {
    for (const timer of this.#idleTimers.values()) clearTimeout(timer)
    this.#idleTimers.clear()
    this.#runtimeHooks = undefined
  }

  #cancelIdleTimer(scopeId: string): void {
    const timer = this.#idleTimers.get(scopeId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.#idleTimers.delete(scopeId)
    }
  }

  #scheduleIdleEviction(scopeId: string): void {
    if (this.#disposed || this.#options.idleTtlMs === undefined) return
    if (!this.#stores.has(scopeId)) return
    this.#cancelIdleTimer(scopeId)
    const timer = setTimeout(() => {
      this.#idleTimers.delete(scopeId)
      if (this.#disposed) return
      const store = this.#stores.get(scopeId)
      if (!store) return
      if (this.#runtimeHooks && !this.#runtimeHooks.isInstanceIdle(store.name)) return
      this.#evictInternal(scopeId)
    }, this.#options.idleTtlMs)
    this.#idleTimers.set(scopeId, timer)
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Scoped store "${this.name}" has been disposed.`)
    }
  }
}

/**
 * Creates an authoritative per-`scopeId` scoped store in the Main process.
 *
 * ```ts
 * export const docStore = createScopedStore('doc', {
 *   state: (id) => ({ id, text: '' }),
 *   idleTtlMs: 30_000,
 *   actions: (set, get, id) => ({
 *     append(chunk: string) {
 *       set((draft) => { draft.text += chunk })
 *     },
 *   }),
 * })
 * export type DocStore = typeof docStore
 * ```
 */
export function createScopedStore<
  const Name extends string,
  State extends object,
  Actions extends ActionMap = Record<never, never>,
>(
  name: Name,
  options: Omit<CreateScopedStoreOptions<State, Actions>, 'state'> & {
    readonly state: (scopeId: string) => State & ValidSyncState<State>
  },
): MainScopedStore<Name, State, Actions>
export function createScopedStore<
  const Name extends string,
  State extends object,
  Actions extends ActionMap = Record<never, never>,
>(
  name: Name,
  options: Omit<CreateScopedStoreOptions<State, Actions>, 'state'> & {
    readonly state: State & ValidSyncState<State>
  },
): MainScopedStore<Name, State, Actions>
export function createScopedStore<
  const Name extends string,
  State extends object,
  Actions extends ActionMap = Record<never, never>,
>(name: Name, options: CreateScopedStoreOptions<State, Actions>): MainScopedStore<Name, State, Actions> {
  return new MainScopedStore(name, options)
}

export function isMainScopedStore(value: unknown): value is MainScopedStore {
  return typeof value === 'object' && value !== null && scopedStoreInternals.has(value as MainScopedStore)
}

export function getScopedStoreInternal(store: MainScopedStore): ScopedStoreInternal {
  const internal = scopedStoreInternals.get(store)
  if (!internal) {
    throw new MirelError('INVALID_CONTRACT', 'Expected a scoped store created by createScopedStore().')
  }
  return internal
}

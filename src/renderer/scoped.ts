import { MirelError } from '../internal/errors'
import { MAX_TIMER_MS, isValidTimerDelay } from '../internal/protocol'
import {
  type ActionMap,
  type ScopedStoreActions,
  type ScopedStoreLike,
  type ScopedStoreName,
  type ScopedStoreState,
  assertScopeId,
  assertStoreName,
  formatScopedStoreName,
  normalizeVersion,
} from '../internal/types'
import { type RendererStore, type RendererStoreBaseOptions, createInternalRendererStore } from './store'
import { type Transport, createBridgeTransport } from './transport'

/**
 * Shared options for renderer {@link createScopedStore}.
 */
export interface RendererScopedStoreBaseOptions extends RendererStoreBaseOptions {
  /**
   * Optional idle eviction delay (ms) after the last local subscriber and in-flight action leave
   * a scoped mirror. Automatically calls `release(scopeId)` to reclaim renderer memory.
   */
  readonly idleReleaseMs?: number
}

/**
 * Options for renderer {@link createScopedStore} when an `initialState` fallback is provided.
 */
export interface CreateRendererScopedStoreOptionsWithInitial<State extends object>
  extends RendererScopedStoreBaseOptions {
  /** Fallback state object or factory `(scopeId) => State` returned before the first Snapshot arrives. */
  readonly initialState: State | ((scopeId: string) => State)
}

/**
 * Options for renderer {@link createScopedStore} without an `initialState` fallback (`state` is `State | undefined`).
 */
export interface CreateRendererScopedStoreOptionsWithoutInitial extends RendererScopedStoreBaseOptions {
  readonly initialState?: undefined
}

/**
 * Options accepted by renderer {@link createScopedStore}.
 */
export type CreateRendererScopedStoreOptions<State extends object = object> =
  | CreateRendererScopedStoreOptionsWithInitial<State>
  | CreateRendererScopedStoreOptionsWithoutInitial

/**
 * Renderer-side pool managing lazily created {@link RendererStore} mirrors for a scoped store.
 * All scoped instances share the configured transport and `BridgeHub` listener.
 */
export interface RendererScopedStore<
  State = unknown,
  Actions extends ActionMap = Record<never, never>,
  Name extends string = string,
> {
  readonly name: Name
  readonly version: number
  /** Returns the cached {@link RendererStore} for `scopeId`, creating one lazily if needed. */
  get(scopeId: string): RendererStore<State, Actions, `${Name}:${string}`>
  /** Returns whether a {@link RendererStore} is currently cached for `scopeId`. */
  has(scopeId: string): boolean
  /** Disposes and removes the cached {@link RendererStore} for `scopeId`. */
  release(scopeId: string): boolean
  /** Returns all currently cached `scopeId` keys. */
  keys(): string[]
  /** Permanently disposes this pool and every cached {@link RendererStore}. */
  dispose(): void
}

/**
 * Package-internal callback registry so React's `scope(id)` wrapper cache is cleaned up
 * when `release(scopeId)` or `idleReleaseMs` evicts a scoped mirror.
 */
const releaseCallbacks = new WeakMap<RendererScopedStore, Set<(scopeId: string) => void>>()

export function onScopedMirrorReleased(
  scoped: RendererScopedStore,
  listener: (scopeId: string) => void,
): () => void {
  let set = releaseCallbacks.get(scoped)
  if (!set) {
    set = new Set()
    releaseCallbacks.set(scoped, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
  }
}

/**
 * Creates a framework-agnostic renderer {@link RendererScopedStore} synchronized with a Main scoped store.
 *
 * ```ts
 * import type { DocumentStore } from '../../main/stores/document'
 * const documents = createScopedStore<DocumentStore>('document', {
 *   initialState: (id) => ({ id, title: '', content: '' }),
 *   idleReleaseMs: 30_000,
 * })
 * ```
 */
export function createScopedStore<Store extends ScopedStoreLike>(
  name: ScopedStoreName<Store>,
  options: CreateRendererScopedStoreOptionsWithInitial<ScopedStoreState<Store>>,
): RendererScopedStore<ScopedStoreState<Store>, ScopedStoreActions<Store>, ScopedStoreName<Store>>
export function createScopedStore<Store extends ScopedStoreLike>(
  name: ScopedStoreName<Store>,
  options?: CreateRendererScopedStoreOptionsWithoutInitial,
): RendererScopedStore<ScopedStoreState<Store> | undefined, ScopedStoreActions<Store>, ScopedStoreName<Store>>
export function createScopedStore<Store extends ScopedStoreLike>(
  name: ScopedStoreName<Store>,
  options: CreateRendererScopedStoreOptions<ScopedStoreState<Store>> = {},
):
  | RendererScopedStore<ScopedStoreState<Store>, ScopedStoreActions<Store>, ScopedStoreName<Store>>
  | RendererScopedStore<
      ScopedStoreState<Store> | undefined,
      ScopedStoreActions<Store>,
      ScopedStoreName<Store>
    > {
  assertStoreName(name)
  const version = normalizeVersion(options.version)
  if (options.idleReleaseMs !== undefined && !isValidTimerDelay(options.idleReleaseMs, true)) {
    throw new MirelError('INVALID_CONTRACT', `idleReleaseMs must be between 0 and ${MAX_TIMER_MS}.`)
  }

  let sharedExplicitTransport: Transport | undefined = options.transport
  if (
    sharedExplicitTransport === undefined &&
    (options.bridge !== undefined || options.namespace !== undefined || options.key !== undefined)
  ) {
    sharedExplicitTransport = createBridgeTransport({
      ...(options.bridge !== undefined ? { bridge: options.bridge } : {}),
      ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
      ...(options.key !== undefined ? { key: options.key } : {}),
    })
  }

  const idleReleaseMs = options.idleReleaseMs
  const stores = new Map<
    string,
    RendererStore<
      ScopedStoreState<Store> | undefined,
      ScopedStoreActions<Store>,
      `${ScopedStoreName<Store>}:${string}`
    >
  >()
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let disposed = false

  function assertActive(): void {
    if (disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Scoped store "${name}" has been disposed.`)
    }
  }

  function clearIdleTimer(scopeId: string): void {
    const timer = idleTimers.get(scopeId)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleTimers.delete(scopeId)
    }
  }

  function notifyReleased(scopeId: string): void {
    const listeners = releaseCallbacks.get(pool as RendererScopedStore)
    if (!listeners) return
    for (const listener of [...listeners]) {
      try {
        listener(scopeId)
      } catch {
        // Isolate cleanup errors.
      }
    }
  }

  function releaseInternal(scopeId: string): boolean {
    clearIdleTimer(scopeId)
    const mirror = stores.get(scopeId)
    if (!mirror) return false
    stores.delete(scopeId)
    notifyReleased(scopeId)
    if (mirror.getStatus().phase !== 'disposed') {
      mirror.dispose()
    }
    return true
  }

  function scheduleIdleRelease(scopeId: string): void {
    if (disposed || idleReleaseMs === undefined) return
    if (!stores.has(scopeId)) return
    clearIdleTimer(scopeId)
    const timer = setTimeout(() => {
      idleTimers.delete(scopeId)
      if (!disposed) releaseInternal(scopeId)
    }, idleReleaseMs)
    idleTimers.set(scopeId, timer)
  }

  const pool: RendererScopedStore<
    ScopedStoreState<Store> | undefined,
    ScopedStoreActions<Store>,
    ScopedStoreName<Store>
  > = {
    name,
    version,
    get(scopeId: string) {
      assertActive()
      assertScopeId(scopeId)
      const existing = stores.get(scopeId)
      if (existing) {
        if (idleTimers.has(scopeId)) scheduleIdleRelease(scopeId)
        return existing
      }

      const wireName = formatScopedStoreName(name, scopeId) as `${ScopedStoreName<Store>}:${string}`
      const resolvedInitialState =
        typeof options.initialState === 'function'
          ? (options.initialState as (id: string) => ScopedStoreState<Store>)(scopeId)
          : options.initialState

      const mirror = createInternalRendererStore<
        ScopedStoreState<Store> | undefined,
        ScopedStoreActions<Store>,
        `${ScopedStoreName<Store>}:${string}`
      >(
        wireName,
        {
          version,
          ...(resolvedInitialState !== undefined ? { initialState: resolvedInitialState } : {}),
          ...(sharedExplicitTransport !== undefined ? { transport: sharedExplicitTransport } : {}),
          ...(options.onListenerError !== undefined ? { onListenerError: options.onListenerError } : {}),
        },
        idleReleaseMs !== undefined
          ? {
              onActive: () => clearIdleTimer(scopeId),
              onIdle: () => scheduleIdleRelease(scopeId),
            }
          : undefined,
      )
      stores.set(scopeId, mirror)
      return mirror
    },
    has(scopeId: string): boolean {
      assertActive()
      assertScopeId(scopeId)
      return stores.has(scopeId)
    },
    release(scopeId: string): boolean {
      assertActive()
      assertScopeId(scopeId)
      return releaseInternal(scopeId)
    },
    keys(): string[] {
      assertActive()
      return [...stores.keys()]
    },
    dispose(): void {
      if (disposed) {
        throw new MirelError('ALREADY_DISPOSED', `Scoped store "${name}" is already disposed.`)
      }
      disposed = true
      for (const timer of idleTimers.values()) clearTimeout(timer)
      idleTimers.clear()
      const scopeIds = [...stores.keys()]
      for (const mirror of stores.values()) {
        if (mirror.getStatus().phase !== 'disposed') mirror.dispose()
      }
      stores.clear()
      for (const scopeId of scopeIds) notifyReleased(scopeId)
    },
  }

  return pool
}

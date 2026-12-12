import { useRef, useSyncExternalStore } from 'react'
import type { MirelError } from './internal/errors'
import type {
  ActionArgs,
  ActionMap,
  ActionResult,
  BoundActions,
  ScopedStoreActions,
  ScopedStoreLike,
  ScopedStoreName,
  ScopedStoreState,
  StoreActions,
  StoreLike,
  StoreName,
  StoreState,
} from './internal/types'
import {
  type CreateRendererScopedStoreOptions,
  type CreateRendererScopedStoreOptionsWithInitial,
  type CreateRendererScopedStoreOptionsWithoutInitial,
  type RendererScopedStore,
  type RendererScopedStoreBaseOptions,
  createScopedStore as createRendererScopedStore,
  onScopedMirrorReleased,
} from './renderer/scoped'
import {
  type ClientInvokeOptions,
  type CreateRendererStoreOptions,
  type CreateRendererStoreOptionsWithInitial,
  type CreateRendererStoreOptionsWithoutInitial,
  type MirelStatus,
  type MirrorPhase,
  type ReadonlyStoreFacade,
  type RendererStore,
  type RendererStoreBaseOptions,
  createStore as createRendererStore,
} from './renderer/store'
import {
  type BridgeSource,
  type ConfigureRendererOptions,
  type MirelBridge,
  type Transport,
  configureRenderer,
  resetRendererConfig,
} from './renderer/transport'

export {
  configureRenderer,
  resetRendererConfig,
  type BridgeSource,
  type ClientInvokeOptions,
  type ConfigureRendererOptions,
  type CreateRendererScopedStoreOptions,
  type CreateRendererScopedStoreOptionsWithInitial,
  type CreateRendererScopedStoreOptionsWithoutInitial,
  type CreateRendererStoreOptions,
  type CreateRendererStoreOptionsWithInitial,
  type CreateRendererStoreOptionsWithoutInitial,
  type MirrorPhase,
  type RendererScopedStore,
  type RendererScopedStoreBaseOptions,
  type RendererStore,
  type RendererStoreBaseOptions,
  type Transport,
  type MirelBridge,
  type MirelStatus,
}

/**
 * Read-only React store hook returned by {@link createStore}.
 * Supports fine-grained selectors (plus built-in {@link useShallow}), synchronization status hooks,
 * and zero-subscription access to typed `actions` and `invoke()`.
 */
export interface ReactStore<
  State = unknown,
  Actions extends ActionMap = Record<never, never>,
  Name extends string = string,
> {
  (): State
  <Selected>(selector: (state: State) => Selected): Selected
  readonly name: Name
  readonly version: number
  /** Typed remote actions callable without mounting a state subscription. */
  readonly actions: BoundActions<Actions>
  /** Invokes a remote action with optional `AbortSignal` or `timeoutMs`. */
  invoke<ActionName extends keyof Actions & string>(
    actionName: ActionName,
    args: ActionArgs<Actions[ActionName]>,
    options?: ClientInvokeOptions,
  ): Promise<ActionResult<Actions[ActionName]>>
  /** Returns the latest mirrored immutable state (or `initialState` / `undefined` before Snapshot). */
  getState(): State
  /** Returns the current synchronization status `{ phase, revision, error? }`. */
  getStatus(): MirelStatus
  /** Subscribes outside React, acquiring a demand lease until unsubscribed. */
  subscribe(listener: (state: State, previousState: State) => void): () => void
  /** Subscribes to status transitions outside React, acquiring a demand lease until unsubscribed. */
  subscribeStatus(listener: (status: MirelStatus, previousStatus: MirelStatus) => void): () => void
  /** Resolves once the underlying mirror holds an authoritative Snapshot baseline. */
  ready(): Promise<void>
  /** Requests a fresh Snapshot stream when demand is held, recovering from `stale` if needed. */
  resync(): void
  /** Permanently disposes the underlying renderer store mirror. */
  dispose(): void
  /** Subscribes to synchronization status with an optional fine-grained selector. */
  useStatus(): MirelStatus
  useStatus<Selected>(selector: (status: MirelStatus) => Selected): Selected
  /** Subscribes to whether the store has synchronized its authoritative Snapshot (`phase === 'ready'`). */
  useReady(): boolean
  /** Subscribes to the latest synchronization error, if any. */
  useError(): MirelError | undefined
  /** Underlying framework-agnostic {@link RendererStore} instance. */
  readonly store: RendererStore<State, Actions, Name>
}

/**
 * Read-only React hook for a scoped store returned by {@link createScopedStore}.
 * Subscribes only to the requested `scopeId` instance and offers `.scope(id)` for bound hooks.
 */
export interface ReactScopedStore<
  State = unknown,
  Actions extends ActionMap = Record<never, never>,
  Name extends string = string,
> {
  (scopeId: string): State
  <Selected>(scopeId: string, selector: (state: State) => Selected): Selected
  readonly name: Name
  readonly version: number
  /** Returns a cached {@link ReactStore} bound to `scopeId` for ergonomic component consumption. */
  scope(scopeId: string): ReactStore<State, Actions, `${Name}:${string}`>
  /** Returns typed remote actions for `scopeId` without mounting a state subscription. */
  actions(scopeId: string): BoundActions<Actions>
  /** Invokes a remote action on `scopeId` with optional `AbortSignal` or `timeoutMs`. */
  invoke<ActionName extends keyof Actions & string>(
    scopeId: string,
    actionName: ActionName,
    args: ActionArgs<Actions[ActionName]>,
    options?: ClientInvokeOptions,
  ): Promise<ActionResult<Actions[ActionName]>>
  /** Returns the latest mirrored immutable state for `scopeId`. */
  getState(scopeId: string): State
  /** Returns the current synchronization status for `scopeId`. */
  getStatus(scopeId: string): MirelStatus
  /** Subscribes to state changes for `scopeId` outside React. */
  subscribe(scopeId: string, listener: (state: State, previousState: State) => void): () => void
  /** Subscribes to status transitions for `scopeId` outside React. */
  subscribeStatus(
    scopeId: string,
    listener: (status: MirelStatus, previousStatus: MirelStatus) => void,
  ): () => void
  /** Resolves once the mirror for `scopeId` holds an authoritative Snapshot baseline. */
  ready(scopeId: string): Promise<void>
  /** Requests a fresh Snapshot stream for `scopeId`. */
  resync(scopeId: string): void
  /** Returns whether a renderer mirror is currently cached for `scopeId`. */
  has(scopeId: string): boolean
  /** Disposes and removes the cached renderer mirror for `scopeId`. */
  release(scopeId: string): boolean
  /** Returns all currently cached `scopeId` keys. */
  keys(): string[]
  /** Permanently disposes the scoped store pool and every cached mirror. */
  dispose(): void
  /** Subscribes to synchronization status for `scopeId` with an optional selector. */
  useStatus(scopeId: string): MirelStatus
  useStatus<Selected>(scopeId: string, selector: (status: MirelStatus) => Selected): Selected
  /** Subscribes to whether `scopeId` has synchronized its authoritative Snapshot (`phase === 'ready'`). */
  useReady(scopeId: string): boolean
  /** Subscribes to the latest synchronization error for `scopeId`, if any. */
  useError(scopeId: string): MirelError | undefined
  /** Underlying framework-agnostic {@link RendererScopedStore} pool. */
  readonly store: RendererScopedStore<State, Actions, Name>
}

const UNSET = Symbol('mirel.shallow.unset')

/**
 * Wraps a selector to preserve the previous reference when the selected value is shallowly equal,
 * avoiding unnecessary React re-renders when selecting derived tuples or plain objects.
 */
export function useShallow<State, Selected>(
  selector: (state: State) => Selected,
): (state: State) => Selected {
  const prev = useRef<Selected | typeof UNSET>(UNSET)
  return (state: State): Selected => {
    const next = selector(state)
    if (prev.current !== UNSET && shallowEqual(prev.current, next)) {
      return prev.current
    }
    prev.current = next
    return next
  }
}

/**
 * Creates a read-only React store hook synchronized with a Main store.
 *
 * ```ts
 * import type { CounterStore } from '../../main/stores/counter'
 * import { createStore } from '@sovea/mirel/react'
 *
 * export const useCounter = createStore<CounterStore>('counter', {
 *   initialState: { count: 0 },
 * })
 * ```
 */
export function createStore<Store extends StoreLike>(
  name: StoreName<Store>,
  options: CreateRendererStoreOptionsWithInitial<StoreState<Store>>,
): ReactStore<StoreState<Store>, StoreActions<Store>, StoreName<Store>>
export function createStore<Store extends StoreLike>(
  name: StoreName<Store>,
  options?: CreateRendererStoreOptionsWithoutInitial,
): ReactStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>>
export function createStore<Store extends StoreLike>(
  name: StoreName<Store>,
  options?: CreateRendererStoreOptions<StoreState<Store>>,
):
  | ReactStore<StoreState<Store>, StoreActions<Store>, StoreName<Store>>
  | ReactStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>> {
  const rendererStore = createRendererStore<Store>(name, options as never) as RendererStore<
    StoreState<Store> | undefined,
    StoreActions<Store>,
    StoreName<Store>
  >
  return wrapRendererStore(rendererStore)
}

/**
 * Creates a read-only React hook for a Main scoped store.
 *
 * ```ts
 * import type { DocumentStore } from '../../main/stores/document'
 * import { createScopedStore } from '@sovea/mirel/react'
 *
 * export const useDocument = createScopedStore<DocumentStore>('document', {
 *   initialState: (id) => ({ id, title: '', content: '' }),
 *   idleReleaseMs: 30_000,
 * })
 * ```
 */
export function createScopedStore<Store extends ScopedStoreLike>(
  name: ScopedStoreName<Store>,
  options: CreateRendererScopedStoreOptionsWithInitial<ScopedStoreState<Store>>,
): ReactScopedStore<ScopedStoreState<Store>, ScopedStoreActions<Store>, ScopedStoreName<Store>>
export function createScopedStore<Store extends ScopedStoreLike>(
  name: ScopedStoreName<Store>,
  options?: CreateRendererScopedStoreOptionsWithoutInitial,
): ReactScopedStore<ScopedStoreState<Store> | undefined, ScopedStoreActions<Store>, ScopedStoreName<Store>>
export function createScopedStore<Store extends ScopedStoreLike>(
  name: ScopedStoreName<Store>,
  options?: CreateRendererScopedStoreOptions<ScopedStoreState<Store>>,
):
  | ReactScopedStore<ScopedStoreState<Store>, ScopedStoreActions<Store>, ScopedStoreName<Store>>
  | ReactScopedStore<ScopedStoreState<Store> | undefined, ScopedStoreActions<Store>, ScopedStoreName<Store>> {
  const scopedStore = createRendererScopedStore<Store>(name, options as never) as RendererScopedStore<
    ScopedStoreState<Store> | undefined,
    ScopedStoreActions<Store>,
    ScopedStoreName<Store>
  >

  const boundScopes = new Map<
    string,
    ReactStore<
      ScopedStoreState<Store> | undefined,
      ScopedStoreActions<Store>,
      `${ScopedStoreName<Store>}:${string}`
    >
  >()

  onScopedMirrorReleased(scopedStore as RendererScopedStore, (scopeId) => {
    boundScopes.delete(scopeId)
  })

  function useScopedStore<Selected = ScopedStoreState<Store> | undefined>(
    scopeId: string,
    selector: (state: ScopedStoreState<Store> | undefined) => Selected = identity as (
      state: ScopedStoreState<Store> | undefined,
    ) => Selected,
  ): Selected {
    const mirror = scopedStore.get(scopeId)
    return useStoreSelection(mirror.store, selector)
  }

  function useStatus<Selected = MirelStatus>(
    scopeId: string,
    selector: (status: MirelStatus) => Selected = identity as (status: MirelStatus) => Selected,
  ): Selected {
    const mirror = scopedStore.get(scopeId)
    return useStoreSelection(mirror.statusStore, selector)
  }

  function useReady(scopeId: string): boolean {
    return useStatus(scopeId, selectReady)
  }

  function useError(scopeId: string): MirelError | undefined {
    return useStatus(scopeId, selectError)
  }

  function scope(
    scopeId: string,
  ): ReactStore<
    ScopedStoreState<Store> | undefined,
    ScopedStoreActions<Store>,
    `${ScopedStoreName<Store>}:${string}`
  > {
    const mirror = scopedStore.get(scopeId)
    const cached = boundScopes.get(scopeId)
    if (cached && cached.store === mirror) return cached
    const wrapped = wrapRendererStore(mirror)
    boundScopes.set(scopeId, wrapped)
    return wrapped
  }

  const hook = Object.assign(useScopedStore, {
    version: scopedStore.version,
    scope,
    actions: (scopeId: string) => scopedStore.get(scopeId).actions,
    invoke: <ActionName extends keyof ScopedStoreActions<Store> & string>(
      scopeId: string,
      actionName: ActionName,
      args: ActionArgs<ScopedStoreActions<Store>[ActionName]>,
      invokeOptions?: ClientInvokeOptions,
    ) => scopedStore.get(scopeId).invoke(actionName, args, invokeOptions),
    getState: (scopeId: string) => scopedStore.get(scopeId).getState(),
    getStatus: (scopeId: string) => scopedStore.get(scopeId).getStatus(),
    subscribe: (
      scopeId: string,
      listener: (
        state: ScopedStoreState<Store> | undefined,
        previousState: ScopedStoreState<Store> | undefined,
      ) => void,
    ) => scopedStore.get(scopeId).subscribe(listener),
    subscribeStatus: (
      scopeId: string,
      listener: (status: MirelStatus, previousStatus: MirelStatus) => void,
    ) => scopedStore.get(scopeId).subscribeStatus(listener),
    ready: (scopeId: string) => scopedStore.get(scopeId).ready(),
    resync: (scopeId: string) => scopedStore.get(scopeId).resync(),
    has: (scopeId: string) => scopedStore.has(scopeId),
    release: (scopeId: string) => scopedStore.release(scopeId),
    keys: () => scopedStore.keys(),
    dispose: () => scopedStore.dispose(),
    useStatus,
    useReady,
    useError,
    store: scopedStore,
  })
  Object.defineProperty(hook, 'name', { value: scopedStore.name, configurable: true })
  return hook as ReactScopedStore<
    ScopedStoreState<Store> | undefined,
    ScopedStoreActions<Store>,
    ScopedStoreName<Store>
  >
}

function wrapRendererStore<State, Actions extends ActionMap, Name extends string>(
  rendererStore: RendererStore<State, Actions, Name>,
): ReactStore<State, Actions, Name> {
  function useBoundStore<Selected = State>(
    selector: (state: State) => Selected = identity as (state: State) => Selected,
  ): Selected {
    return useStoreSelection(rendererStore.store, selector)
  }

  function useStatus<Selected = MirelStatus>(
    selector: (status: MirelStatus) => Selected = identity as (status: MirelStatus) => Selected,
  ): Selected {
    return useStoreSelection(rendererStore.statusStore, selector)
  }

  function useReady(): boolean {
    return useStatus(selectReady)
  }

  function useError(): MirelError | undefined {
    return useStatus(selectError)
  }

  const hook = Object.assign(useBoundStore, {
    version: rendererStore.version,
    actions: rendererStore.actions,
    invoke: rendererStore.invoke,
    getState: rendererStore.getState,
    getStatus: rendererStore.getStatus,
    subscribe: rendererStore.subscribe,
    subscribeStatus: rendererStore.subscribeStatus,
    ready: rendererStore.ready,
    resync: rendererStore.resync,
    dispose: rendererStore.dispose,
    useStatus,
    useReady,
    useError,
    store: rendererStore,
  })
  Object.defineProperty(hook, 'name', { value: rendererStore.name, configurable: true })
  return hook as ReactStore<State, Actions, Name>
}

function useStoreSelection<State, Selected>(
  store: ReadonlyStoreFacade<State>,
  selector: (state: State) => Selected,
): Selected {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getInitialState()),
  )
}

function selectReady(status: MirelStatus): boolean {
  return status.phase === 'ready'
}

function selectError(status: MirelStatus): MirelError | undefined {
  return status.error
}

function identity<Value>(value: Value): Value {
  return value
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags
  }
  if (
    a instanceof ArrayBuffer ||
    b instanceof ArrayBuffer ||
    ArrayBuffer.isView(a) ||
    ArrayBuffer.isView(b)
  ) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false
    }
    return true
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false
    for (const [key, value] of a) {
      if (!b.has(key) || !Object.is(value, b.get(key))) return false
    }
    return true
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false
    for (const value of a) {
      if (!b.has(value)) return false
    }
    return true
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false

  const keysA = Object.keys(a as Record<string, unknown>)
  const keysB = Object.keys(b as Record<string, unknown>)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    ) {
      return false
    }
  }
  return true
}

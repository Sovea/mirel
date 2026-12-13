import { type Patch, create, unsafe } from 'mutative'
import {
  type MutativePatchLike,
  applyWireChanges,
  compilePartialWireChanges,
  compileWireChanges,
} from '../internal/changes'
import { MirelError } from '../internal/errors'
import type { Commit } from '../internal/protocol'
import {
  type SyncPrimitive,
  type TypedArrayValue,
  type ValidSyncState,
  assertSyncValue,
  cloneSyncTree,
  isPlainObject,
} from '../internal/sync-value'
import {
  type ActionArgs,
  type ActionMap,
  type ActionResult,
  type BoundActions,
  type StoreTypeInfo,
  assertStoreName,
  normalizeVersion,
} from '../internal/types'
import { type ActionSource, currentAction, runWithActionContext } from './action-context'
import { type CommitBatchingStrategy, type ResolvedBatchingPolicy, resolveBatchingPolicy } from './batching'
import { notifyDefaultStoreCreated, notifyDefaultStoreDisposed } from './default-registry'
import { throwIfAborted } from './requests'
import { ScalarDraftGuard } from './scalar-draft'

/**
 * Mutable draft view passed into synchronous `set((draft) => ...)` recipes.
 * Atomic values (`Date`, `RegExp`, `ArrayBuffer`, `DataView`, `TypedArray`) are replacement-only.
 */
export type StoreDraft<Value> = Value extends
  | SyncPrimitive
  | Date
  | RegExp
  | ArrayBuffer
  | DataView
  | TypedArrayValue
  ? Value
  : Value extends ReadonlyMap<infer Key, infer MapValue>
    ? Map<Key, StoreDraft<MapValue>>
    : Value extends ReadonlySet<infer Member>
      ? Set<Member>
      : Value extends readonly (infer Member)[]
        ? StoreDraft<Member>[]
        : Value extends object
          ? { -readonly [Key in keyof Value]: StoreDraft<Value[Key]> }
          : Value

/**
 * Shallow partial state patch accepted by `set({ field: value })`.
 */
export type StatePartial<State extends object> = {
  readonly [Key in keyof State]?: State[Key]
}

/**
 * Dual-mode state updater passed to Main actions and exposed as `store.set`:
 * accepts either a shallow partial object or a synchronous Mutative draft recipe.
 */
export type MainStoreSet<State extends object> = {
  (partial: StatePartial<State>): number
  (recipe: (draft: StoreDraft<State>) => void): number
}

/**
 * Options for direct Main-side `store.invoke()` calls.
 */
export interface InvokeOptions {
  readonly signal?: AbortSignal
  readonly source?: ActionSource
  readonly commandId?: string
}

/**
 * Configuration for {@link createStore} in the Main process.
 */
export interface CreateStoreOptions<State extends object, Actions extends ActionMap = Record<never, never>> {
  /** Initial serializable state for the store (validated at compile time and runtime). */
  readonly state: State & ValidSyncState<State>
  /** Optional action factory `(set, get) => ({ ... })`. Action names form Main's runtime allowlist. */
  readonly actions?: (set: MainStoreSet<State>, get: () => State) => Actions
  /** Optional schema version checked across Main/Renderer boundaries. Defaults to `1`. */
  readonly version?: number
  /**
   * Optional per-store outbound commit batching override.
   * Overrides the runtime's default `batching` policy unless `runtime.register(store, { batching })` specifies one.
   */
  readonly batching?: CommitBatchingStrategy
  /**
   * Automatically registers this store with the default Main runtime (lazy in Electron Main).
   * Set to `false` when managing registration manually via `createRuntime()`. Defaults to `true`.
   */
  readonly autoRegister?: boolean
  /** Called if a state or internal commit listener throws during commit notification. */
  readonly onListenerError?: (error: unknown) => void
}

type StateListener<State> = (state: State, previousState: State) => void
type CommitListener = (commit: Commit) => void

interface StoreInternal {
  readonly hostEpoch: string
  readonly batching?: ResolvedBatchingPolicy
  readonly commitListeners: Set<CommitListener>
  readonly invokeValidated: (
    actionName: string,
    args: readonly unknown[],
    options?: InvokeOptions,
  ) => Promise<unknown>
}

const storeInternals = new WeakMap<object, StoreInternal>()

/**
 * Authoritative Main-process owner of a singleton store.
 * Every changed synchronous `set()` produces one atomic Commit with `revision = baseRevision + 1`.
 */
export class MainStore<
  Name extends string = string,
  // biome-ignore lint/suspicious/noExplicitAny: allows heterogeneous MainStore collections while preserving exact generic types on createStore()
  State extends object = any,
  // biome-ignore lint/suspicious/noExplicitAny: allows heterogeneous MainStore collections while preserving exact generic types on createStore()
  Actions extends ActionMap = any,
> {
  readonly name: Name
  readonly version: number
  readonly actions: BoundActions<Actions>
  readonly '~mirel'?: StoreTypeInfo<Name, State, Actions>

  #handlers: Actions
  #state: State
  #stateListeners = new Set<StateListener<State>>()
  #onListenerError?: (error: unknown) => void
  #revision = 0
  readonly #wideRoot: boolean
  #updating = false
  #disposed = false
  #autoRegistered: boolean

  constructor(
    name: Name,
    options: CreateStoreOptions<State, Actions>,
    internalOptions?: { readonly allowScopedName?: boolean },
  ) {
    if (!internalOptions?.allowScopedName) {
      assertStoreName(name)
    }
    if (!options || typeof options !== 'object') {
      throw new MirelError('INVALID_CONTRACT', 'createStore() requires an options object with `state`.')
    }
    const version = normalizeVersion(options.version)
    const batching = options.batching !== undefined ? resolveBatchingPolicy(options.batching) : undefined
    const clonedInitial = cloneSyncTree(options.state, `${name}.state`)
    if (!isPlainObject(clonedInitial)) {
      throw new MirelError('INVALID_CONTRACT', 'state must be a plain object.')
    }

    this.name = name
    this.version = version
    this.#state = clonedInitial as State
    // Check width once. On small roots replay is cheaper than tracking draft access.
    this.#wideRoot = Object.keys(clonedInitial).length >= 64
    this.#onListenerError = options.onListenerError
    this.#autoRegistered = options.autoRegister ?? true

    const actionHandlers = options.actions ? options.actions(this.set, this.getState) : ({} as Actions)
    assertActionHandlers(name, actionHandlers)
    this.#handlers = actionHandlers

    storeInternals.set(this, {
      hostEpoch: createId(),
      ...(batching ? { batching } : {}),
      commitListeners: new Set(),
      invokeValidated: (actionName, args, invokeOptions) =>
        this.#invokeInternal(
          actionName as keyof Actions & string,
          args as ActionArgs<Actions[keyof Actions & string]>,
          invokeOptions ?? {},
          false,
        ),
    })

    this.actions = this.#createBoundActions()

    if (this.#autoRegistered) {
      notifyDefaultStoreCreated(this)
    }
  }

  /** Monotonically increasing revision counter starting at 0. */
  get revision(): number {
    return this.#revision
  }

  /** Whether this store has been permanently disposed. */
  get disposed(): boolean {
    return this.#disposed
  }

  /** Returns the current immutable authoritative state. */
  getState = (): State => {
    this.#assertActive()
    return this.#state
  }

  /** Subscribes to Main-side state transitions. Returns an unsubscribe function. */
  subscribe = (listener: StateListener<State>): (() => void) => {
    this.#assertActive()
    this.#stateListeners.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.#stateListeners.delete(listener)
    }
  }

  /**
   * Applies a synchronous update—either a shallow partial object (`set({ count: 1 })`)
   * or a Mutative draft recipe (`set((draft) => { draft.items.push(x) })`)—and returns the resulting revision.
   */
  set: MainStoreSet<State> = ((
    updater: StatePartial<State> | ((draft: StoreDraft<State>) => void),
  ): number => {
    return this.#update(updater)
  }) as MainStoreSet<State>

  /** Invokes a declared action handler with validated SyncValue arguments and result. */
  invoke = <ActionName extends keyof Actions & string>(
    actionName: ActionName,
    args: ActionArgs<Actions[ActionName]>,
    options: InvokeOptions = {},
  ): Promise<ActionResult<Actions[ActionName]>> => {
    return this.#invokeInternal(actionName, args, options, true)
  }

  #invokeInternal = async <ActionName extends keyof Actions & string>(
    actionName: ActionName,
    args: ActionArgs<Actions[ActionName]>,
    options: InvokeOptions,
    validateArgs: boolean,
  ): Promise<ActionResult<Actions[ActionName]>> => {
    this.#assertActive()
    if (!Object.prototype.hasOwnProperty.call(this.#handlers, actionName)) {
      throw new MirelError('ACTION_NOT_FOUND', `Unknown action "${actionName}" on store "${this.name}".`)
    }
    if (validateArgs) {
      assertSyncValue(args, { label: `${this.name}.${actionName}.args` })
    }

    const handler = this.#handlers[actionName] as unknown as (...handlerArgs: readonly unknown[]) => unknown
    const signal = options.signal ?? new AbortController().signal
    const source = options.source ?? { kind: 'main' as const }

    if (signal.aborted) {
      throw new MirelError('ABORTED', `Action "${actionName}" was aborted before it started.`)
    }

    const result = await runWithActionContext(signal, source, options.commandId, () => handler(...args))
    return cloneSyncTree(result, `${this.name}.${actionName}.result`) as ActionResult<Actions[ActionName]>
  }

  /** Permanently disposes this store, unregisters it from the default runtime, and clears all listeners. */
  dispose(): void {
    if (this.#disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Store "${this.name}" is already disposed.`)
    }
    this.#disposed = true
    this.#stateListeners.clear()
    getInternal(this).commitListeners.clear()
    if (this.#autoRegistered) {
      notifyDefaultStoreDisposed(this)
    }
  }

  #createBoundActions(): BoundActions<Actions> {
    const bound: Record<string, (...args: readonly unknown[]) => Promise<unknown>> = {}
    for (const actionName of Object.keys(this.#handlers)) {
      bound[actionName] = (...args: readonly unknown[]) =>
        this.invoke(actionName as keyof Actions & string, args as never)
    }
    return Object.freeze(bound) as BoundActions<Actions>
  }

  #update(updater: StatePartial<State> | ((draft: StoreDraft<State>) => void)): number {
    this.#assertActive()
    if (this.#updating) {
      throw new MirelError('INVALID_RECIPE', 'A set() recipe cannot update its own store recursively.')
    }
    const action = currentAction()
    if (action) throwIfAborted(action.publicContext.signal)
    const previousState = this.#state
    let result: { nextState: State; changes: Commit['changes'] } | undefined
    this.#updating = true
    try {
      result = this.#prepareUpdate(previousState, updater)
    } finally {
      // A commit listener may start a new update after publication.
      this.#updating = false
    }
    if (!result) return this.#revision
    this.#assertActive()
    if (action) throwIfAborted(action.publicContext.signal)
    return this.#commit(previousState, result.nextState, result.changes, action?.commandId)
  }

  #prepareUpdate(previousState: State, updater: StatePartial<State> | ((draft: StoreDraft<State>) => void)) {
    if (typeof updater !== 'function') {
      return compilePartialWireChanges(previousState, updater as Record<string, unknown>)
    }

    let draftResult: State
    let patches: Patch<{ pathAsArray: true; arrayLengthAssignment: false }>[]
    const guard = this.#wideRoot ? new ScalarDraftGuard(previousState) : undefined
    let revoke: (() => void) | undefined

    try {
      const [draft, finalize] = create(previousState, {
        strict: true,
        enablePatches: { pathAsArray: true, arrayLengthAssignment: false },
        enableAutoFreeze: false,
      })
      const guarded = guard && Proxy.revocable(draft, guard)
      revoke = guarded?.revoke
      const recipeResult: unknown = updater((guarded?.proxy ?? draft) as unknown as StoreDraft<State>)
      if (isThenable(recipeResult)) {
        void Promise.resolve(recipeResult).catch(() => {})
        throw new MirelError('INVALID_RECIPE', 'set() recipes must be synchronous.')
      }
      if (recipeResult !== undefined) {
        throw new MirelError('INVALID_RECIPE', 'set() recipes must not return replacement values.')
      }
      // Run finalize() under unsafe() so Mutative's array patch generation can clone
      // moved elements containing atomic SyncValues without relaxing strict mode during user code.
      const produced = unsafe(() => finalize())
      draftResult = produced[0] as State
      patches = produced[1] as Patch<{ pathAsArray: true; arrayLengthAssignment: false }>[]
    } catch (error) {
      if (error instanceof MirelError) throw error
      if (isAtomicDraftAccessError(error)) {
        throw new MirelError(
          'INVALID_RECIPE',
          'Atomic values (Date, RegExp, ArrayBuffer, DataView, TypedArray) are replacement-only inside set(draft => ...). Read from get() or pass a replacement via set({ ... }).',
          undefined,
          { cause: error },
        )
      }
      throw new MirelError('INVALID_RECIPE', 'set() recipe failed.', undefined, { cause: error })
    } finally {
      // A saved proxy must not keep the original state alive through its guard.
      revoke?.()
    }

    if (patches.length === 0) return

    const compiled = compileWireChanges(
      previousState,
      draftResult,
      patches as unknown as readonly MutativePatchLike[],
    )
    if (compiled.changes.length === 0) return

    const change = compiled.changes[0]
    const reuse =
      guard?.eligible &&
      compiled.changes.length === 1 &&
      ((change.kind === 'prop' && change.op === 'set') ||
        (change.kind === 'string' && change.op === 'append')) &&
      change.path.length === 1 &&
      !compiled.hasNonPrimitiveValues &&
      Object.getPrototypeOf(draftResult) === Object.prototype
    // A delete/reinsert can disappear from the patch list. Default to Mirror order.
    const nextState = reuse ? draftResult : applyWireChanges(previousState, compiled.changes, false)
    return { nextState, changes: compiled.changes }
  }

  #commit(
    previousState: State,
    nextState: State,
    changes: readonly import('../internal/changes').WireChange[],
    commandId?: string,
  ): number {
    const baseRevision = this.#revision
    const revision = baseRevision + 1
    const commit: Commit =
      commandId === undefined
        ? { baseRevision, revision, changes }
        : { baseRevision, revision, commandId, changes }

    this.#state = nextState
    this.#revision = revision

    for (const listener of getInternal(this).commitListeners) {
      try {
        listener(commit)
      } catch (error) {
        this.#reportListenerError(error)
      }
    }
    for (const listener of [...this.#stateListeners]) {
      try {
        listener(nextState, previousState)
      } catch (error) {
        this.#reportListenerError(error)
      }
    }

    return revision
  }

  #reportListenerError(error: unknown): void {
    try {
      this.#onListenerError?.(error)
    } catch {
      /* A diagnostic callback must not interrupt sibling listeners. */
    }
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new MirelError('ALREADY_DISPOSED', `Store "${this.name}" has been disposed.`)
    }
  }
}

/**
 * Creates an authoritative singleton store in the Main process.
 *
 * ```ts
 * export const counterStore = createStore('counter', {
 *   state: { count: 0 },
 *   actions: (set, get) => ({
 *     increment(amount = 1) {
 *       set({ count: get().count + amount })
 *       return get().count
 *     },
 *   }),
 * })
 * export type CounterStore = typeof counterStore
 * ```
 */
export function createStore<
  const Name extends string,
  State extends object,
  Actions extends ActionMap = Record<never, never>,
>(name: Name, options: CreateStoreOptions<State, Actions>): MainStore<Name, State, Actions> {
  return new MainStore(name, options)
}

export function isMainStore(value: unknown): value is MainStore {
  return typeof value === 'object' && value !== null && storeInternals.has(value as MainStore)
}

export function getHostEpoch(store: MainStore): string {
  return getInternal(store).hostEpoch
}

export function getStoreBatching(store: MainStore): ResolvedBatchingPolicy | undefined {
  return getInternal(store).batching
}

export function subscribeHostCommits(store: MainStore, listener: CommitListener): () => void {
  if (store.disposed) {
    throw new MirelError('ALREADY_DISPOSED', `Store "${store.name}" has been disposed.`)
  }
  const listeners = getInternal(store).commitListeners
  listeners.add(listener)
  let active = true
  return () => {
    if (!active) return
    active = false
    listeners.delete(listener)
  }
}

export function invokeHostAction(
  store: MainStore,
  actionName: string,
  args: readonly unknown[],
  options?: InvokeOptions,
): Promise<unknown> {
  return getInternal(store).invokeValidated(actionName, args, options)
}

const ACTION_NAME_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,127}$/
const RESERVED_ACTION_NAMES = new Set(['__proto__', 'prototype', 'constructor', 'then'])

function assertActionHandlers(storeName: string, handlers: unknown): void {
  if (!isPlainObject(handlers)) {
    throw new MirelError('INVALID_ACTION', `actions() for "${storeName}" must return a plain object.`)
  }
  for (const [name, fn] of Object.entries(handlers)) {
    if (!ACTION_NAME_RE.test(name) || RESERVED_ACTION_NAMES.has(name)) {
      throw new MirelError('INVALID_ACTION', `Invalid action name "${name}" on "${storeName}".`)
    }
    if (typeof fn !== 'function') {
      throw new MirelError('INVALID_ACTION', `Action "${name}" on "${storeName}" must be a function.`)
    }
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
    ? typeof (value as PromiseLike<unknown>).then === 'function'
    : false
}

function createId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  )
}

const MINIFIED_ATOMIC_ACCESS_ERROR_RE = /Minified Mutative error #8\b/

function isAtomicDraftAccessError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('Strict mode: Mutable data cannot be accessed directly') ||
      MINIFIED_ATOMIC_ACCESS_ERROR_RE.test(error.message))
  )
}

function getInternal(store: MainStore): StoreInternal {
  const internal = storeInternals.get(store)
  if (!internal) {
    throw new MirelError('INVALID_CONTRACT', 'Expected a store created by createStore().')
  }
  return internal
}

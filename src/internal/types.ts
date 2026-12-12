import { MirelError } from './errors'

const STORE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/
const SCOPE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/

/**
 * Constraint for Main-process action handler maps.
 */
export type ActionMap = Record<string, (...args: never[]) => unknown>

/**
 * Extracts the parameter tuple of an action handler.
 */
export type ActionArgs<Fn> = Fn extends (...args: infer Args) => unknown ? Args : never

/**
 * Extracts the awaited return type of an action handler.
 */
export type ActionResult<Fn> = Fn extends (...args: never[]) => infer Result ? Awaited<Result> : never

/**
 * Async callable action surface exposed on both Main and Renderer stores.
 */
export type BoundActions<Actions extends ActionMap> = {
  readonly [Name in keyof Actions]: (
    ...args: ActionArgs<Actions[Name]>
  ) => Promise<ActionResult<Actions[Name]>>
}

/**
 * Phantom type carrier attached to Main stores so Renderer code can extract
 * full state, action, and store-name types via `import type` with zero runtime coupling.
 */
export interface StoreTypeInfo<
  Name extends string = string,
  State extends object = object,
  Actions extends ActionMap = Record<never, never>,
> {
  readonly kind: 'store'
  readonly name: Name
  readonly state: State
  readonly actions: Actions
}

/**
 * Phantom type carrier attached to Main scoped stores.
 */
export interface ScopedStoreTypeInfo<
  Name extends string = string,
  State extends object = object,
  Actions extends ActionMap = Record<never, never>,
> {
  readonly kind: 'scoped'
  readonly name: Name
  readonly state: State
  readonly actions: Actions
}

/**
 * Structural type matching any Main singleton store (for `import type` consumption).
 */
export interface StoreLike<
  Name extends string = string,
  State extends object = object,
  Actions extends ActionMap = Record<never, never>,
> {
  readonly name: Name
  readonly '~mirel'?: StoreTypeInfo<Name, State, Actions>
}

/**
 * Structural type matching any Main scoped store (for `import type` consumption).
 */
export interface ScopedStoreLike<
  Name extends string = string,
  State extends object = object,
  Actions extends ActionMap = Record<never, never>,
> {
  readonly name: Name
  readonly '~mirel'?: ScopedStoreTypeInfo<Name, State, Actions>
}

/**
 * Extracts the store name literal from a Main store type.
 */
export type StoreName<Store> = Store extends {
  readonly '~mirel'?: StoreTypeInfo<infer Name, object, ActionMap>
}
  ? Name
  : string

/**
 * Extracts the state type from a Main store type.
 */
export type StoreState<Store> = Store extends {
  readonly '~mirel'?: StoreTypeInfo<string, infer State, ActionMap>
}
  ? State
  : never

/**
 * Extracts the action handler map type from a Main store type.
 */
export type StoreActions<Store> = Store extends {
  readonly '~mirel'?: StoreTypeInfo<string, object, infer Actions>
}
  ? Actions
  : Record<never, never>

/**
 * Extracts the scope name literal from a Main scoped store type.
 */
export type ScopedStoreName<Store> = Store extends {
  readonly '~mirel'?: ScopedStoreTypeInfo<infer Name, object, ActionMap>
}
  ? Name
  : string

/**
 * Extracts the per-instance state type from a Main scoped store type.
 */
export type ScopedStoreState<Store> = Store extends {
  readonly '~mirel'?: ScopedStoreTypeInfo<string, infer State, ActionMap>
}
  ? State
  : never

/**
 * Extracts the per-instance action map type from a Main scoped store type.
 */
export type ScopedStoreActions<Store> = Store extends {
  readonly '~mirel'?: ScopedStoreTypeInfo<string, object, infer Actions>
}
  ? Actions
  : Record<never, never>

/**
 * Opaque public handle representing a frozen preload bridge created by `createBridge()`.
 * Keeps wire protocol types strictly package-private.
 */
export interface MirelBridge {
  readonly '~mirelBridge'?: true
}

export function assertStoreName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !STORE_NAME_RE.test(name)) {
    throw new MirelError(
      'INVALID_CONTRACT',
      'Store name must start with a letter and contain at most 128 letters, digits, dots, underscores, or hyphens.',
    )
  }
}

export function isValidScopeId(scopeId: unknown): scopeId is string {
  return typeof scopeId === 'string' && SCOPE_ID_RE.test(scopeId)
}

export function assertScopeId(scopeId: unknown): asserts scopeId is string {
  if (!isValidScopeId(scopeId)) {
    throw new MirelError(
      'INVALID_CONTRACT',
      'scopeId must be a non-empty string of 1..128 letters, digits, dots, underscores, or hyphens.',
    )
  }
}

export function normalizeVersion(version: number | undefined): number {
  const value = version ?? 1
  if (!Number.isInteger(value) || value < 1) {
    throw new MirelError('INVALID_CONTRACT', 'Store version must be a positive integer.')
  }
  return value
}

export function formatScopedStoreName(scopeName: string, scopeId: string): string {
  assertStoreName(scopeName)
  assertScopeId(scopeId)
  return `${scopeName}:${scopeId}`
}

export function parseScopedStoreName(scopeName: string, storeName: string): string | undefined {
  const prefix = `${scopeName}:`
  if (typeof storeName !== 'string' || !storeName.startsWith(prefix)) return undefined
  const scopeId = storeName.slice(prefix.length)
  return isValidScopeId(scopeId) ? scopeId : undefined
}

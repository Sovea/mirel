export interface DefaultStoreRegistrationTarget {
  readonly name: string
  readonly disposed: boolean
}

type AutoRegisterHook = (store: DefaultStoreRegistrationTarget) => void
type AutoDisposeHook = (store: DefaultStoreRegistrationTarget) => void

let onStoreCreated: AutoRegisterHook | undefined
let onStoreDisposed: AutoDisposeHook | undefined

export function bindDefaultRegistryHooks(hooks: {
  readonly onStoreCreated: AutoRegisterHook
  readonly onStoreDisposed: AutoDisposeHook
}): void {
  onStoreCreated = hooks.onStoreCreated
  onStoreDisposed = hooks.onStoreDisposed
}

export function notifyDefaultStoreCreated(store: DefaultStoreRegistrationTarget): void {
  onStoreCreated?.(store)
}

export function notifyDefaultStoreDisposed(store: DefaultStoreRegistrationTarget): void {
  onStoreDisposed?.(store)
}

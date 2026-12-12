import { isSyncPrimitive } from '../internal/sync-value'

/**
 * Reuse a wide root only for scalar updates to existing fields. Final patches
 * cannot reveal an earlier delete or a discarded object that captured the draft.
 */
export class ScalarDraftGuard implements ProxyHandler<object> {
  eligible = true

  // Until a key is added or deleted the original root has the same own keys.
  constructor(private readonly original: object) {}

  get(target: object, key: string | symbol) {
    // An inherited getter can change the inner draft even if it returns a primitive or throws.
    if (this.eligible && (typeof key !== 'string' || !Object.hasOwn(this.original, key))) {
      this.eligible = false
    }
    const value = Reflect.get(target, key)
    if (!isSyncPrimitive(value)) this.eligible = false
    return value
  }

  set(target: object, key: string | symbol, value: unknown) {
    if (
      this.eligible &&
      (typeof key !== 'string' || !isSyncPrimitive(value) || !Object.hasOwn(this.original, key))
    ) {
      this.eligible = false
    }
    return Reflect.set(target, key, value)
  }

  deleteProperty(target: object, key: string | symbol) {
    this.eligible = false
    return Reflect.deleteProperty(target, key)
  }

  getOwnPropertyDescriptor(target: object, key: string | symbol) {
    this.eligible = false
    return Reflect.getOwnPropertyDescriptor(target, key)
  }
}

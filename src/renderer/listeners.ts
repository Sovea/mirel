/** Keep a stable delivery order across callbacks. Rebuild only when membership changes. */
export class Listeners<T> extends Set<T> {
  #snapshot?: readonly T[]

  get snapshot(): readonly T[] {
    this.#snapshot ??= [...this]
    return this.#snapshot
  }

  override add(value: T) {
    this.#snapshot = undefined
    return super.add(value)
  }

  override delete(value: T) {
    this.#snapshot = undefined
    return super.delete(value)
  }

  override clear() {
    this.#snapshot = undefined
    super.clear()
  }
}

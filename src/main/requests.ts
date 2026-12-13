import { MirelError } from '../internal/errors'
import type { RendererRequest } from '../internal/protocol'

export function operationKey(sender: number, store: string, id: string): string {
  return JSON.stringify([sender, store, id])
}

interface Attempt {
  readonly controller: AbortController
  readonly store: string
}

/** A cancellation targets the operation present on arrival, even if authorization resolves later. */
export class Requests {
  #bySender = new Map<number, Set<Attempt>>()
  #commands = new Map<string, Attempt>()
  #streams = new Map<string, Attempt>()

  begin(sender: number, request: RendererRequest) {
    const { store } = request
    const attempt = { store, controller: new AbortController() }
    const command = 'commandId' in request
    const key = operationKey(sender, store, command ? request.commandId : request.subscriptionId)
    const index = command ? this.#commands : this.#streams
    const previous = index.get(key)
    if (request.type === 'ACTION' && previous) {
      throw new MirelError('INVALID_MESSAGE', 'Duplicate active command.')
    }

    let group = this.#bySender.get(sender)
    if (!group) {
      group = new Set()
      this.#bySender.set(sender, group)
    }
    group.add(attempt)
    if (request.type === 'ACTION' || request.type === 'SUBSCRIBE' || request.type === 'RESYNC') {
      index.set(key, attempt)
      previous?.controller.abort()
    }
    return {
      key,
      signal: attempt.controller.signal,
      pendingStream: previous?.controller.signal,
      cancelPrevious: () => previous?.controller.abort(),
      finish: () => {
        group.delete(attempt)
        if (!group.size) this.#bySender.delete(sender)
        if (index.get(key) === attempt) index.delete(key)
      },
    }
  }

  hasSender(sender: number) {
    return this.#bySender.has(sender)
  }

  abortSender(sender: number) {
    for (const attempt of [...(this.#bySender.get(sender) ?? [])]) attempt.controller.abort()
  }

  abortAll(store?: string, scoped = false) {
    const pending = Array.from(this.#bySender.values(), (group) => [...group]).flat()
    for (const attempt of pending) {
      if (
        store === undefined ||
        attempt.store === store ||
        (scoped && attempt.store.startsWith(`${store}:`))
      ) {
        attempt.controller.abort()
      }
    }
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new MirelError('ABORTED', 'The request was aborted.')
}

/** Stop waiting even if the application callback ignores cancellation. */
export function guard<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new MirelError('ABORTED', 'The request was aborted.'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

import { type WireChange, applyWireChangeGroups } from '../internal/changes'
import { MirelError, deserializeError, isSerializedMirelError } from '../internal/errors'
import {
  type CommitsMessage,
  PROTOCOL_VERSION,
  type ResyncRequest,
  type SnapshotMessage,
  type StreamClosedMessage,
  type SubscribeRequest,
  type UnsubscribeRequest,
  envelope,
} from '../internal/protocol'
import { cloneSyncTree, isPlainObject } from '../internal/sync-value'
import { Listeners } from './listeners'
import type { MirelStatus, MirrorPhase } from './store'
import { type Transport, listenTransportForStore } from './transport'

type Observer = (mirror: Mirror) => void
const registry = new WeakMap<Transport, Map<string, Mirror>>()

/** Only demanded mirrors live in the registry. Individual stores own their fallback and actions. */
export function sharedMirror(transport: Transport, name: string, version: number): Mirror {
  let mirrors = registry.get(transport)
  if (!mirrors) {
    mirrors = new Map()
    registry.set(transport, mirrors)
  }
  const key = `${name}:${version}`
  let mirror = mirrors.get(key)
  if (!mirror) {
    mirror = new Mirror(transport, name, version, () => mirrors.delete(key))
    mirrors.set(key, mirror)
  }
  return mirror
}

export class Mirror {
  readonly #subscriptionId = createId()
  readonly #observers = new Listeners<Observer>()
  #listenDispose?: () => void
  #closed = false
  #streamId?: string
  #expectedRequestId?: string
  #pendingCommitMessages: CommitsMessage[] = []
  #resyncInFlight = false
  #revision = 0
  #phase: MirrorPhase = 'idle'
  #hostEpoch?: string
  #data?: object
  status: MirelStatus = { phase: 'idle', revision: 0 }

  constructor(
    readonly transport: Transport,
    readonly name: string,
    readonly version: number,
    private readonly forget: () => void,
  ) {}

  get hostEpoch() {
    return this.#hostEpoch
  }
  get state() {
    return this.#data
  }

  attach(observer: Observer) {
    this.#observers.add(observer)
    if (this.#phase === 'idle') this.#open()
    else observer(this)
  }

  detach(observer: Observer) {
    this.#observers.delete(observer)
    if (!this.#observers.size) this.#close()
  }

  #publish(phase: MirrorPhase, error?: MirelError) {
    this.#phase = phase
    const status: MirelStatus = error
      ? { phase, revision: this.#revision, error }
      : { phase, revision: this.#revision }
    this.status = status
    const observers = this.#observers.snapshot
    if (observers.length === 1) return observers[0](this)
    for (const observer of observers) {
      if (status !== this.status) break
      if (this.#observers.has(observer)) observer(this)
    }
  }

  #open(error?: MirelError) {
    if (this.#closed || this.#resyncInFlight) return
    const requestId = createId()
    const hostEpoch = this.#hostEpoch
    const streamId = this.#streamId
    this.#expectedRequestId = requestId
    this.#resyncInFlight = !!error
    this.#hostEpoch = undefined
    this.#streamId = undefined
    this.#pendingCommitMessages.length = 0
    this.#publish(error ? 'resyncing' : 'subscribing', error)
    if (this.#closed || this.#expectedRequestId !== requestId) return
    try {
      if (!this.#listenDispose) {
        const off = listenTransportForStore(this.transport, this.name, (message) =>
          this.#handleMessage(message),
        )
        if (this.#closed) {
          off()
          return
        }
        this.#listenDispose = off
      }
      if (!error) this.#publish('syncing')
      if (this.#closed || this.#expectedRequestId !== requestId) return
      const request: SubscribeRequest | ResyncRequest = {
        ...envelope(this.name, this.version),
        subscriptionId: this.#subscriptionId,
        requestId,
        ...(error ? { type: 'RESYNC', hostEpoch, streamId } : { type: 'SUBSCRIBE' }),
      }
      void this.transport.request(request).then(
        (result) => {
          if (this.#closed || this.#expectedRequestId !== requestId) return
          if (isRecord(result) && result.ok === true) return
          const failure =
            isRecord(result) && result.ok === false && isSerializedMirelError(result.error)
              ? deserializeError(result.error)
              : new MirelError('INVALID_MESSAGE', 'Invalid subscription response.')
          this.fail(failure)
        },
        (reason) => {
          if (this.#expectedRequestId === requestId) this.fail(toMirelError(reason, 'TRANSPORT_DISCONNECTED'))
        },
      )
    } catch (reason) {
      if (this.#expectedRequestId === requestId) this.fail(toMirelError(reason, 'TRANSPORT_DISCONNECTED'))
    }
  }

  resync(error: unknown = new MirelError('SYNC_FAILED', 'Resync requested.')) {
    this.#open(toMirelError(error, 'SYNC_FAILED'))
  }

  fail(error: MirelError, notifyMain = true) {
    if (this.#closed) return
    this.#close(notifyMain)
    this.#publish('stale', error)
    this.#observers.clear()
  }

  #close(notifyMain = true) {
    if (this.#closed) return
    this.#closed = true
    this.forget()
    this.#pendingCommitMessages.length = 0
    this.#expectedRequestId = undefined
    try {
      this.#listenDispose?.()
    } catch {
      /* A failed local detach must not prevent remote cleanup. */
    }
    if (notifyMain) void this.#unsubscribe()
  }

  async #unsubscribe() {
    try {
      await this.transport.request({
        type: 'UNSUBSCRIBE',
        ...envelope(this.name, this.version),
        subscriptionId: this.#subscriptionId,
        streamId: this.#streamId,
      } satisfies UnsubscribeRequest)
    } catch {
      // Lifecycle writes are best effort and never retried.
    }
  }
  #handleMessage(input: unknown): void {
    if (this.#closed || !isRecord(input)) return
    if (input.protocolVersion !== PROTOCOL_VERSION || input.store !== this.name) return
    if (input.type !== 'COMMITS' && input.subscriptionId !== this.#subscriptionId) return
    if (
      input.type === 'COMMITS' &&
      this.#streamId &&
      typeof input.streamId === 'string' &&
      input.streamId !== this.#streamId
    )
      return
    if (input.contractVersion !== this.version) {
      this.resync(new MirelError('CONTRACT_MISMATCH', `Store version mismatch for "${this.name}".`))
      return
    }
    if (input.type === 'SNAPSHOT') this.#handleSnapshot(input as unknown as SnapshotMessage)
    else if (input.type === 'COMMITS') this.#handleCommits(input as unknown as CommitsMessage)
    else if (input.type === 'STREAM_CLOSED') this.#handleStreamClosed(input as unknown as StreamClosedMessage)
  }

  #handleStreamClosed(message: StreamClosedMessage): void {
    if (this.#hostEpoch && message.hostEpoch && message.hostEpoch !== this.#hostEpoch) return
    if (this.#streamId && message.streamId && message.streamId !== this.#streamId) return
    const error = isSerializedMirelError(message.error)
      ? deserializeError(message.error)
      : new MirelError('TRANSPORT_DISCONNECTED', `Stream for "${this.name}" was closed by Main.`)
    this.fail(error, false)
  }

  #handleSnapshot(message: SnapshotMessage): void {
    if (this.#phase !== 'syncing' && this.#phase !== 'subscribing' && this.#phase !== 'resyncing') return
    if (message.requestId !== this.#expectedRequestId) return
    try {
      if (
        typeof message.hostEpoch !== 'string' ||
        typeof message.streamId !== 'string' ||
        !isRevision(message.revision)
      ) {
        throw new MirelError('INVALID_MESSAGE', 'Snapshot metadata is invalid.')
      }
      const clonedState = cloneSyncTree(message.state, `${this.name}.snapshot`)
      if (!isPlainObject(clonedState)) {
        throw new MirelError('INVALID_MESSAGE', 'Snapshot state must be a plain object.')
      }

      let nextState: object = clonedState
      let nextRevision = message.revision

      const buffered = this.#pendingCommitMessages.splice(0)
      for (const commits of buffered) {
        if (commits.hostEpoch !== message.hostEpoch || commits.streamId !== message.streamId) continue
        const applied = this.#applyCommitBatch(nextState, nextRevision, commits)
        nextState = applied.state
        nextRevision = applied.revision
      }

      this.#hostEpoch = message.hostEpoch
      this.#streamId = message.streamId
      this.#expectedRequestId = undefined
      this.#revision = nextRevision
      this.#data = nextState
      this.#resyncInFlight = false
      this.#publish('ready')
    } catch (error) {
      if (this.#resyncInFlight) {
        this.fail(toMirelError(error, 'SYNC_FAILED'))
      } else {
        this.resync(error)
      }
    }
  }

  #handleCommits(message: CommitsMessage): void {
    if (
      typeof message.hostEpoch !== 'string' ||
      typeof message.streamId !== 'string' ||
      !Array.isArray(message.commits)
    ) {
      this.resync(new MirelError('INVALID_MESSAGE', 'Commit message metadata is invalid.'))
      return
    }
    if (!this.#hostEpoch || !this.#streamId) {
      if (this.#phase === 'syncing' || this.#phase === 'subscribing' || this.#phase === 'resyncing') {
        if (this.#pendingCommitMessages.length < 1_000) this.#pendingCommitMessages.push(message)
        else if (this.#resyncInFlight) {
          this.fail(new MirelError('SYNC_FAILED', 'Initialization commit buffer overflowed.'))
        } else {
          this.resync(new MirelError('SYNC_FAILED', 'Initialization commit buffer overflowed.'))
        }
      }
      return
    }
    if (message.hostEpoch !== this.#hostEpoch || message.streamId !== this.#streamId) return
    this.#applyCommits(message)
  }

  #applyCommits(message: CommitsMessage): void {
    try {
      const applied = this.#applyCommitBatch(this.#data!, this.#revision, message)
      if (!applied.changed) return
      this.#data = applied.state
      this.#revision = applied.revision
      this.#publish('ready')
    } catch (error) {
      this.resync(error)
    }
  }

  #applyCommitBatch(
    state: object,
    revision: number,
    message: CommitsMessage,
  ): { state: object; revision: number; changed: boolean } {
    let nextRevision = revision
    let changed = false
    const changeGroups: (readonly WireChange[])[] = []

    for (const commit of message.commits) {
      if (!isRecord(commit) || !isRevision(commit.baseRevision) || !isRevision(commit.revision)) {
        throw new MirelError('INVALID_MESSAGE', 'Commit metadata is invalid.')
      }
      if (commit.revision <= commit.baseRevision) {
        throw new MirelError('SYNC_FAILED', 'Commit revision must be greater than baseRevision.')
      }
      if (commit.revision <= nextRevision) continue
      if (commit.baseRevision !== nextRevision) {
        throw new MirelError(
          'SYNC_FAILED',
          `Revision gap: expected ${nextRevision}, received ${commit.baseRevision}.`,
        )
      }
      changeGroups.push(commit.changes)
      nextRevision = commit.revision
      changed = true
    }

    if (!changed) return { state, revision: nextRevision, changed: false }
    if (state === undefined || state === null || typeof state !== 'object') {
      throw new MirelError('SYNC_FAILED', 'Cannot apply commits without an initialized state snapshot.')
    }
    const nextState = applyWireChangeGroups(state, changeGroups, true)
    return { state: nextState, revision: nextRevision, changed: true }
  }
}

export function isRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

export function toMirelError(error: unknown, code: 'SYNC_FAILED' | 'TRANSPORT_DISCONNECTED'): MirelError {
  if (error instanceof MirelError) return error
  if (error instanceof Error) return new MirelError(code, error.message, undefined, { cause: error })
  return new MirelError(code, typeof error === 'string' ? error : 'Unknown synchronization failure.')
}

export function createId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  )
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

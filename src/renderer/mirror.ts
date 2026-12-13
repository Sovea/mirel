import { type WireChange, applyWireChangeGroups } from '../internal/changes'
import type { RendererDiagnosticEvent } from '../internal/diagnostics'
import { MirelError, deserializeError, isSerializedMirelError } from '../internal/errors'
import {
  type AckRequest,
  COMMIT_GRACE_MS,
  type CommitsMessage,
  PROTOCOL_VERSION,
  type ResyncRequest,
  type ResyncRequiredMessage,
  type SnapshotMessage,
  type StreamClosedMessage,
  type SubscribeRequest,
  type UnsubscribeRequest,
  envelope,
  isBatchInterval,
} from '../internal/protocol'
import { cloneSyncTree, isPlainObject } from '../internal/sync-value'
import { Listeners } from './listeners'
import type { MirelStatus, MirrorPhase } from './store'
import { type Transport, getRendererDiagnostics, listenTransportForStore } from './transport'

// Authorization may still be running until Main acknowledges the request.
const REQUEST_TIMEOUT_MS = 30_000
const SNAPSHOT_TIMEOUT_MS = 5_000

type Observer = (mirror: Mirror) => void
type RecoveryReason = Extract<RendererDiagnosticEvent, { type: 'sync:recovery' }>['reason']
type StaleReason = Extract<RendererDiagnosticEvent, { type: 'sync:stale' }>['reason']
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
  #pendingSnapshot?: { requestId: string; hostEpoch?: string; minRevision: number }
  #pendingCommitMessages: CommitsMessage[] = []
  #timer?: ReturnType<typeof setTimeout>
  #timerTarget = 0
  #batchIntervalMs = 0
  #knownRevision = 0
  #nextDeadlineTarget = 0
  #nextDeadlineAt = 0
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

  #stopTimer() {
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
    this.#timerTarget = 0
    this.#nextDeadlineTarget = 0
    this.#nextDeadlineAt = 0
  }

  #scheduleRevisionTimer(target: number, delayMs: number) {
    const stream = this.#streamId
    this.#timerTarget = target
    this.#timer = setTimeout(() => {
      if (this.#closed || this.#phase !== 'ready' || this.#streamId !== stream) return
      this.#timer = undefined
      this.#timerTarget = 0
      if (this.#revision < target) {
        this.#nextDeadlineTarget = 0
        this.#nextDeadlineAt = 0
        this.resync(
          new MirelError('SYNC_FAILED', 'Timed out waiting for a known revision.', {
            reason: 'revision-timeout',
            revision: this.#revision,
            target,
          }),
          'revision-timeout',
        )
      } else if (this.#revision < this.#knownRevision) {
        const nextTarget =
          this.#nextDeadlineTarget > this.#revision ? this.#nextDeadlineTarget : this.#knownRevision
        const remaining =
          this.#nextDeadlineAt > 0
            ? Math.max(0, this.#nextDeadlineAt - Date.now())
            : this.#batchIntervalMs + COMMIT_GRACE_MS
        this.#nextDeadlineTarget = 0
        this.#nextDeadlineAt = 0
        this.#scheduleRevisionTimer(nextTarget, remaining)
      }
    }, delayMs)
  }

  // Keep the first deadline even if newer results arrive. A caller may leave
  // while other subscribers still need the highest known revision.
  expectRevision(target: number) {
    if (this.#closed || this.#phase !== 'ready' || target <= this.#revision) return
    const waitMs = this.#batchIntervalMs + COMMIT_GRACE_MS
    this.#knownRevision = Math.max(target, this.#knownRevision)
    if (this.#timer !== undefined) {
      if (target > this.#timerTarget && this.#nextDeadlineAt === 0) {
        this.#nextDeadlineTarget = target
        this.#nextDeadlineAt = Date.now() + waitMs
      }
      return
    }
    this.#scheduleRevisionTimer(target, waitMs)
  }

  #waitForSnapshot(requestId: string, acknowledged: boolean) {
    this.#stopTimer()
    this.#timer = setTimeout(
      () => {
        if (this.#pendingSnapshot?.requestId !== requestId) return
        if (!acknowledged) {
          this.fail(
            new MirelError('SYNC_FAILED', 'No response to the snapshot request.', {
              reason: 'request-timeout',
            }),
            'request-timeout',
          )
          return
        }
        const error = new MirelError('SYNC_FAILED', 'The acknowledged snapshot did not arrive.', {
          reason: 'snapshot-timeout',
        })
        if (this.#phase === 'resyncing') this.fail(error, 'snapshot-timeout')
        else this.resync(error, 'snapshot-timeout')
      },
      acknowledged ? SNAPSHOT_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
    )
  }

  #open(error?: MirelError, reason: RecoveryReason = 'invalid-stream') {
    if (this.#closed || this.#phase === 'resyncing') return
    if (error) getRendererDiagnostics()?.({ type: 'sync:recovery', revision: this.#revision, reason })
    const requestId = createId()
    const hostEpoch = this.#hostEpoch
    const streamId = this.#streamId
    const lastRevision = hostEpoch ? this.#revision : undefined
    this.#stopTimer()
    // Only results known before this request constrain its snapshot.
    const pending = { requestId, hostEpoch, minRevision: Math.max(this.#revision, this.#knownRevision) }
    this.#pendingSnapshot = pending
    this.#knownRevision = 0
    this.#hostEpoch = undefined
    this.#streamId = undefined
    this.#pendingCommitMessages.length = 0
    this.#publish(error ? 'resyncing' : 'subscribing', error)
    if (this.#pendingSnapshot !== pending) return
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
      if (this.#pendingSnapshot !== pending) return
      const request: SubscribeRequest | ResyncRequest = {
        ...envelope(this.name, this.version),
        subscriptionId: this.#subscriptionId,
        requestId,
        ...(error
          ? {
              type: 'RESYNC',
              hostEpoch,
              streamId,
              ...(lastRevision !== undefined ? { lastRevision } : {}),
            }
          : { type: 'SUBSCRIBE' }),
      }
      this.#waitForSnapshot(requestId, false)
      void this.transport.request(request).then(
        (result) => {
          if (this.#pendingSnapshot !== pending) return
          if (isRecord(result) && result.ok === true) {
            this.#waitForSnapshot(requestId, true)
            return
          }
          if (isRecord(result) && result.ok === false && isSerializedMirelError(result.error)) {
            const failure = deserializeError(result.error)
            this.fail(failure, failure.code === 'TRANSPORT_DISCONNECTED' ? 'disconnected' : 'request-failed')
            return
          }
          this.fail(new MirelError('INVALID_MESSAGE', 'Invalid subscription response.'), 'invalid-stream')
        },
        (reason) => {
          if (this.#pendingSnapshot === pending) {
            this.fail(toMirelError(reason, 'TRANSPORT_DISCONNECTED'), 'disconnected')
          }
        },
      )
    } catch (reason) {
      if (this.#pendingSnapshot === pending) {
        this.fail(toMirelError(reason, 'TRANSPORT_DISCONNECTED'), 'disconnected')
      }
    }
  }

  resync(error?: unknown, reason: RecoveryReason = 'invalid-stream') {
    if (error === undefined) this.#open(new MirelError('SYNC_FAILED', 'Resync requested.'), 'manual')
    else this.#open(toMirelError(error, 'SYNC_FAILED'), reason)
  }

  fail(error: MirelError, reason: StaleReason = 'request-failed', notifyMain = true) {
    if (this.#closed) return
    getRendererDiagnostics()?.({ type: 'sync:stale', revision: this.#revision, reason })
    this.#close(notifyMain)
    this.#publish('stale', error)
    this.#observers.clear()
  }

  #close(notifyMain = true) {
    if (this.#closed) return
    this.#closed = true
    this.#stopTimer()
    this.forget()
    this.#pendingCommitMessages.length = 0
    this.#pendingSnapshot = undefined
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
    else if (input.type === 'RESYNC_REQUIRED') {
      this.#handleResyncRequired(input as unknown as ResyncRequiredMessage)
    } else if (input.type === 'STREAM_CLOSED') {
      this.#handleStreamClosed(input as unknown as StreamClosedMessage)
    }
  }

  #handleResyncRequired(message: ResyncRequiredMessage): void {
    if (this.#phase !== 'ready' || !this.#hostEpoch || !this.#streamId) return
    if (message.hostEpoch !== this.#hostEpoch || message.streamId !== this.#streamId) return
    this.resync(
      new MirelError('SYNC_FAILED', 'Main requested a resync due to backpressure.', {
        reason: 'backpressure',
      }),
      'backpressure',
    )
  }

  #sendAck(streamId: string, revision: number): void {
    if (this.#closed || this.#streamId !== streamId) return
    const ack: AckRequest = {
      type: 'ACK',
      ...envelope(this.name, this.version),
      subscriptionId: this.#subscriptionId,
      streamId,
      revision,
    }
    try {
      if (typeof this.transport.send === 'function') {
        this.transport.send(ack)
      } else {
        void this.transport.request(ack).catch(() => {})
      }
    } catch {
      // Acknowledgements are best-effort flow-control signals.
    }
  }

  #handleStreamClosed(message: StreamClosedMessage): void {
    if (this.#hostEpoch && message.hostEpoch && message.hostEpoch !== this.#hostEpoch) return
    if (this.#streamId && message.streamId && message.streamId !== this.#streamId) return
    const error = isSerializedMirelError(message.error)
      ? deserializeError(message.error)
      : new MirelError('TRANSPORT_DISCONNECTED', `Stream for "${this.name}" was closed by Main.`)
    this.fail(error, 'disconnected', false)
  }

  #handleSnapshot(message: SnapshotMessage): void {
    const pending = this.#pendingSnapshot
    if (!pending || message.requestId !== pending.requestId) return
    const diagnostics = getRendererDiagnostics()
    const started = diagnostics ? performance.now() : 0
    try {
      if (
        typeof message.hostEpoch !== 'string' ||
        typeof message.streamId !== 'string' ||
        (message.batchIntervalMs !== undefined && !isBatchInterval(message.batchIntervalMs)) ||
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
      let bufferedAckRequested = false
      for (const commits of buffered) {
        if (commits.hostEpoch !== message.hostEpoch || commits.streamId !== message.streamId) continue
        const applied = this.#applyCommitBatch(nextState, nextRevision, commits)
        nextState = applied.state
        nextRevision = applied.revision
        if (commits.ackRequested) bufferedAckRequested = true
      }

      if (pending.hostEpoch === message.hostEpoch && nextRevision < pending.minRevision) {
        throw new MirelError('SYNC_FAILED', 'Snapshot did not reach the known revision.', {
          reason: 'revision-regression',
          revision: nextRevision,
          target: pending.minRevision,
        })
      }
      this.#batchIntervalMs = message.batchIntervalMs ?? 0
      this.#stopTimer()
      this.#pendingSnapshot = undefined
      this.#hostEpoch = message.hostEpoch
      this.#streamId = message.streamId
      this.#revision = nextRevision
      this.#data = nextState
      diagnostics?.({
        type: 'snapshot:applied',
        revision: nextRevision,
        recovery: this.#phase === 'resyncing',
        durationMs: performance.now() - started,
      })
      this.#publish('ready')
      if (bufferedAckRequested) this.#sendAck(message.streamId, nextRevision)
    } catch (error) {
      if (this.#phase === 'resyncing') {
        this.fail(toMirelError(error, 'SYNC_FAILED'), 'invalid-stream')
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
        else if (this.#phase === 'resyncing') {
          this.fail(
            new MirelError('SYNC_FAILED', 'Initialization commit buffer overflowed.'),
            'invalid-stream',
          )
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
    const diagnostics = getRendererDiagnostics()
    const started = diagnostics ? performance.now() : 0
    try {
      const applied = this.#applyCommitBatch(this.#data!, this.#revision, message)
      if (!applied.changed) {
        if (message.ackRequested) this.#sendAck(message.streamId, this.#revision)
        return
      }
      diagnostics?.({
        type: 'commit:applied',
        revision: applied.revision,
        commits: applied.revision - this.#revision,
        durationMs: performance.now() - started,
      })
      this.#data = applied.state
      this.#revision = applied.revision
      if (this.#timer !== undefined) {
        if (this.#revision >= this.#knownRevision) {
          this.#stopTimer()
        } else if (this.#revision >= this.#timerTarget) {
          const nextTarget =
            this.#nextDeadlineTarget > this.#revision ? this.#nextDeadlineTarget : this.#knownRevision
          const remaining =
            this.#nextDeadlineAt > 0
              ? Math.max(0, this.#nextDeadlineAt - Date.now())
              : this.#batchIntervalMs + COMMIT_GRACE_MS
          this.#stopTimer()
          this.#scheduleRevisionTimer(nextTarget, remaining)
        }
      }
      this.#publish('ready')
      if (message.ackRequested) this.#sendAck(message.streamId, this.#revision)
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
        getRendererDiagnostics()?.({
          type: 'sync:gap',
          expectedRevision: nextRevision,
          baseRevision: commit.baseRevision,
        })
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

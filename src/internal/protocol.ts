import type { WireChange } from './changes'
import { MirelError, type SerializedMirelError } from './errors'
import type { SyncRecord } from './sync-value'

export const PROTOCOL_VERSION = 1 as const
export const DEFAULT_NAMESPACE = 'mirel'

// Leave room for the renderer's grace period in a signed 32-bit timer delay.
export const MAX_TIMER_MS = 2_147_483_647
export const COMMIT_GRACE_MS = 250
export const MAX_BATCH_INTERVAL_MS = MAX_TIMER_MS - COMMIT_GRACE_MS

export function isBatchInterval(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= MAX_BATCH_INTERVAL_MS
}

export function isValidTimerDelay(value: unknown, allowZero = true): value is number {
  return typeof value === 'number' && (allowZero ? value >= 0 : value > 0) && value <= MAX_TIMER_MS
}

const NAMESPACE_RE = /^[a-zA-Z0-9._-]{1,64}$/

export function assertNamespace(namespace: string): string {
  if (typeof namespace !== 'string' || !NAMESPACE_RE.test(namespace)) {
    throw new MirelError(
      'INVALID_CONTRACT',
      'namespace must be a non-empty string of 1..64 letters, digits, dots, underscores, or hyphens.',
    )
  }
  return namespace
}

export function requestChannel(namespace = DEFAULT_NAMESPACE): string {
  return `@sovea/mirel:${assertNamespace(namespace)}:request`
}

export function messageChannel(namespace = DEFAULT_NAMESPACE): string {
  return `@sovea/mirel:${assertNamespace(namespace)}:message`
}

export function ackChannel(namespace = DEFAULT_NAMESPACE): string {
  return `@sovea/mirel:${assertNamespace(namespace)}:ack`
}

export function defaultBridgeKey(namespace = DEFAULT_NAMESPACE): string {
  const safe = assertNamespace(namespace)
  return safe === DEFAULT_NAMESPACE ? '__mirel__' : `__mirel_${safe}__`
}

interface Envelope {
  readonly protocolVersion: typeof PROTOCOL_VERSION
  readonly contractVersion: number
  readonly store: string
}

interface SubscriptionEnvelope extends Envelope {
  readonly subscriptionId: string
}

export interface SubscribeRequest extends SubscriptionEnvelope {
  readonly type: 'SUBSCRIBE'
  readonly requestId: string
}

export interface UnsubscribeRequest extends SubscriptionEnvelope {
  readonly type: 'UNSUBSCRIBE'
  readonly streamId?: string
}

export interface ResyncRequest extends SubscriptionEnvelope {
  readonly type: 'RESYNC'
  readonly requestId: string
  readonly hostEpoch?: string
  readonly streamId?: string
  readonly lastRevision?: number
}

export interface AckRequest extends SubscriptionEnvelope {
  readonly type: 'ACK'
  readonly streamId: string
  readonly revision: number
}

export interface ActionRequest extends Envelope {
  readonly type: 'ACTION'
  readonly action: string
  readonly args: readonly unknown[]
  readonly commandId: string
}

export interface CancelActionRequest extends Envelope {
  readonly type: 'CANCEL_ACTION'
  readonly commandId: string
}

export type RendererRequest =
  | SubscribeRequest
  | UnsubscribeRequest
  | ResyncRequest
  | AckRequest
  | ActionRequest
  | CancelActionRequest

export interface Commit {
  readonly baseRevision: number
  readonly revision: number
  readonly commandId?: string
  readonly changes: readonly WireChange[]
}

export interface SnapshotMessage extends SubscriptionEnvelope {
  /** Private scheduling hint. The default microtask policy omits it. */
  readonly batchIntervalMs?: number
  readonly type: 'SNAPSHOT'
  readonly requestId: string
  readonly hostEpoch: string
  readonly streamId: string
  readonly revision: number
  readonly state: SyncRecord
}

export interface CommitsMessage extends Envelope {
  readonly type: 'COMMITS'
  readonly hostEpoch: string
  readonly streamId: string
  readonly commits: readonly Commit[]
  /** Requests a lightweight delivery acknowledgement for sliding-window backpressure. */
  readonly ackRequested?: true
}

export interface ResyncRequiredMessage extends SubscriptionEnvelope {
  readonly type: 'RESYNC_REQUIRED'
  readonly hostEpoch: string
  readonly streamId: string
  readonly reason: 'backpressure'
}

export interface StreamClosedMessage extends SubscriptionEnvelope {
  readonly type: 'STREAM_CLOSED'
  readonly hostEpoch?: string
  readonly streamId?: string
  readonly error: SerializedMirelError
}

export type MainMessage = SnapshotMessage | CommitsMessage | ResyncRequiredMessage | StreamClosedMessage

interface ActionResultBase extends Envelope {
  readonly type: 'ACTION_RESULT'
  readonly commandId: string
  readonly hostEpoch: string
  readonly visibleThroughRevision: number
}

export type ActionResultMessage =
  | (ActionResultBase & { readonly ok: true; readonly result: unknown })
  | (ActionResultBase & { readonly ok: false; readonly error: SerializedMirelError })

export interface RequestAck {
  readonly ok: true
}

export interface RequestFailure {
  readonly ok: false
  readonly error: SerializedMirelError
}

export type RequestResult = RequestAck | RequestFailure | ActionResultMessage

export interface BridgeApi {
  subscribe(request: SubscribeRequest): Promise<RequestResult>
  unsubscribe(request: UnsubscribeRequest): Promise<RequestResult>
  resync(request: ResyncRequest): Promise<RequestResult>
  ack(request: AckRequest): void
  action(request: ActionRequest): Promise<RequestResult>
  cancelAction(request: CancelActionRequest): Promise<RequestResult>
  listen(listener: (message: unknown) => void): number
  unlisten(listenerId: number): void
}

export function envelope(
  store: string,
  contractVersion: number,
): Pick<Envelope, 'protocolVersion' | 'contractVersion' | 'store'> {
  return { protocolVersion: PROTOCOL_VERSION, contractVersion, store }
}

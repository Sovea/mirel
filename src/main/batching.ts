import { MirelError } from '../internal/errors'
import { MAX_BATCH_INTERVAL_MS, isBatchInterval } from '../internal/protocol'

/**
 * Commit batching strategy for outbound IPC `COMMITS` payloads.
 */
export type CommitBatchingStrategy =
  | 'microtask'
  | {
      readonly intervalMs: number
      /**
       * When `true`, the first commit after an idle interval flushes on the next microtask
       * and subsequent commits within `intervalMs` are coalesced into one timed flush.
       * Defaults to `false`.
       */
      readonly leading?: boolean
      /**
       * Optional upper bound on queued logical commits before flushing early.
       * Must be a positive safe integer when provided.
       */
      readonly maxBatchSize?: number
    }

export interface ResolvedBatchingPolicy {
  readonly intervalMs?: number
  readonly leading: boolean
  readonly maxBatchSize?: number
}

export const MICROTASK_BATCHING: ResolvedBatchingPolicy = Object.freeze({
  leading: false,
})

export function resolveBatchingPolicy(
  strategy: CommitBatchingStrategy | undefined,
  fallback: ResolvedBatchingPolicy = MICROTASK_BATCHING,
): ResolvedBatchingPolicy {
  if (strategy === undefined) return fallback
  if (strategy === 'microtask') return MICROTASK_BATCHING
  if (typeof strategy !== 'object' || strategy === null) {
    throw new MirelError('INVALID_CONTRACT', 'batching must be "microtask" or an options object.')
  }
  const { intervalMs, leading, maxBatchSize } = strategy
  if (!isBatchInterval(intervalMs)) {
    throw new MirelError(
      'INVALID_CONTRACT',
      `batching.intervalMs must be between 0 and ${MAX_BATCH_INTERVAL_MS}.`,
    )
  }
  if (leading !== undefined && typeof leading !== 'boolean') {
    throw new MirelError('INVALID_CONTRACT', 'batching.leading must be a boolean.')
  }
  if (maxBatchSize !== undefined && (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1)) {
    throw new MirelError('INVALID_CONTRACT', 'batching.maxBatchSize must be a positive safe integer.')
  }
  return {
    intervalMs,
    leading: leading ?? false,
    ...(maxBatchSize !== undefined ? { maxBatchSize } : {}),
  }
}

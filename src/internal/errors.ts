/**
 * Machine-readable error codes emitted across Mirel boundaries.
 */
export type MirelErrorCode =
  | 'ABORTED'
  | 'ACTION_FAILED'
  | 'ACTION_NOT_FOUND'
  | 'ALREADY_DISPOSED'
  | 'ALREADY_EXPOSED'
  | 'ALREADY_SETUP'
  | 'CONTRACT_MISMATCH'
  | 'DUPLICATE_STORE'
  | 'FORBIDDEN'
  | 'INVALID_ACTION'
  | 'INVALID_CONTRACT'
  | 'INVALID_MESSAGE'
  | 'INVALID_RECIPE'
  | 'INVALID_SYNC_VALUE'
  | 'NOT_READY'
  | 'PROTOCOL_MISMATCH'
  | 'SLOW_CONSUMER'
  | 'STORE_NOT_FOUND'
  | 'SYNC_FAILED'
  | 'TIMEOUT'
  | 'TRANSPORT_DISCONNECTED'
  | 'UNEXPECTED'

/**
 * Structured error payload transmitted across IPC without Main stack traces.
 */
export interface SerializedMirelError {
  readonly code: MirelErrorCode | (string & {})
  readonly message: string
  readonly data?: unknown
}

/**
 * Error class used for all Mirel validation, authorization, lifecycle, and transport failures.
 */
export class MirelError extends Error {
  readonly code: MirelErrorCode | (string & {})
  readonly data?: unknown

  constructor(code: MirelErrorCode | (string & {}), message: string, data?: unknown, options?: ErrorOptions) {
    super(message, options)
    this.name = 'MirelError'
    this.code = code
    this.data = data
  }
}

export function isSerializedMirelError(value: unknown): value is SerializedMirelError {
  if (!isRecord(value)) return false
  return typeof value.code === 'string' && typeof value.message === 'string'
}

export function serializeError(
  error: unknown,
  fallbackCode: MirelErrorCode = 'UNEXPECTED',
): SerializedMirelError {
  if (error instanceof MirelError) {
    return error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data }
  }
  if (error instanceof Error) {
    return { code: fallbackCode, message: error.message || 'An unexpected error occurred.' }
  }
  return { code: fallbackCode, message: typeof error === 'string' ? error : 'An unexpected error occurred.' }
}

export function deserializeError(error: SerializedMirelError): MirelError {
  return new MirelError(error.code, error.message, error.data)
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null
}

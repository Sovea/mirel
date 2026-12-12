import { AsyncLocalStorage } from 'node:async_hooks'
import { MirelError } from '../internal/errors'

/**
 * Metadata describing who invoked a Main action handler.
 */
export interface ActionSource {
  readonly kind: 'main' | 'renderer'
  readonly webContentsId?: number
  readonly frameRoutingId?: number
  readonly url?: string
}

/**
 * Execution metadata available inside any Main action handler via {@link getActionContext}.
 */
export interface ActionContext {
  /** Aborted when the invoking renderer disconnects, navigates, cancels, or the runtime disposes. */
  readonly signal: AbortSignal
  /** Identifies whether the action originated from Main or a specific Renderer frame. */
  readonly source: ActionSource
}

interface InternalActionContext {
  readonly publicContext: ActionContext
  readonly commandId?: string
}

const actionContextStorage = new AsyncLocalStorage<InternalActionContext>()

export function runWithActionContext<Result>(
  signal: AbortSignal,
  source: ActionSource,
  commandId: string | undefined,
  fn: () => Result,
): Result {
  const publicContext: ActionContext = Object.freeze({ signal, source })
  return actionContextStorage.run({ publicContext, commandId }, fn)
}

export function currentAction(): InternalActionContext | undefined {
  return actionContextStorage.getStore()
}

/**
 * Returns the {@link ActionContext} (`signal` and `source`) for the currently executing
 * Main action handler. Automatically preserved across `await` boundaries.
 */
export function getActionContext(): ActionContext {
  const entry = actionContextStorage.getStore()
  if (!entry) {
    throw new MirelError(
      'INVALID_ACTION',
      'getActionContext() can only be called inside a store action handler.',
    )
  }
  return entry.publicContext
}

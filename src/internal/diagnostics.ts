/** Local runtime measurements. Counts refer to logical subscriptions and successful sends. */
export type MainDiagnosticEvent =
  | { readonly type: 'subscription:open'; readonly subscribers: number }
  | { readonly type: 'subscription:close'; readonly subscribers: number }
  | { readonly type: 'snapshot:sent'; readonly revision: number; readonly durationMs: number }
  | {
      readonly type: 'commit:flush'
      readonly revision: number
      /** Logical commits queued once, before squashing and fan-out. */
      readonly commits: number
      readonly messages: number
      /** Changes across all successful sends, including each subscriber's copy. */
      readonly changes: number
      readonly durationMs: number
    }
  | {
      readonly type: 'action:completed'
      readonly outcome: 'success' | 'error' | 'aborted'
      readonly revision: number
      readonly durationMs: number
    }
  | {
      readonly type: 'subscriber:backpressure'
      readonly action: 'pause' | 'resume' | 'resync' | 'disconnect'
      readonly pendingCommits: number
      readonly inFlight: number
    }

type Interrupted = 'timeout' | 'aborted' | 'interrupted'

/** Local Mirror and action measurements. All durations use the renderer's clock. */
export type RendererDiagnosticEvent =
  | {
      readonly type: 'snapshot:applied'
      readonly revision: number
      readonly recovery: boolean
      readonly durationMs: number
    }
  | {
      readonly type: 'commit:applied'
      readonly revision: number
      readonly commits: number
      readonly durationMs: number
    }
  | {
      readonly type: 'action:result'
      readonly outcome: 'success' | 'error' | Interrupted
      readonly durationMs: number
    }
  | {
      readonly type: 'action:barrier'
      readonly outcome: 'reached' | Interrupted
      readonly targetRevision: number
      readonly durationMs: number
    }
  | { readonly type: 'sync:gap'; readonly expectedRevision: number; readonly baseRevision: number }
  | {
      readonly type: 'sync:recovery'
      readonly revision: number
      readonly reason:
        | 'manual'
        | 'revision-timeout'
        | 'snapshot-timeout'
        | 'host-change'
        | 'invalid-stream'
        | 'backpressure'
    }
  | {
      readonly type: 'sync:stale'
      readonly revision: number
      readonly reason:
        | 'request-timeout'
        | 'snapshot-timeout'
        | 'invalid-stream'
        | 'request-failed'
        | 'disconnected'
    }

/** Defer user code until the current transition finishes. Never await it on the sync path. */
export function createDiagnostics<Event>(listener?: (event: Event) => void) {
  if (!listener) return undefined
  return (event: Event) => {
    void Promise.resolve(event)
      .then(listener)
      .catch(() => {
        // Both thrown errors and rejected promises belong to the observer.
      })
  }
}

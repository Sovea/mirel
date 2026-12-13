# Measure synchronization costs

Measure the operation the user waits for. Main returning from `set()`,
a subscribed window seeing the update and React painting it are separate
events. The [benchmark procedure](../benchmarks/README.md) distinguishes
Main capture, in-memory delivery and real Electron actions.

## Choose an update shape

| Workload | Starting point |
| --- | --- |
| Top-level fields | Use `set({ count: get().count + 1 })` to avoid draft creation. |
| Nested records | Use a synchronous draft to update related fields in one commit. Copying a large parent collection still costs time. |
| Appending text | A preserved prefix of at least 32 characters allows a suffix-only change. Consider a list of chunks for very long streams. |
| Sliding arrays | Compare a partial replacement that retains element references with draft operations. Unchanged runs can be represented by compact splices. |
| Many independent documents | Use [scoped stores](scoped-stores.md) to limit the initial snapshot and subsequent traffic to each requested document. |

## Batch deliberately

Main groups synchronous writes in a microtask by default. To collect updates
over a longer window, set `batching: { intervalMs: 16 }` in `configureMain`,
or override `batching` per store in `createStore`, `createScopedStore`, or
`runtime.register(store, { batching })` so latency-sensitive UI stores can stay
on `'microtask'` while high-frequency streams coalesce on an interval.
Add `leading: true` to flush an isolated write on the next microtask while
still coalescing bursts within `intervalMs`, and `maxBatchSize` to flush early
when a burst exceeds a commit count cap. Contiguous commits can travel together
while preserving the final revision. Waiting for a trailing flush can add
latency to subscribed actions. An interval does not guarantee a particular
frame rate.

Main also protects against slow or occluded windows with sliding-window
backpressure (`backpressure` option in `configureMain` / `createRuntime`,
enabled by default with `maxInFlight: 64`). Healthy windows acknowledge
periodically with zero extra latency on light traffic; stalled windows pause
IPC pushes, squash pending commits in place, and either resume with a single
Range Commit or self-heal via a fresh snapshot (`onOverflow: 'resync'`) or
disconnect (`onOverflow: 'disconnect'`) once pending budgets are exceeded.

For a burst of edits that belong to one user gesture, start with
[one action for the selection](actions.md#send-a-selection-in-one-action).
Use a single `set` for one atomic change. If a handler needs several
synchronous writes, microtask batching can deliver them in one message
while preserving their individual revisions.

A selector can avoid rendering a component. It does not reduce the data
sent to a subscribed store. Multiple handles on one connection can share
a snapshot and stream. Separate windows each receive their own messages.

For example, a progress window can subscribe to a small store containing
only `completed` and `total`. Keep the full job list in a separate store
when the two can refresh independently. If a reader must see the list
and progress at exactly the same revision, keep them in one store.

## Observe synchronization

Enable diagnostics in either process. Add the callback to your existing
configuration at startup. Each call to `configureRenderer` replaces the
previous configuration.

```ts
// main/diagnostics.ts
import { configureMain } from '@sovea/mirel/main'

configureMain({
  diagnostics(event) {
    if (event.type === 'commit:flush') {
      console.log(event.commits, event.messages, event.changes)
    }
  },
})
```

```ts
// renderer/diagnostics.ts
import { configureRenderer } from '@sovea/mirel/renderer'

configureRenderer({
  diagnostics(event) {
    if (event.type === 'action:result' || event.type === 'action:barrier') {
      console.log(event.type, event.outcome, event.durationMs)
    }
  },
})
```

If `action:result` is slow, check queueing, authorization, IPC and handler
time. If `action:barrier` is slow, check the batching interval and recovery
events. A handler can write and then throw. Its result is `error` and the
barrier can still be `reached`. A timeout or cancellation ends the current
wait. A disconnect can end it as `interrupted`.

| Main event | What it measures |
| --- | --- |
| `subscription:open`, `subscription:close` | Active subscription count for this runtime after the change. Replacing a stream during resync preserves the subscription. |
| `snapshot:sent` | Local clone and send time and the revision sent. |
| `commit:flush` | Logical commits before batching, successful messages, changes summed across those messages and time spent flushing. Two windows receiving one change each count as two changes. |
| `action:completed` | Main execution time and outcome for a renderer call after authorization. |
| `subscriber:backpressure` | Per-subscriber flow-control transition (`pause`, `resume`, `resync`, or `disconnect`), pending commit count and in-flight depth. |

| Renderer event | What it measures |
| --- | --- |
| `snapshot:applied` | Local validation and application time, including buffered commits. `recovery` marks a resync snapshot. |
| `commit:applied` | Local application time and revision advance per shared Mirror. Duplicate deliveries are skipped. |
| `action:result` | Time waiting for a result, including queueing while the Mirror initializes. |
| `action:barrier` | Time from a valid result to local visibility or interruption. One-shot calls skip this wait. |
| `sync:gap` | Expected and received base revisions. |
| `sync:recovery`, `sync:stale` | Reason and local revision when recovery starts or synchronization fails. |

Durations use each process's local clock. Events omit store and action names,
identifiers, URLs, state, arguments, results and error text. They support
aggregate measurements. Concurrent events have no cross-process correlation
ID. Use `onError` or `onListenerError` for application errors.

Diagnostics are off by default. When enabled, callbacks run in a microtask
after the current synchronous work. Mirel ignores callback exceptions and
rejected promises. Keep callbacks short, since they share the event loop
with the application. Diagnostics add no IPC messages or payload serialization.

## Interpret the measurements

The [Linux measurements](../benchmarks/results/2026-12-12-linux.md) include
both a local intermediate build and a Git baseline. They show why a
counter update in a store with 10,000 records and an edit inside that
array should be measured separately. Those Electron timings end when the
initiating action settles. The [two-window benchmark](../benchmarks/README.md#two-window-delivery)
also records action replies, local visibility and confirmation from a
second window. Measure paint separately if it affects your workflow.

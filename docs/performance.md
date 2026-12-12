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
over a longer window, set `batching: { intervalMs: 16 }` in `configureMain`.
Contiguous commits can travel together while preserving the final revision.
Waiting for a flush can add latency to subscribed actions. An interval does
not guarantee a particular frame rate.

A selector can avoid rendering a component. It does not reduce the data
sent to a subscribed store. Multiple handles on one connection can share
a snapshot and stream. Separate windows each receive their own messages.

## Interpret the measurements

The [Linux measurements](../benchmarks/results/2026-12-12-linux.md) include
both a local intermediate build and a Git baseline. They show why a
counter update in a store with 10,000 records and an edit inside that
array should be measured separately. Real Electron timing ends when the
initiating action settles. Measure the second window and paint separately
if those affect your workflow.

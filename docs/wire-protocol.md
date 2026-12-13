# Wire protocol v1

The protocol is package-private and strictly versioned so mismatches fail closed. Every request and push message carries `protocolVersion`, `contractVersion` (store version), and `store`.

Rebuild Main, Preload and Renderer together when updating the library.

## Renderer requests

- `SUBSCRIBE`: establish demand and request a new stream with a renderer-generated `requestId` and `subscriptionId`.
- `UNSUBSCRIBE`: use the same `subscriptionId` to release a stream or cancel a pending subscription before its first Snapshot.
- `RESYNC`: abandon a stale/gapped stream and establish a new stream with a fresh `requestId`, the same `subscriptionId`, and optional `{ hostEpoch, streamId, lastRevision }` hints.
- `ACK`: lightweight one-way flow-control acknowledgement (`{ subscriptionId, streamId, revision }`) sent over a dedicated one-way IPC channel (`ipcRenderer.send`, or falling back to `request()` on two-method custom transports) only when a `COMMITS` message sets `ackRequested: true`. Verified against active main-frame subscriptions without invoking `authorize()`.
- `ACTION`: invoke a declared action with validated `args` and a unique `commandId`.
- `CANCEL_ACTION`: request best-effort cancellation of a pending or running command owned by the same `WebContents` and store.

Main keys each subscription by sender, wire store name and `subscriptionId`.
`SUBSCRIBE`, `RESYNC` and `UNSUBSCRIBE` require a `subscriptionId` string of
1 to 128 characters. Main rejects missing or invalid IDs with `INVALID_MESSAGE`
before authorization or scope creation. Actions and cancellations use `commandId`.

## Main pushes and responses

- `SNAPSHOT`: `{ subscriptionId, hostEpoch, streamId, requestId, revision, state, batchIntervalMs? }` establishes a new baseline. Echoing `requestId` ensures an earlier in-flight Snapshot cannot hijack a newer `SUBSCRIBE` or `RESYNC`. Main includes the batch interval for timed flushes. An absent hint gives the renderer the default microtask timing.
- `COMMITS`: carries ordered commits (or squashed Range Commits) for one `{ hostEpoch, streamId }`, with an optional `ackRequested: true` flag for sliding-window backpressure.
- `RESYNC_REQUIRED`: `{ subscriptionId, hostEpoch, streamId, reason: 'backpressure' }` notifies a slow subscriber that its paused pending buffer overflowed and it should request a fresh `RESYNC` snapshot once ready.
- `STREAM_CLOSED`: `{ subscriptionId, hostEpoch?, streamId?, error }` notifies an active client that Main closed its stream (store unregistered, `disconnect()`, `SLOW_CONSUMER` disconnect, or runtime disposed).
- `ACTION_RESULT`: returns `{ ok, result | error, visibleThroughRevision, hostEpoch, commandId }`.

A Mirror ignores snapshots and stream closures with a missing or mismatched
`subscriptionId`. Each new snapshot establishes a new `streamId` for commit delivery.
The request acknowledgment and the snapshot can arrive in either order.
The first matching snapshot completes the handshake, even if the reply is
still in flight. A reply alone cannot make a Mirror ready.

For a recovery within the same host epoch, the snapshot and its buffered
commits must reach at least the revision known when the request started.
A new epoch establishes its own revision baseline and invalidates pending
results from the previous epoch.

## Commit & semantic WireChange format

| Commit field | Meaning |
| --- | --- |
| `baseRevision` | Revision the receiver must have before applying this commit |
| `revision` | Resulting revision, one higher for a single commit and potentially several higher for a Range Commit |
| `commandId` | Optional identifier of the action that produced the commit |
| `changes` | Ordered list of semantic changes to apply together |

`WireChange` is engine-independent and never exposes Mutative `Patch` types:

- `prop`: `{ kind: 'prop', op: 'set' | 'delete', path, value? }`
- `array`: `{ kind: 'array', op: 'set', path, value }` or `{ kind: 'array', op: 'splice', path, start, deleteCount, items? }`
- `map`: `{ kind: 'map', op: 'set' | 'delete', path, value? }`
- `set`: `{ kind: 'set', op: 'add' | 'delete', path, value }`
- `string`: `{ kind: 'string', op: 'append', path, value }`

Array mutations (`push`, `pop`, `shift`, `unshift`, `splice`, sliding windows like `unshift` + `pop`, and immutable whole-array replacements via `set(partial)` or `set(draft)`) are compacted into 1–2 minimal `array/splice` changes using `Object.is` prefix/suffix and shifted-run matching so large arrays do not retransmit untouched elements. Growing strings (`>= 32` characters) that preserve their prior prefix are compacted into `string/append` suffix deltas instead of retransmitting the entire string.

Multiple logical commits produced within a batching window (`'microtask'` by default, or `{ intervalMs }`) share one `COMMITS` IPC payload. Outbound batch flushing squashes contiguous commits into a single **Range Commit** (`baseRevision = r0`, `revision = rN`, `rN > r0`) by pruning unconditionally superseded writes and fusing consecutive `string/append` and adjacent `array/splice` operations while strictly preserving net state equivalence and revision contiguity. Clients validate each change and target container in O(path.length) without scanning untouched state, replay changes via shared-CoW path copying, and publish one local update per batch.

IPC errors are normalized to `{ code, message, data? }`; Main stack traces are never sent by default.

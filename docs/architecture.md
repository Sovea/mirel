# Architecture and invariants

```text
Main (@sovea/mirel/main)
  createStore / createScopedStore → MainStore / MainScopedStore → versioned Commits
  configureMain / createRuntime   → MirelRuntime (auto-boot, authorize, batching, Range Commit squashing)
        │
Preload (@sovea/mirel/preload — self-contained)
  createBridge / exposeBridge     → fixed contextBridge API
        │
Renderer
  ├─ @sovea/mirel/renderer → createStore / createScopedStore + Transport (0 runtime deps)
  └─ @sovea/mirel/react    → createStore / createScopedStore + useShallow (React only)
```

TypeScript types flow directly from Main to Renderer via `import type` (`createStore<typeof myStore>('my-store')`), avoiding redundant runtime contract files while keeping Main code strictly out of Renderer bundles.

## Authority

Main is the only shared-state writer. Renderer code can invoke declared actions via `actions.*` or `invoke()`, but cannot submit changes or access a `setState` escape hatch. Main-local `store.set()` goes through the exact same commit path as `set()` inside action handlers.

`set()` supports two modes:
- **Shallow partial object (`set({ count: 1 })`)**: zero-Proxy fast path that diffs changed top-level keys directly and compacts growing strings (`string/append`) and replaced arrays (`array/splice`).
- **Draft recipe (`set((draft) => { ... })`)**: Mutative v2 draft mutation for deep nested updates across objects, arrays, `Map`, and `Set`.

Each changed synchronous `set()` creates one Commit with `revision = baseRevision + 1`. A recipe must be synchronous, return no replacement and avoid calling either form of `set()` on its own store. A commit listener may start a new update after publication.

Main normally replays the emitted draft changes using the same copy-on-write algorithm as the Mirror. A single top-level scalar replacement skips array grouping. For stores initialized with at least 64 root fields, Main also tracks access during a recipe. This threshold is a performance heuristic and never determines whether an update is valid.

Main can reuse the finalized root for a single scalar `prop/set` when the recipe reads and writes only primitive values on existing own fields. Accessing an inherited property can run a getter on the inner draft, so Main checks ownership before reading. Deleting a key, accessing a nested object or symbol, assigning an object or inspecting property descriptors also forces replay.

Within a single recipe, Mutative may treat deleting and reinserting a key as a replacement or a no-op. Use separate updates when insertion order matters. Range Commits preserve the resulting order of object keys, Map keys and Set members.

Async actions can interleave. An error or cancellation leaves previous commits intact. Main exposes the current signal and source through `getActionContext()`.

State and actions are kept separate across all layers (`getState()` returns pure `State`; actions live on `.actions` / `.invoke()`), preserving exact root structural sharing and preventing action-only consumers from accidentally subscribing to IPC streams.

## Snapshot handshake

Each Mirror generates one `subscriptionId` and uses it for every `SUBSCRIBE`,
`RESYNC` and `UNSUBSCRIBE`. Main echoes it on snapshots and stream closures.
This keeps independent subscriptions to the same store in one window isolated.

Main registers an initializing subscriber before capturing `{ revision, state }`. It sends a `SNAPSHOT` echoing the renderer's `requestId`, then drains commits queued during initialization. The renderer buffers commit messages arriving before its matching `SNAPSHOT`, applies them atomically with the Snapshot, and publishes the combined state and `ready` status together.

The mirror lifecycle is:

```text
idle → subscribing → syncing → ready
                       ↑          │
                       └ resyncing/stale
                                  │
                               disposed
```

Stale Snapshots (mismatched `requestId`) and messages from old `hostEpoch` or `streamId` streams are discarded. Duplicate revisions are ignored. A revision gap, malformed change, or apply failure triggers a `RESYNC` on a fresh stream; a failed resync Snapshot or a Main `STREAM_CLOSED` notification fails closed into `stale` and can recover via `resync()` or new demand.

## Action barrier & cancellation

When a renderer Mirror is subscribed, an action Promise settles only after the Main handler finishes and the local Mirror reaches at least `visibleThroughRevision` (for both success and failure results). When a Mirror is unsubscribed (`idle` or `stale`), one-shot actions dispatch directly without forcing a full Snapshot download.

Callers may pass `{ signal, timeoutMs }` to `invoke()`. Aborting or timing out settles the caller's Promise immediately with `ABORTED` / `TIMEOUT` and sends a best-effort `CANCEL_ACTION` message so Main aborts the action's `getActionContext().signal`.

Main tracks each request before invoking `authorize`. The policy receives an `AbortSignal` and may pass it to asynchronous work. Window destruction, cross-document navigation, renderer crashes, disconnection, unregistration and runtime disposal invalidate pending requests. Main checks the frame, URL and registration again before running an action or materializing a new scope. Cancellation is scoped to the sending window, store and command. After Main accepts cancellation, any later `set()` in that action context fails with `ABORTED`. External operations such as database writes must handle the signal themselves.

## Leases and React

State subscribers, status subscribers (`useStatus`, `useReady`, `useError`), `ready()` waiters, and subscribed in-flight/queued actions hold demand leases. Releasing the final lease delays `UNSUBSCRIBE` by one macrotask to tolerate React StrictMode effect replay. Once unsubscribed, retained data is marked `stale` and requires a fresh Snapshot before returning to `ready`.

An active `RendererStore` attaches to a Mirror keyed by the resolved bridge or custom transport, wire store name and version. The wire name includes the scope ID. React uses the same registry. Each handle owns its fallback, listeners, queued actions and readiness waiters. Mirrors and handles cache the current listener list until membership changes. Listeners added by a callback start receiving updates on the next publication. Disposing a handle releases those resources immediately. Other handles keep their shared Snapshot and stream. Independent transports on one WebContents have distinct subscriptions.

A `BridgeHub` routes messages by store using one listener per bridge. The test runtime uses the same routing logic. Renderer stores resolve the Preload bridge lazily on first use and track `configureRenderer()` / `resetRendererConfig()` generations so module-level hooks can be tested cleanly across Vitest runs.

## Dependency boundaries

- Root (`@sovea/mirel`): zero runtime dependencies; no Mutative, React, or Electron.
- Main (`@sovea/mirel/main`): Mutative + optional Electron (`ipcMain` is injectable); no React.
- Preload (`@sovea/mirel/preload`): self-contained single bundle; externalizes only Electron.
- Renderer (`@sovea/mirel/renderer`): zero runtime dependencies; no Mutative, React, or Electron.
- React (`@sovea/mirel/react`): thin adapter over `/renderer` + React `useSyncExternalStore` and built-in `useShallow`; React exists only in this entry graph.
- Testing (`@sovea/mirel/testing`): in-memory full-stack harness over Main + Renderer; no React or Electron required.

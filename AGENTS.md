# Mirel Repository Guidance

This file defines the durable product positioning, architectural invariants, and engineering rules for work in this repository. It applies to the entire repository. Update it only when an intentional architectural decision changes; do not weaken an invariant merely to simplify a local implementation.

## Language and communication

- Write repository documentation, source comments, test descriptions, configuration descriptions, release notes, and user-facing error messages in English.
- Keep comments short and use them only to explain intent, invariants, edge cases, or non-obvious workarounds.
- Prefer precise terminology already used by the project: MainStore, MainScopedStore, MirelRuntime, Main, Preload, Renderer, Mirror, RendererStore, ReactStore, Snapshot, Commit, Range Commit, Change, revision, host epoch, stream, action intent, and action barrier.

## Product positioning

Mirel is a lightweight, Electron-first library for typed state shared across windows. Main owns the writable state. Each subscribed Renderer reads a local Mirror and invokes asynchronous actions. The API must make serialization, latency and IPC failures explicit.

Keep renderer-local interaction state in React state or a local store. Mirel's public API evolves independently of other state libraries.

Preserve these API properties:

- minimal setup with zero mandatory shared contract files (infer types directly from Main stores via `import type`);
- unified `createStore` / `createScopedStore` naming across Main, Renderer, and React;
- selector-oriented React hooks with built-in `useShallow` (zero `zustand` runtime dependency);
- stable action references separated from state (`.actions` / `.invoke()`);
- fine-grained React subscriptions for both state and status (`useReady`, `useError`, `useStatus`).

## Core architecture

The stable flow is:

```text
Main (@sovea/mirel/main)
  createStore / createScopedStore (auto-registered)
  configureMain / createRuntime   → versioned Commits (with Range Commit squashing)
        │
Preload (@sovea/mirel/preload — self-contained)
  createBridge (embed in window.api) or exposeBridge (default key '__mirel__')
        │
Renderer
  ├─ @sovea/mirel/renderer → createStore / createScopedStore + Transport (0 runtime deps)
  └─ @sovea/mirel/react    → createStore / createScopedStore + useShallow (React only, 0 zustand)
```

Types flow directly from Main to Renderer via TypeScript `import type` (`createStore<typeof counterStore>('counter')`). No runtime code from Main is ever imported into Renderer bundles.

The renderer layer depends on a `Transport` abstraction. The default transport uses the Preload bridge (resolved lazily on first use, or via `configureRenderer({ bridge })`), and Mirror logic remains decoupled from Electron IPC details so in-memory test transports plug in cleanly.

## Non-negotiable state invariants

1. Main is the single authoritative writer. Renderers send action intents and never submit shared-state changes.
2. Every changed synchronous `set(partial)` or `set((draft) => ...)` creates exactly one atomic Commit. `set(partial)` takes a zero-Proxy fast path while preserving `string/append` and `array/splice` compaction; `set(draft)` uses Mutative for deep mutations.
3. Every MainStore-emitted Commit satisfies `revision = baseRevision + 1`. A no-op does not advance the revision.
4. An async action is not a transaction. Async handlers may interleave, and committed changes are not rolled back when the handler later throws.
5. For subscribed Mirrors, a renderer action Promise settles only after the handler completes and the local Mirror reaches at least `visibleThroughRevision`, for both success and failure results (unless explicitly cancelled via caller `AbortSignal` or `timeoutMs`). Unsubscribed Mirrors may execute one-shot actions directly without downloading a Snapshot.
6. Steady-state synchronization sends semantic Changes (including compacted `array/splice` and `string/append`), never a full Store Snapshot.
7. Logical Commits may be batched into one IPC payload (`'microtask'` or `{ intervalMs }`). Outbound batching squashes contiguous commits into a single Range Commit (`baseRevision = r0, revision = rN`, with `rN > r0`) by pruning superseded writes and fusing compatible `string/append` and adjacent `array/splice` ops while strictly preserving net state equivalence and revision contiguity.
8. A revision gap, malformed Change, or apply failure must lead to Snapshot recovery (or fail closed to `stale` if resync itself fails) rather than permanent divergence or a permanently pending action.
9. Messages from an old `hostEpoch`, `streamId`, or `requestId` are discarded.
10. Mutative is an internal Main-side capture engine. Mutative `Patch` types and private wire types must never appear in the wire protocol or public declarations.

## Snapshot and stream semantics

Every Mirror uses one required `subscriptionId` across `SUBSCRIBE`, `RESYNC` and `UNSUBSCRIBE`. Main rejects requests missing that ID. Mirrors accept `SNAPSHOT` and `STREAM_CLOSED` only for their own subscription. Commit batches use `streamId`.

Main registers a subscriber before capturing its Snapshot baseline. Commits produced during initialization are buffered and delivered after the Snapshot. A Snapshot establishes a new `{ hostEpoch, streamId, revision }` baseline matching the renderer's `requestId`, and buffered commits are applied atomically with the Snapshot before publishing `ready`.

The Mirror lifecycle is:

```text
idle → subscribing → syncing → ready
                       ↑          │
                       └ resyncing/stale
                                  │
                               disposed
```

Duplicate commits are harmless. Gaps are not. Never conceal a gap by assigning a later revision or applying an incomplete batch.

Pending subscribed actions, `ready()` waiters, state subscribers, and status subscribers hold subscription demand. The final lease release delays unsubscribe by one macrotask to tolerate React StrictMode setup/cleanup replay. After a real unsubscribe or `STREAM_CLOSED`, retained data is `stale` and cannot become `ready` again without a new Snapshot (via new demand or `resync()`).

Write actions are never retried automatically after a transport failure.

## Data model and validation boundaries

The default `SyncValue` model supports:

- `undefined`, `null`, boolean, string, number, and bigint;
- plain objects (`Object.prototype` and `Object.create(null)`, normalized to standard plain objects on clone) and dense arrays;
- Maps with any `SyncPrimitive` key (including `null`/`undefined`) and `SyncValue` values;
- Sets with any `SyncPrimitive` member;
- valid Dates and RegExps with `lastIndex === 0`;
- ArrayBuffers, DataViews, standard TypedArrays (including `Float16Array` when available), and Node.js `Buffer` (normalized to tightly sliced standard `Uint8Array` on clone).

Reject functions, Promises, Symbols, weak collections, SharedArrayBuffers (and views backed by them), arbitrary class instances, Node.js/Electron/DOM objects, sparse arrays, cycles, object Map keys, object Set members, unsafe prototypes, accessors, non-enumerable properties, and prototype-pollution paths. Non-cyclic shared references (DAGs) are split into independent tree copies during single-pass `cloneSyncTree` boundary cloning.

Validation must match the boundary:

- validate initial state (compile-time `ValidSyncState` + runtime), Snapshots, and action results in a single pass;
- validate action arguments in Preload and again in Main;
- validate Commit paths, newly introduced values, and target containers in O(path.length);
- never re-scan the complete state for a fine-grained Commit;
- treat Date, RegExp, ArrayBuffer, DataView, and TypedArray values as replacement-only atomic values.

State returned by `getState()` is immutable by contract outside a draft recipe. Do not add steady-state deep freezing.

## Security and lifecycle boundaries

- Expose a fixed, minimal self-contained Mirel bridge from Preload (`createBridge()` or `exposeBridge()`). Never expose `ipcRenderer`, channel names, or Electron events to renderer code.
- Main accepts requests from the main frame only by default.
- `authorize` may tighten access by WebContents, URL, Store, and action; it must not bypass the main-frame restriction.
- Main validates protocol envelopes, Store registration, versions, action allowlists, and `SyncValue` boundaries.
- Destroying a WebContents, cross-document main-frame navigation, or `render-process-gone` aborts in-flight handlers and removes subscriptions.
- Client-side `CANCEL_ACTION` only aborts commands owned by the requesting WebContents.
- Disposing a runtime notifies active subscribers with `STREAM_CLOSED`, detaches all WebContents event listeners, aborts in-flight actions, and rejects them without waiting on unreachable revision barriers.
- Main stack traces are not sent to renderers by default.
- Repeated active runtime creation on the same namespace, duplicate Store names, repeated Preload exposure on the same bridge key, and repeated disposal have explicit failure semantics.

## Public API and dependency boundaries

The published entry points are:

```text
@sovea/mirel          shared types, MirelError, SyncValue types (0 runtime deps)
@sovea/mirel/main     createStore, createScopedStore, configureMain, createRuntime, getActionContext (mutative, optional electron)
@sovea/mirel/preload  createBridge, exposeBridge self-contained contextBridge (electron)
@sovea/mirel/renderer createStore, createScopedStore, configureRenderer, Transport (0 runtime deps)
@sovea/mirel/react    createStore, createScopedStore, useShallow, configureRenderer (react, /renderer; 0 zustand)
@sovea/mirel/testing  createTestRuntime in-memory full-stack test harness (mutative)
```

All entries must provide ESM, CJS, and declarations passing `publint` and `attw --pack --profile node16`.

Maintain these dependency rules:

- `@sovea/mirel` and `@sovea/mirel/renderer` must have zero runtime dependencies;
- `@sovea/mirel/main`, `/renderer`, and `/testing` must not depend on React;
- React may appear only in the `/react` dependency graph, and `zustand` must not appear anywhere in the package dependencies;
- `@sovea/mirel/preload` must build as a self-contained bundle with zero relative chunk imports;
- public declarations must not expose Mutative `Patch` or private wire types;
- the React hook is read-only and must never expose `setState()`;
- renderer `createStore` / `createScopedStore` resolve the bridge lazily on first use (never throwing at module import time) and support reconfiguration via `configureRenderer` / `resetRendererConfig`.

The runtime floor is Electron 28 with an ES2022 output target and stable TypeScript 5.x declarations. CI runs cross-platform checks plus Linux Electron E2E across `[28, 41, 42, 43]` and desktop macOS/Windows E2E.

## Scoped stores and 0.1 boundaries

Lightweight Scoped Stores (`createScopedStore` in Main, Renderer, and React) map each `scopeId` to an independent `MainStore` and revision stream under the wire store name `${scopeName}:${scopeId}` without changing `PROTOCOL_VERSION = 1` or the frozen Preload bridge. Main enforces `assertMainFrame` and `authorize()` strictly before lazily materializing a scoped host, never materializes on `UNSUBSCRIBE` or `CANCEL_ACTION`, and optionally evicts idle instances via `idleTtlMs`.

The following remain intentionally outside 0.1:

- Selector-path IPC filtering within a single Store;
- optimistic updates and CRDTs;
- persistence and DevTools integration;
- complete HMR support;
- serial, latest, or exclusive async-action policies;
- MessagePort transport, backpressure, and patch compression;
- custom codecs and business-schema integration.

## Engineering and verification rules

- Preserve package-private protocol and `WireChange` types unless a task explicitly introduces a supported public API.
- Prefer small, explicit modules with clear environment ownership.
- Preserve unrelated user changes and avoid destructive Git operations.
- Add or update tests whenever behavior, protocol handling, validation, lifecycle semantics, or public types change.
- Keep property coverage for Change round trips, especially array push/pop/shift/unshift/splice, all primitive Map/Set keys, nested edits, and atomic replacements.
- Keep state-machine coverage for initialization races, `requestId` correlation, duplicate messages, gaps, old streams, `STREAM_CLOSED`, resync, cancellation, and action barriers.
- Keep React coverage for fallback/ready/stale states, selector precision, `useReady()`, `useError()`, `useStatus(selector)`, built-in `useShallow`, `.scope(id)`, StrictMode replay, delayed unsubscribe, and `resync()`.
- Keep real Electron E2E coverage for both CJS and ESM Main, sandboxed Preload (`createBridge` & `exposeBridge`), real React hooks, selector precision, cancellation, reload, disconnect/resync, authorization, and destruction.
- Verify ESM/CJS exports, declaration isolation, self-contained Preload bundling, `publint`, `attw`, and Biome lint/format.

Use these commands before handing off a change:

```bash
pnpm lint
pnpm typecheck
pnpm test:run
pnpm build
pnpm test:exports
pnpm test:e2e   # required when Electron integration or protocol behavior changes
pnpm bench      # required when making or claiming performance changes
```

`pnpm check` runs lint, type checking, unit/property/React tests, the package build, and export/`publint`/`attw` verification.

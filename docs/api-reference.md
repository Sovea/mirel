# API reference

All entry points provide ESM, CommonJS and TypeScript declarations. Use the
entry point for the process you are building. See [the quick start](../README.md#quick-start)
for a complete counter and [serialization](serialization.md) for supported values.

## Shared types · `@sovea/mirel`

The root exports the `MirelError` class at runtime. Inspect `error.code`,
`error.message` and optional `error.data`. Import the remaining symbols with
`import type`.

| Types | Use |
| --- | --- |
| `SyncPrimitive`, `SyncValue`, `SyncRecord`, `SyncValuePath`, `TypedArrayValue` | Values and paths that can cross IPC |
| `ValidSyncState<T>`, `ValidSyncValue<T>` | Compile-time state and value constraints |
| `StoreLike`, `ScopedStoreLike`, `StoreTypeInfo`, `ScopedStoreTypeInfo` | Type-only store descriptions |
| `StoreName`, `StoreState`, `StoreActions` and their `ScopedStore` equivalents | Extract names, state and actions from store types |
| `ActionMap`, `ActionArgs`, `ActionResult`, `BoundActions` | Handler signatures, arguments, awaited results and Promise-based calls |
| `MirelBridge`, `MirelErrorCode`, `SerializedMirelError` | Bridge and error types |
| `MainDiagnosticEvent`, `RendererDiagnosticEvent` | Local [diagnostics](performance.md#observe-synchronization) discriminated by `event.type` |

## Main · `@sovea/mirel/main`

`createStore(name, { state, actions?, version?, batching?, autoRegister?, onListenerError? })`
creates a MainStore. Use a plain object as the initial state. The name starts
with a letter and contains up to 128 letters, digits, dots, underscores or
hyphens. The version defaults to 1. The optional `actions(set, get)` factory
returns the handlers available to callers. Optional `batching` overrides the
runtime's default outbound batching policy for this store.

| Member | Behavior |
| --- | --- |
| `name`, `version`, `revision`, `disposed` | Store metadata. Revision starts at zero. |
| `getState()` | Read the current immutable state. |
| `set(partial)`, `set(recipe)` | Commit a shallow merge or synchronous draft and return the revision. |
| `subscribe(listener)` | Observe `(state, previousState)` and receive an unsubscribe function. |
| `actions.method(...args)`, `invoke(name, args, options?)` | Call a handler in Main. Direct invocation accepts `signal`, `source` and `commandId`. |
| `dispose()` | Release listeners and automatic registration permanently. |

`getActionContext()` returns `signal` and `source` inside a handler, including
after an `await`. It throws outside an action. See [actions](actions.md).

`createScopedStore(name, options)` accepts a state object or `state(scopeId)`,
an optional `actions(set, get, scopeId)` factory, `batching`, `idleTtlMs`, `onCreate` and
`onDispose`. Use `get(id)` to inspect an existing instance or
`getOrCreate(id)` to materialize it. The manager also exposes `has(id)`,
`keys()`, `evict(id)` and `dispose()`. See [scoped stores](scoped-stores.md).

### Runtime

`configureMain(options?)` configures the default runtime once, including stores
that auto-register before or after the call. For manual ownership, use
`autoRegister: false` and `createRuntime({ stores: [...] })`. The same IPC
endpoint can have only one active runtime per namespace.

| Option | Meaning |
| --- | --- |
| `stores` | Initial singleton stores and scoped managers |
| `namespace` | Channel namespace, default `mirel`. Match it in Preload. |
| `authorize` | Synchronous or async [access policy](security.md) |
| `batching` | Default strategy for stores without their own override: `'microtask'` by default, or `{ intervalMs, leading?, maxBatchSize? }` (`intervalMs` from 0 to 2,147,483,397 ms, optional immediate idle flush via `leading: true`, optional early flush cap via `maxBatchSize`) |
| `backpressure` | Sliding-window flow control protecting Main and slow/occluded Renderers. Enabled by default (`maxInFlight: 64`, `maxPendingCommits: 256`, `maxPendingChanges: 4096`, `onOverflow: 'resync'`, or `'disconnect'` to close with `SLOW_CONSUMER`). Set `false` to disable. |
| `onError` | Receives a `MirelRuntimeErrorEvent` for request, send or action errors |
| `diagnostics` | Receives a `MainDiagnosticEvent` for subscriptions, snapshot sends, batch flushes, backpressure transitions and renderer-initiated actions |
| `ipcMain` | Injected IPC implementation, usually supplied by Electron |

Both factories return a `MirelRuntime` with `register(store, { batching? }?)` (returns a disposer; registration `batching` takes precedence over store and runtime defaults),
`unregister(name)`, `disconnect(webContentsId)` and `dispose()`.

## Preload · `@sovea/mirel/preload`

`exposeBridge({ namespace?, key? })` exposes the fixed bridge once. The default
key is `__mirel__`. A custom namespace uses `__mirel_<namespace>__`
unless you supply a key. `createBridge({ namespace? })` returns the same
surface for [embedding in an existing API](getting-started.md#use-an-existing-preload-api).
Both functions accept no arguments for defaults.

## Renderer · `@sovea/mirel/renderer`

`createStore<typeof mainStore>(name, options?)` creates an independent handle.
Use `initialState` for a local fallback. Other options include `version`,
`bridge`, `transport`, `namespace`, `key` and `onListenerError`. A custom
transport takes precedence over bridge lookup.

| Member | Behavior |
| --- | --- |
| `getState()`, `getStatus()` | Read local data and synchronization status without subscribing. |
| `subscribe(fn)`, `subscribeStatus(fn)` | Observe current and previous values. Each returns a disposer. |
| `ready()` | Hold temporary demand until synchronized or rejected. |
| `actions.method(...args)` | Dispatch a typed action and return a Promise. |
| `invoke(name, args, { signal?, timeoutMs? })` | Call with optional cancellation and timeout. |
| `resync()` | Request a fresh snapshot while there is subscription demand. |
| `store`, `statusStore` | Read-only facades with `getState`, `getInitialState` and `subscribe`. |
| `dispose()` | Release this handle, rejecting its pending calls. |

`MirelStatus` contains `phase`, `revision` and an optional `error`. Phases are
`idle`, `subscribing`, `syncing`, `ready`, `resyncing`, `stale` and `disposed`.
During [recovery](renderer.md#connections-and-recovery), a `SYNC_FAILED`
error can include a reason in `error.data`.

| Reason | Meaning |
| --- | --- |
| `revision-timeout` | A known action revision has yet to arrive. The Mirror requests a fresh snapshot. |
| `request-timeout` | Neither the subscription reply nor its matching snapshot arrived in time. |
| `snapshot-timeout` | Main acknowledged the request but the matching snapshot did not arrive in time. |
| `revision-regression` | The recovered state falls behind a known revision of the same host. |
| `backpressure` | Main requested a fresh snapshot because this window fell past its paused backpressure budget. |

`createScopedStore<typeof mainManager>(name, options?)` accepts a per-ID
fallback factory or object and optional `idleReleaseMs`. The pool provides
`get(id)`, `has(id)`, `keys()`, `release(id)` and `dispose()`.

`configureRenderer(options)` sets defaults for `bridge`, `transport`,
`namespace` and `onListenerError`. Its optional `diagnostics` callback receives
`RendererDiagnosticEvent` measurements across the renderer, including handles
with explicit transports. `resetRendererConfig()` clears the configuration.
`createBridgeTransport({ bridge?, namespace?, key? })` creates a lazy Transport.

## React · `@sovea/mirel/react`

`createStore` returns a hook. Call it with an optional selector. It exposes
the handle's actions, read methods, subscriptions, `ready`, `resync` and
`dispose`. Its `.store` is the underlying renderer handle. Additional hooks
are `useReady()`, `useError()` and `useStatus(selector?)`. Wrap a selector in
`useShallow` to reuse shallowly equal selections.

`createScopedStore` returns a hook taking an ID before the selector. Use
`.scope(id)` for a bound hook or `.actions(id)` for calls. Both renderer
configuration functions are re-exported here. See [React](react.md).

## Testing · `@sovea/mirel/testing`

`createTestRuntime(options?)` accepts Main runtime options except `ipcMain`.
Use `.createWindow({ webContentsId?, url?, isMainFrame? })` for a virtual
window with its own transport. The environment also exposes `.runtime`,
`.createTransport()`, `.createStore()`, `.createScopedStore()` and `.dispose()`.
See [testing](testing.md).

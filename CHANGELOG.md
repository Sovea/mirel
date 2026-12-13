# Changelog

All notable changes to `@sovea/mirel` are documented here.

## [0.1.0] - Unreleased

### Added

- Main stores with typed actions, shallow partial fast-path updates, synchronous drafts, and optional per-document scopes (`createScopedStore`).
- Automatic registration, configurable async authorization, and explicit runtimes for isolated stores.
- Sandbox-compatible Preload bridge with `exposeBridge()` and `createBridge()` exposing a fixed surface with zero raw `ipcRenderer` access.
- Read-only renderer stores with shared subscriptions, revision contiguity, action barriers, snapshot recovery, and cancellable actions.
- Automatic subscription IDs isolating independent connections within the same window.
- Shared recovery for missing commits after action results, with bounded snapshot waits, host-epoch regression checks, and no automatic write retries.
- Sliding-window per-subscriber backpressure over a dedicated one-way acknowledgement channel, with in-place Range Commit squashing and automatic resync or `SLOW_CONSUMER` disconnect on overflow.
- Outbound commit batching (`'microtask'` or `{ intervalMs, leading?, maxBatchSize? }`) with per-store and per-registration overrides, alternating multi-field write pruning, compact `string/append` suffix deltas, and dual-end sliding-window `array/splice` fusion.
- Zero-cost opt-in Main and Renderer diagnostics for subscriptions, batching, backpressure transitions, action waits, and recovery.
- React selectors and status hooks built on `useSyncExternalStore` with built-in `useShallow`.
- In-memory multi-window test harness via `createTestRuntime()`.

See the [API reference](docs/api-reference.md) for entry points.

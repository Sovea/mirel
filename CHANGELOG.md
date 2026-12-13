# Changelog

All notable changes to `@sovea/mirel` are documented here.

## [0.1.0] - Unreleased

### Added

- Main stores with typed actions, partial updates, synchronous drafts and optional per-document scopes.
- Automatic registration, configurable authorization and explicit runtimes for isolated stores.
- A sandbox-compatible Preload bridge with `exposeBridge()` and `createBridge()`.
- Read-only renderer stores with shared subscriptions, revision tracking, snapshot recovery and cancellable actions.
- Automatic subscription IDs that isolate independent connections in the same window.
- Shared recovery for missing commits after action results, with bounded snapshot waits and no automatic write retries.
- Opt-in Main and Renderer diagnostics for subscriptions, batching, action waits and recovery.
- React selectors and status hooks built on `useSyncExternalStore`.
- In-memory integration tests via `createTestRuntime()`.
- Batched commits with compact string appends and array splices.

See the [API reference](docs/api-reference.md) for entry points.

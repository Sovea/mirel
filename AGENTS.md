# Mirel Repository Guidance

This file records Mirel's core architectural invariants and repository-specific verification rules. Detailed API, serialization, security, and protocol specs live in `docs/`—treat those and the automated checks as the source of truth rather than duplicating them here.

## Conventions

- Write documentation, source comments, test descriptions, release notes, and user-facing error messages in English.
- Keep comments brief and focused on intent, invariants, edge cases, or non-obvious workarounds.
- Use existing project terminology: `MainStore`, `MainScopedStore`, `MirelRuntime`, `Main`, `Preload`, `Renderer`, `Mirror`, `RendererStore`, `ReactStore`, `Snapshot`, `Commit`, `Range Commit`, `Change`, `revision`, `hostEpoch`, `streamId`, `subscriptionId`, and `action barrier`.

## Architecture and Core Invariants

Mirel shares typed state across Electron windows: Main is the single authoritative writer; each subscribed Renderer maintains a read-only `Mirror` over an abstract `Transport` and dispatches async action intents. Types flow from Main to Renderer via TypeScript `import type` with zero Main runtime code in Renderer bundles.

Preserve these load-bearing invariants:

1. **Single writer & read-only clients**: Renderers never submit state mutations; React hooks never expose `setState()`.
2. **Atomic commits & revision contiguity**: Each changed synchronous `set()` produces one atomic Commit with `revision = baseRevision + 1` (no-ops do not advance revision). Async actions are not transactions and do not roll back earlier commits on failure.
3. **Action barriers**: For subscribed Mirrors, an action Promise settles only after Main finishes and the local Mirror reaches at least `visibleThroughRevision` (for both success and failure, unless cancelled or timed out). Unsubscribed handles may run one-shot actions without a Snapshot. Write actions are never auto-retried.
4. **Delta sync & fail-closed recovery**: Steady-state sync sends semantic Changes (optionally batched and squashed into contiguous Range Commits), never full Snapshots. Never conceal a revision gap—recover via Snapshot or fail closed to `stale`.
5. **Stream & request isolation**: Discard messages with stale `hostEpoch`, `streamId`, or `requestId`; scope lifecycle messages (`SUBSCRIBE`, `RESYNC`, `UNSUBSCRIBE`, `SNAPSHOT`, `STREAM_CLOSED`) by `subscriptionId`.
6. **Boundary-matched validation**: Validate initial state, Snapshots, action args (Preload and Main), and results in a single pass. Validate fine-grained Commits in `O(path.length)` without full-state re-scans or steady-state deep freezing.
7. **Security & lifecycle boundaries**: Preload exposes only a fixed, minimal bridge (never `ipcRenderer`, channel names, or Electron events). Main enforces main-frame-only requests by default (`authorize` may only tighten access), never sends Main stack traces by default, and cleans up subscriptions and in-flight actions on WebContents destroy, crash, or cross-document navigation.
8. **Package & type boundaries**: `@sovea/mirel` and `/renderer` have zero runtime dependencies; React appears only in `/react`; `/preload` builds as a self-contained bundle with zero relative imports; public declarations must never leak internal capture-engine or private wire types.
9. **Zero-cost opt-in diagnostics**: Keep `diagnostics` metadata-only and avoid clock/allocation overhead on sync hot paths when disabled.
10. **Protocol stability**: Keep `PROTOCOL_VERSION = 1` and the Preload bridge surface stable unless a task explicitly calls for a protocol change. Scoped stores multiplex over the same protocol using `${scopeName}:${scopeId}` and must enforce authorization before lazy materialization.

## Verification

- `pnpm check` runs the full local gate: Biome lint/format, `tsdown` build, `tsc --noEmit`, documentation example typecheck (`pnpm test:docs`), unit/property/React tests, and export/`publint`/`attw` checks.
- Standalone `pnpm typecheck` requires `pnpm build` first (E2E fixtures import built package declarations).
- Every fenced `ts` / `tsx` code block in `README.md` and `docs/` must start with a `// path/file.ts` comment so `pnpm test:docs` can compile it.
- Run `pnpm test:e2e` (prefix with `xvfb-run --auto-servernum` on headless Linux) when changing Electron integration, Preload, or protocol behavior.
- Run `pnpm bench` (and `pnpm bench:electron` for IPC delivery) when making or claiming performance changes.

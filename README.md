# Mirel

[![CI](https://github.com/Sovea/mirel/actions/workflows/ci.yml/badge.svg)](https://github.com/Sovea/mirel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**One state. Every window.**

Mirel keeps state synchronized across Electron windows without hand-rolled IPC channels or duplicate schemas. Define a store once in Main, expose a single fixed Preload bridge, and read a typed local mirror from every window.

![Adjusting lighting, exposure, and grid in the floating Inspector window updates the Canvas window live while local drafts stay isolated until applied.](https://raw.githubusercontent.com/Sovea/mirel/main/examples/multi-window-react/sync.gif)

*In the [two-window studio example](https://github.com/Sovea/mirel/tree/main/examples/multi-window-react#readme), Inspector changes sync to Canvas through Main in ~0.3–0.5 ms with ~300-byte deltas, local title drafts stay in Canvas until applied, and long exports cancel cleanly without blocking sibling windows.*

[Run the studio example](https://github.com/Sovea/mirel/tree/main/examples/multi-window-react#readme) · [Quick start](#quick-start) · [API reference](docs/api-reference.md)

## Why Mirel

Sharing state between Electron windows looks simple until the edge cases arrive: a second window opens mid-write, an action returns before its broadcast arrives, a minimized window falls behind a burst of updates, or IPC types drift across Main, Preload, and Renderer.

Mirel handles those boundaries in one small engine:

- **Single authoritative writer**: Main owns every mutation and assigns contiguous revisions. Renderers read local snapshots and call async actions; React hooks never expose `setState()`.
- **Zero contract boilerplate**: Action arguments, return values, and selectors flow from Main to Renderer via TypeScript `import type`, with zero Main code bundled into Renderers.
- **Delta sync with fail-closed recovery**: Steady updates send compact changes (`prop/set`, `array/splice`, `string/append`) squashed per batch, never full snapshots. Missing updates recover automatically or fail closed to `stale`.
- **Built for multi-window production**: Sliding-window flow control protects Main from slow or occluded windows, per-store `batching` separates UI stores from high-frequency streams, and `createScopedStore` isolates per-document or per-tab state with idle eviction.
- **Minimal, sandbox-safe footprint**: `@sovea/mirel` and `/renderer` have zero runtime dependencies; `/preload` ships as a self-contained CommonJS bundle exposing no `ipcRenderer` or raw channels.

## Install

```sh
pnpm add @sovea/mirel
```

Requires Electron 28 or later. The React entry point supports React 18 and 19.
For Vue, Svelte, Solid, or plain TypeScript, use the [renderer API](docs/renderer.md) directly.

## Quick start

In an existing Electron app, open two windows with the same Preload script and
React view. This example assumes both windows load trusted app content with
context isolation enabled. [Configure access](docs/security.md) before exposing
privileged actions or private data.

### 1. Define the store in Main

```ts
// main/counter.ts
import { createStore } from '@sovea/mirel/main'

export const counter = createStore('counter', {
  state: { count: 0 },
  actions: (set, get) => ({
    increment() {
      set({ count: get().count + 1 })
      return get().count
    },
  }),
})
```

Import the module once in your Main entry point before creating windows.
The store registers automatically when the module loads.

```ts
// main/index.ts
import './counter'
```

### 2. Expose the bridge in Preload

```ts
// preload.ts
import { exposeBridge } from '@sovea/mirel/preload'

exposeBridge()
```

Bundle Preload as CommonJS with `electron` external for sandboxed windows.
Renderers discover the default bridge automatically.
[Already have a Preload API?](docs/getting-started.md#use-an-existing-preload-api)

### 3. Read and act from every window

```tsx
// renderer/Counter.tsx
import { createStore } from '@sovea/mirel/react'
import type { counter } from '../main/counter'

export const useCounter = createStore<typeof counter>('counter', {
  initialState: { count: 0 },
})

export function Counter() {
  const count = useCounter((state) => state.count)
  const ready = useCounter.useReady()

  return (
    <button
      type="button"
      disabled={!ready}
      onClick={() => useCounter.actions.increment().catch(console.error)}
    >
      Count: {count}
    </button>
  )
}
```

Click the button in either window and both counters advance together. Awaiting an action in a subscribed window resolves only after Main finishes and that window's local mirror reflects the committed revision.

## What belongs in a shared store?

Share workspace preferences, active selections, inspector settings, task queues, or download progress. Keep form drafts, hover state, and local loading or cancel controls inside the window that owns them. For one-off queries with no shared state, direct IPC is often simpler.

## Guides

| I want to… | Read |
| --- | --- |
| Set up Electron, Preload, and TypeScript | [Getting started](docs/getting-started.md) |
| Select data and handle synchronization errors | [React](docs/react.md) |
| Subscribe without React or use a custom transport | [Renderer](docs/renderer.md) |
| Update nested state or cancel async work | [Actions and cancellation](docs/actions.md) |
| Isolate documents, editors, or tabs | [Scoped stores](docs/scoped-stores.md) |
| Restrict callers and validate arguments | [Access control](docs/security.md) |
| Test multiple windows in Node.js | [Testing](docs/testing.md) |
| Choose data types, batching, and flow control | [Serialization](docs/serialization.md) · [Performance](docs/performance.md) |
| Look up methods and options | [API reference](docs/api-reference.md) |

For internals, read [architecture](docs/architecture.md) and the [wire protocol](docs/wire-protocol.md).

## Development

```sh
pnpm install
pnpm check
pnpm test:e2e
pnpm bench
```

[Contributing](https://github.com/Sovea/mirel/blob/main/CONTRIBUTING.md) · [Report a vulnerability](https://github.com/Sovea/mirel/blob/main/SECURITY.md) · [MIT license](LICENSE)

# Mirel

[![CI](https://github.com/Sovea/mirel/actions/workflows/ci.yml/badge.svg)](https://github.com/Sovea/mirel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**One state. Every window.**

Mirel shares typed state across Electron windows. Define a store in Main.
Each window reads a local copy and calls actions to change the shared state.

![A task added in Window A appears in both windows. Checking it in Window B updates both lists.](examples/multi-window-react/sync.gif)

[Run the two-window example](examples/multi-window-react/README.md) · [Quick start](#quick-start) · [API reference](docs/api-reference.md)

- Infer action arguments, results and selectors from Main with `import type`.
- Send changes after the initial snapshot. [Recover missing updates](docs/renderer.md#connections-and-recovery) when a revision gap or an action result reveals them.
- Await an action in a subscribed window to read its committed changes locally.
- Share a subscription when React and plain JavaScript use the same store and connection.
- Give each document or workspace its own store with `createScopedStore`.

## Install

```sh
pnpm add @sovea/mirel
```

Use Electron 28 or later. The React entry point supports React 18 and 19.
For other frameworks, use the [renderer API](docs/renderer.md) without React.

## Quick start

In an existing Electron app, open two windows with the same Preload script and
React view. This example assumes both windows load trusted app content with
context isolation enabled. [Configure access](docs/security.md) before exposing
privileged actions or private data.

### 1. Define the counter in Main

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

Import this module once in your Main entry point before opening windows.
The store registers automatically when the module runs.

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

Bundle the Preload script as CommonJS with `electron` external for sandboxed
windows. The renderer finds the default bridge automatically.
[Already have a Preload API?](docs/getting-started.md#use-an-existing-preload-api)

### 3. Render the counter in both windows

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

Click the button in either window. Both counters advance. The initial value
is a local fallback until the first snapshot arrives. Only Main writes to the
store, and every remote action returns a Promise.

## What belongs in a shared store?

Share a task list, download progress or application preferences. Keep a draft
input, hover state and the button that cancels a local request in the window
that owns them. For a one-time request with no shared state, direct IPC may
be enough.

## Guides

| I want to… | Read |
| --- | --- |
| Set up Electron, Preload and TypeScript | [Getting started](docs/getting-started.md) |
| Select data and handle synchronization errors | [React](docs/react.md) |
| Subscribe without React or use a custom transport | [Renderer](docs/renderer.md) |
| Update nested state or cancel work | [Actions and cancellation](docs/actions.md) |
| Isolate documents or tabs | [Scoped stores](docs/scoped-stores.md) |
| Restrict callers and validate arguments | [Access control](docs/security.md) |
| Test two windows in Node.js | [Testing](docs/testing.md) |
| Choose data types and batch updates | [Serialization](docs/serialization.md) · [Performance](docs/performance.md) |
| Look up methods and options | [API reference](docs/api-reference.md) |

For implementation details, see [architecture](docs/architecture.md) and the
[private wire protocol](docs/wire-protocol.md).

## Development

```sh
pnpm install
pnpm check
pnpm test:e2e
pnpm bench
```

[Contributing](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md) · [MIT license](LICENSE)

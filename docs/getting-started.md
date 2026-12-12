# Connect an Electron app

Follow the [counter quick start](../README.md#quick-start) in an existing app,
or [run the two-window example](../examples/multi-window-react/README.md).
The store name and version must match in Main and every renderer. Import the
Main module at runtime in Main and use `import type` from the renderer.

## Load the bridge

Point each BrowserWindow's `webPreferences.preload` at the absolute path of
the built Preload file. Use `contextIsolation: true`, `sandbox: true` and
`nodeIntegration: false`. For a sandboxed Preload, bundle the library into
the script and leave `electron` external. With esbuild, for example, run

```sh
esbuild preload.ts --bundle --platform=node --format=cjs --external:electron --outfile=dist/preload.cjs
```

Calling `exposeBridge()` once in Preload creates `window.__mirel__`.
The default renderer looks it up lazily. No global TypeScript declaration
is needed when you let the library do the lookup.

## Use an existing Preload API

If your app already exposes `window.api`, add a property to that **same**
object. Use this setup in place of `exposeBridge()`.

```ts
// preload/embedded.ts
import { contextBridge } from 'electron'
import { createBridge } from '@sovea/mirel/preload'

contextBridge.exposeInMainWorld('api', { mirel: createBridge() })
```

Include this declaration in your renderer project. If you already declare
`Window.api`, add the field to its existing type.

```ts
// renderer/window.ts
import type { MirelBridge } from '@sovea/mirel'

declare global {
  interface Window {
    readonly api: { readonly mirel: MirelBridge }
  }
}
```

Configure the renderer before the first subscription or action.

```ts
// renderer/configure.ts
import { configureRenderer } from '@sovea/mirel/renderer'

configureRenderer({ bridge: () => window.api.mirel })
```

## Separate TypeScript projects

If the renderer cannot reference Main source files, put a type-only description
in a module both projects can import. Use `satisfies` on the Main store to
catch mismatched state or actions. No shared runtime registration is required.

```ts
// shared/counter.ts
import type { StoreLike } from '@sovea/mirel'

export type CounterStore = StoreLike<'counter', { count: number }, { increment(): number }>
```

```ts
// main/verify-counter.ts
import { counter } from './counter'
import type { CounterStore } from '../shared/counter'

counter satisfies CounterStore
```

Use `createStore<CounterStore>('counter')` in the renderer. The corresponding
helper for scoped stores is `ScopedStoreLike`. Type-only descriptions do not
validate data at runtime. [Validate action arguments in Main](security.md).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Bridge unavailable | Check the built Preload path, bundler externals and global key. |
| Store missing | Ensure the Main module runs before windows load. A type import alone is erased. |
| Contract mismatch | Align the store's `version` option in both processes. Rebuild Main, Preload and Renderer together. |
| Invalid hook call when linking locally | Ensure one React installation. In Vite, try `resolve: { dedupe: ['react', 'react-dom'] }`. |

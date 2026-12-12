# Subscribe without React

Use `@sovea/mirel/renderer` from a plain DOM view or another framework.
The entry point has no runtime dependencies. This example uses the
[Main counter](../README.md#1-define-the-counter-in-main) and default Preload bridge.

```ts
// renderer/counter-view.ts
import { createStore } from '@sovea/mirel/renderer'
import type { counter } from '../main/counter'

export function mountCounter(button: HTMLButtonElement) {
  const store = createStore<typeof counter>('counter')
  const render = () => {
    button.textContent = String(store.getState()?.count ?? '…')
    button.disabled = store.getStatus().phase !== 'ready'
  }
  const increment = () => store.actions.increment().catch(console.error)
  const stop = store.subscribe(render)
  const stopStatus = store.subscribeStatus(render)
  render()
  button.addEventListener('click', increment)

  return () => {
    button.removeEventListener('click', increment)
    stop()
    stopStatus()
    store.dispose()
  }
}
```

`subscribe` and `subscribeStatus` listen for changes. Read the current value
once on mount too, since a sibling may already have synchronized the store.
Treat state as immutable. Use `await store.ready()` for a temporary read, or
keep a subscription for continuing updates. The last unsubscribe takes effect
after one macrotask.

## Connections and recovery

By default, each store resolves the Preload bridge on first use. Use
`configureRenderer({ bridge })` for an embedded API or pass
`{ transport }` to a store for a specific connection. Custom transports
implement `request(request)` and `listen(listener)` with opaque messages.
Reuse the same transport object to share a subscription. See the
[in-memory test example](testing.md).

A gap in the revision stream triggers a fresh snapshot. If recovery fails,
the phase becomes `stale`. With an active subscription, call `resync()`
and wait for `ready()` to recover. A new subscription can also restart
synchronization. A disposed handle is final. Create another handle to resume.

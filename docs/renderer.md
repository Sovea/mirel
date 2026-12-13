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

A gap between revisions triggers a fresh snapshot immediately. A subscribed
window can also detect a missing final update from an action result. If the
local revision still lags after the normal batch interval plus 250 ms, the
shared Mirror requests a snapshot. All handles on that Mirror share one
recovery. Mirel never repeats the write.

Each subscription or recovery request allows 30 seconds for a reply or
snapshot, including time spent in Main's access policy. A successful reply
starts a separate 5-second wait if the snapshot is still missing. Losing
an acknowledged initial snapshot triggers one recovery request. Losing the
recovery snapshot or getting no response at all leaves the Mirror `stale`
and rejects pending work. Background windows may run timers late.

With an active subscription, call `resync()` and await `ready()` to recover
from `stale`. A new subscription can also restart synchronization. A disposed
handle is final. Create another handle to resume.

A window observing someone else's write receives no action result. If it
misses the last update, it may still report `ready` until a later commit
reveals the gap. If freshness matters when returning to a window, refresh
the relevant subscribed store on resume. Each refresh downloads a snapshot.

## Refresh when a window becomes visible

Attach this helper while your view holds a subscription. Pass a minimum
interval in milliseconds if the view can tolerate skipping a refresh on
quick switches. Pass zero to refresh on every return. A stale connection
can always try again.

```ts
// renderer/refresh-on-return.ts
import type { RendererStore } from '@sovea/mirel/renderer'

export function refreshOnReturn(
  client: Pick<RendererStore, 'getStatus' | 'resync'>,
  minIntervalMs: number,
) {
  let lastRefresh = -Infinity
  function refresh() {
    if (document.visibilityState !== 'visible') return
    const { phase } = client.getStatus()
    if (phase !== 'ready' && phase !== 'stale') return
    const now = performance.now()
    if (phase === 'ready' && now - lastRefresh < minIntervalMs) return
    lastRefresh = now
    client.resync()
  }
  document.addEventListener('visibilitychange', refresh)
  return () => document.removeEventListener('visibilitychange', refresh)
}
```

Use the store's status subscription to handle recovery failures. Remove
the listener when the view unmounts. This policy depends on visibility
changes, so it cannot detect a lost final update in a continuously visible
window.

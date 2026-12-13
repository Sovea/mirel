# Actions and cancellation

Main owns the state. Use `set({ count: 1 })` for a shallow merge or a
synchronous draft recipe for nested changes. Each changed `set` commits once.
A no-op leaves the revision unchanged. A draft recipe cannot return a
replacement, await work or call `set` on its own store.

## What does awaiting an action guarantee?

With a live subscription, a handler's result or error reaches the caller
after the local state reflects at least the revision reported by Main.
A later write may already be visible. Other windows and React paint can
still be catching up. Caller cancellation, timeouts or connection failure
can end the wait early.

```ts
// renderer/increment.ts
import { useCounter } from './Counter'

export async function incrementAndRead() {
  const stop = useCounter.subscribe(() => {})
  try {
    await useCounter.ready()
    const result = await useCounter.actions.increment()
    return { result, visibleCount: useCounter.getState().count }
  } finally {
    stop()
  }
}
```

A handle without a subscription can call an action and receive its result
without downloading a snapshot. In that case, rely on the return value.
A failed transport can leave the outcome uncertain. Mirel never retries
a write automatically.

If Main replies before the local update arrives, the subscribed window can
[recover a missing commit](renderer.md#connections-and-recovery) from a fresh
snapshot. This also applies when a handler writes and then throws. The
recovery timer starts only after a result arrives. Use `invoke` with
`timeoutMs` to limit the entire call, including the wait for Main to reply.

## Send a selection in one action

If the user marks a selection as read, send the selected IDs together.
One handler can check the whole selection before writing, and one `set`
can commit the change atomically. With per-message permissions, check
access to every ID in Main before calling `set`.

```ts
// main/inbox.ts
import { createStore } from '@sovea/mirel/main'

export const inbox = createStore('inbox', {
  state: { unread: new Set(['a', 'b', 'c']) },
  actions: (set, get) => ({
    markRead(ids: string[]) {
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
        throw new Error('Expected an array of message IDs.')
      }
      set(draft => {
        for (const id of ids) draft.unread.delete(id)
      })
      return get().unread.size
    },
  }),
})
```

```ts
// renderer/inbox.ts
import { createStore } from '@sovea/mirel/renderer'
import type { inbox } from '../main/inbox'

const client = createStore<typeof inbox>('inbox')
export const markSelectionRead = (ids: string[]) => client.actions.markRead(ids)
```

Keep independent actions when items have separate cancellation, result
or retry requirements. Main's [batching interval](performance.md#batch-deliberately)
groups outgoing updates. Each incoming action still incurs its own request.

## Cancel work in Main

Pass an `AbortSignal` or a positive `timeoutMs` to `invoke`. Main creates its
own signal for the handler. Pass it to cancellable operations and commit
when the work succeeds.

```ts
// main/imports.ts
import { setTimeout as delay } from 'node:timers/promises'
import { createStore, getActionContext } from '@sovea/mirel/main'

export const imports = createStore('imports', {
  state: { names: [] as string[] },
  actions: (set) => ({
    async loadSample() {
      const { signal } = getActionContext()
      await delay(3000, undefined, { signal })
      set((draft) => {
        draft.names.push('Sample')
      })
    },
  }),
})
```

```ts
// renderer/imports.ts
import { createStore } from '@sovea/mirel/renderer'
import type { imports } from '../main/imports'

const client = createStore<typeof imports>('imports')

export function loadSample(signal: AbortSignal) {
  return client.invoke('loadSample', [], { signal, timeoutMs: 5000 })
}
```

The caller rejects immediately with `ABORTED` or `TIMEOUT`. For a dispatched
action still awaiting a reply, Mirel also requests cancellation in Main.
Delivery is best effort. Once Main accepts cancellation,
later writes from that action fail, including writes inside `finally`.
Keep the pending indicator in the calling window and clear it there. See the
[two-window example](../examples/multi-window-react/README.md).

Async actions may interleave. A failure or cancellation leaves earlier
commits intact. External side effects need their own cancellation policy.

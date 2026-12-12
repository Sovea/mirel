# Select shared state in React

The [quick start](../README.md#quick-start) creates a hook once at module
scope. Read a field inside a component with `useCounter(s => s.count)`.
Calling `useCounter.actions.increment()` on its own does not subscribe the
component to state.

## Select several fields

A selector that returns a new object each time needs a stable snapshot.
Wrap it in `useShallow` to reuse the previous result when its fields compare
equal. Select a primitive directly when you need just one value.

```tsx
// renderer/Summary.tsx
import { useShallow } from '@sovea/mirel/react'
import { useCounter } from './Counter'

export function Summary() {
  const { count, even } = useCounter(
    useShallow((state) => ({ count: state.count, even: state.count % 2 === 0 })),
  )
  const ready = useCounter.useReady()
  const error = useCounter.useError()

  if (error) {
    return <button onClick={() => useCounter.resync()}>Reconnect ({error.code})</button>
  }
  if (!ready) return <span>Loading counter…</span>
  return <span>{count} is {even ? 'even' : 'odd'}</span>
}
```

`initialState` supplies a local fallback. Omit it to get `State | undefined`
until the first snapshot. After disconnection, the last value may still be
available. Use `useReady()` to distinguish a current value from a stale one.

`useStatus(s => s.phase)` tracks phase changes without rerendering on every
revision. `useError()` reports synchronization errors. Handle an individual
action's rejection with `try/catch` or `.catch()` on its Promise.

## Ownership

React manages the lifetime of each hook subscription. Avoid calling
`dispose()` when one component unmounts if other components share the hook.
A React hook and a [renderer store](renderer.md) for the same connection,
name, version and scope share the local synchronized state. Each handle owns
its fallback and pending actions.

## Using a local store alongside Mirel

Keep a search query in React state or an existing local store such as
Zustand. Read shared tasks from a Mirel hook and call Main actions to change
them. Avoid copying the task list into a second store in each window.

Mirel implements its own store API and `useShallow`. React subscriptions use
`useSyncExternalStore`. A Mirel hook has no renderer-side `setState` and
does not accept Zustand middleware.

# Give each document its own store

Use a scoped store when opening a document should download only that
document. Two windows using the same ID share a Main store. Different
IDs have independent state, subscriptions and revisions.

```ts
// main/documents.ts
import { createScopedStore } from '@sovea/mirel/main'

export const documents = createScopedStore('document', {
  state: (id) => ({ id, text: '' }),
  actions: (set) => ({
    append(chunk: string) {
      if (typeof chunk !== 'string') throw new TypeError('Expected text')
      set((draft) => {
        draft.text += chunk
      })
    },
  }),
})
```

```tsx
// renderer/Document.tsx
import { createScopedStore } from '@sovea/mirel/react'
import type { documents } from '../main/documents'

const useDocument = createScopedStore<typeof documents>('document', {
  initialState: (id) => ({ id, text: '' }),
  idleReleaseMs: 30_000,
})

export function Document({ id }: { id: string }) {
  const doc = useDocument.scope(id)
  const text = doc((state) => state.text)
  const ready = doc.useReady()
  return (
    <button disabled={!ready} onClick={() => doc.actions.append('!').catch(console.error)}>
      {text || 'Append a character'}
    </button>
  )
}
```

You can also select with `useDocument(id, s => s.text)` and call
`useDocument.actions(id).append('!')`. Without React, call `pool.get(id)` on
the [renderer](renderer.md) pool.

## Lifetime and access

- Use 1–128 characters from letters, digits, dots, underscores and hyphens for IDs.
- Main authorizes a request for `document:<id>` before creating a missing
  instance. Validate access to that specific ID in your [policy](security.md).
- Renderer `idleReleaseMs` releases an unused local handle. Calling
  `release(id)` does this explicitly. Other handles can keep syncing.
- Main `idleTtlMs` can evict an instance after the last subscription and
  action leave. Omit it to retain state until eviction or disposal. Eviction
  discards in-memory changes. Persist them separately if they must survive.

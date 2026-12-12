import type { ScopedStoreLike, StoreLike } from '@sovea/mirel'

export type E2EStoreState = {
  count: number
  other: number
  items: string[]
  map: Map<string | null, number>
  set: Set<string>
  updatedAt: Date
  bytes: Uint8Array
}

export type E2EStore = StoreLike<
  'e2e-store',
  E2EStoreState,
  {
    increment(amount: number): number
    setOther(value: number): void
    prependItem(item: string): void
    updateCollections(): void
    denied(): void
    wait(): Promise<void>
  }
>

export type E2EDocState = {
  id: string
  text: string
  edits: number
}

export type E2EDocStore = ScopedStoreLike<
  'e2e-doc',
  E2EDocState,
  {
    append(chunk: string): string
  }
>

export function createInitialE2EState(): E2EStoreState {
  return {
    count: 0,
    other: 0,
    items: [],
    map: new Map<string | null, number>(),
    set: new Set<string>(),
    updatedAt: new Date(0),
    bytes: new Uint8Array([1, 2]),
  }
}

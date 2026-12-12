import { expectTypeOf, test } from 'vitest'
import type { ScopedStoreState, StoreState } from '../src'
import { createScopedStore as createMainScopedStore, createStore as createMainStore } from '../src/main'
import { createScopedStore as createReactScopedStore, createStore as createReactStore } from '../src/react'
import {
  createScopedStore as createRendererScopedStore,
  createStore as createRendererStore,
} from '../src/renderer'

interface ExplicitState {
  count: number
  labels: string[]
  meta: Map<string, { ok: boolean }>
}

test('import-type store sharing checks store name, state, optional initialState, and bound action return types', () => {
  const initialState: ExplicitState = { count: 0, labels: [], meta: new Map() }
  const mainStore = createMainStore('typed', {
    autoRegister: false,
    state: initialState,
    actions: (set, get) => ({
      increment(amount = 1) {
        set({ count: get().count + amount })
        return get().count
      },
      async fetchLabels() {
        return get().labels
      },
    }),
  })
  type TypedStore = typeof mainStore

  expectTypeOf<StoreState<TypedStore>>().toEqualTypeOf<ExplicitState>()
  expectTypeOf(mainStore.name).toEqualTypeOf<'typed'>()
  expectTypeOf(mainStore.actions.increment).returns.toEqualTypeOf<Promise<number>>()
  expectTypeOf(mainStore.actions.fetchLabels).returns.toEqualTypeOf<Promise<string[]>>()

  if (false as boolean) {
    // Renderer with initialState -> non-nullable State
    const rendererWithInit = createRendererStore<TypedStore>('typed', { initialState })
    expectTypeOf(rendererWithInit.getState()).toEqualTypeOf<ExplicitState>()
    expectTypeOf(rendererWithInit.actions.increment).returns.toEqualTypeOf<Promise<number>>()

    // Renderer without initialState -> State | undefined
    const rendererWithoutInit = createRendererStore<TypedStore>('typed')
    expectTypeOf(rendererWithoutInit.getState()).toEqualTypeOf<ExplicitState | undefined>()

    // React with initialState -> non-nullable State & read-only hook
    const useTyped = createReactStore<TypedStore>('typed', { initialState })
    expectTypeOf(useTyped).not.toHaveProperty('setState')
    expectTypeOf(useTyped()).toEqualTypeOf<ExplicitState>()
    expectTypeOf(useTyped((s) => s.count)).toEqualTypeOf<number>()
    expectTypeOf(useTyped.useReady()).toEqualTypeOf<boolean>()
    expectTypeOf(useTyped.useStatus((s) => s.phase)).toEqualTypeOf<
      'idle' | 'subscribing' | 'syncing' | 'ready' | 'stale' | 'resyncing' | 'disposed'
    >()
    expectTypeOf(useTyped.actions.increment).returns.toEqualTypeOf<Promise<number>>()

    // React without initialState -> State | undefined
    const useTypedOptional = createReactStore<TypedStore>('typed')
    expectTypeOf(useTypedOptional((s) => s?.count)).toEqualTypeOf<number | undefined>()

    // @ts-expect-error mismatched store name literal must be rejected at compile time
    createReactStore<TypedStore>('wrong-name', { initialState })
  }
})

test('Main createStore rejects non-SyncValue fields at compile time', () => {
  if (false as boolean) {
    createMainStore('bad-fn', {
      state: {
        // @ts-expect-error functions are not valid SyncValues
        fn: () => {},
      },
    })
    createMainStore('bad-symbol', {
      state: {
        // @ts-expect-error symbols are not valid SyncValues
        sym: Symbol('x'),
      },
    })
    createMainStore('bad-map', {
      state: {
        // @ts-expect-error Map keys must be SyncPrimitive
        map: new Map<object, number>(),
      },
    })
    createMainStore('bad-set', {
      state: {
        // @ts-expect-error Set members must be SyncPrimitive
        set: new Set<object>(),
      },
    })
  }
})

test('scoped stores preserve strong state, action, scope name, and .scope(id) types across Main, Renderer, and React', () => {
  const mainDocs = createMainScopedStore('doc', {
    autoRegister: false,
    state: (scopeId) => ({
      id: scopeId,
      content: '',
      revisionCount: 0,
    }),
    actions: (set, get) => ({
      append(chunk: string) {
        set((draft) => {
          draft.content += chunk
          draft.revisionCount += 1
        })
        return get().revisionCount
      },
    }),
  })
  type DocStore = typeof mainDocs

  expectTypeOf<ScopedStoreState<DocStore>>().toEqualTypeOf<{
    id: string
    content: string
    revisionCount: number
  }>()
  expectTypeOf(mainDocs.name).toEqualTypeOf<'doc'>()

  if (false as boolean) {
    const rendererDocs = createRendererScopedStore<DocStore>('doc', {
      initialState: (id) => ({ id, content: '', revisionCount: 0 }),
    })
    expectTypeOf(rendererDocs.get('a').getState().content).toEqualTypeOf<string>()
    expectTypeOf(rendererDocs.get('a').actions.append).returns.toEqualTypeOf<Promise<number>>()

    const rendererDocsOpt = createRendererScopedStore<DocStore>('doc')
    expectTypeOf(rendererDocsOpt.get('a').getState()).toEqualTypeOf<
      { id: string; content: string; revisionCount: number } | undefined
    >()

    const useDoc = createReactScopedStore<DocStore>('doc', {
      initialState: (id) => ({ id, content: '', revisionCount: 0 }),
    })
    expectTypeOf(useDoc('a', (s) => s.revisionCount)).toEqualTypeOf<number>()
    expectTypeOf(useDoc('a').id).toEqualTypeOf<string>()
    expectTypeOf(useDoc.useReady('a')).toEqualTypeOf<boolean>()
    expectTypeOf(useDoc.actions('a').append).returns.toEqualTypeOf<Promise<number>>()

    const boundDoc = useDoc.scope('a')
    expectTypeOf(boundDoc((s) => s.content)).toEqualTypeOf<string>()
    expectTypeOf(boundDoc.actions.append).returns.toEqualTypeOf<Promise<number>>()

    // @ts-expect-error mismatched scoped store name literal must be rejected at compile time
    createReactScopedStore<DocStore>('other')
  }
})

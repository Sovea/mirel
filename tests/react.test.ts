// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, createElement } from 'react'
import { afterEach, describe, expect, test } from 'vitest'
import {
  createScopedStore as createMainScopedStore,
  createStore as createMainStore,
  getActionContext,
} from '../src/main'
import {
  configureRenderer,
  createScopedStore,
  createStore,
  resetRendererConfig,
  useShallow,
} from '../src/react'
import { createTestRuntime } from '../src/testing'

afterEach(() => {
  cleanup()
  resetRendererConfig()
})

describe('@sovea/mirel/react', () => {
  test('is read-only, selector-precise, supports built-in useShallow, useReady, useError, and is StrictMode-safe', async () => {
    const mainStore = createMainStore('react-store', {
      autoRegister: false,
      state: { count: 0, other: 0, label: 'a', updatedAt: new Date(100) },
      actions: (set, get) => ({
        increment(amount: number) {
          set({ count: get().count + amount })
          return get().count
        },
        setOther(value: number) {
          set({ other: value })
        },
        touchDate(ms: number) {
          set({ updatedAt: new Date(ms) })
        },
      }),
    })
    type MainReactStore = typeof mainStore

    const env = createTestRuntime({ stores: [mainStore] })
    const useCounter = createStore<MainReactStore>('react-store', {
      initialState: { count: 0, other: 0, label: 'a', updatedAt: new Date(100) },
      transport: env.createTransport(),
    })
    expect('setState' in useCounter).toBe(false)

    let countRenders = 0
    let readyRenders = 0
    let shallowRenders = 0

    function CountView() {
      countRenders += 1
      const count = useCounter((s) => s.count)
      return createElement('div', { 'data-testid': 'count' }, String(count))
    }

    function ReadyView() {
      readyRenders += 1
      const ready = useCounter.useReady()
      const err = useCounter.useError()
      return createElement('div', { 'data-testid': 'ready' }, `${ready}:${err?.code ?? 'none'}`)
    }

    function ShallowView() {
      shallowRenders += 1
      const pair = useCounter(useShallow((s) => ({ count: s.count, label: s.label, updatedAt: s.updatedAt })))
      return createElement(
        'div',
        { 'data-testid': 'pair' },
        `${pair.count}:${pair.label}:${pair.updatedAt.getTime()}`,
      )
    }

    const rendered = render(
      createElement(
        StrictMode,
        null,
        createElement(CountView),
        createElement(ReadyView),
        createElement(ShallowView),
      ),
    )

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true:none'))
    expect(screen.getByTestId('count').textContent).toBe('0')
    expect(screen.getByTestId('pair').textContent).toBe('0:a:100')

    const countBefore = countRenders
    const readyBefore = readyRenders
    const shallowBefore = shallowRenders

    await act(async () => {
      await useCounter.actions.setOther(99)
    })
    expect(countRenders).toBe(countBefore)
    expect(readyRenders).toBe(readyBefore)
    expect(shallowRenders).toBe(shallowBefore)

    await act(async () => {
      await useCounter.actions.increment(3)
    })
    expect(screen.getByTestId('count').textContent).toBe('3')
    expect(screen.getByTestId('pair').textContent).toBe('3:a:100')
    expect(readyRenders).toBe(readyBefore)

    // Date change must NOT be falsely considered shallow-equal by built-in useShallow!
    await act(async () => {
      await useCounter.actions.touchDate(200)
    })
    expect(screen.getByTestId('pair').textContent).toBe('3:a:200')

    const phases: string[] = []
    const unsubStatus = useCounter.subscribeStatus((status) => phases.push(status.phase))
    expect(useCounter.getStatus().phase).toBe('ready')
    unsubStatus()

    rendered.unmount()
    await waitFor(() => expect(useCounter.getStatus().phase).toBe('stale'))
    env.dispose()
  })

  test('supports zero-prop module-level hooks rewired per test via configureRenderer({ transport })', async () => {
    const store1 = createMainStore('module-counter', {
      autoRegister: false,
      state: { count: 10 },
      actions: (set, get) => ({
        add(n: number) {
          set({ count: get().count + n })
          return get().count
        },
      }),
    })
    type ModuleCounter = typeof store1

    // Created once at module scope with ZERO transport options!
    const useModuleCounter = createStore<ModuleCounter>('module-counter', {
      initialState: { count: 0 },
    })

    function Widget() {
      const count = useModuleCounter((s) => s.count)
      const ready = useModuleCounter.useReady()
      return createElement('div', { 'data-testid': 'widget' }, `${ready}:${count}`)
    }

    // Test run 1
    const env1 = createTestRuntime({ stores: [store1] })
    configureRenderer({ transport: env1.createTransport() })
    const r1 = render(createElement(Widget))
    await waitFor(() => expect(screen.getByTestId('widget').textContent).toBe('true:10'))
    await act(async () => {
      await useModuleCounter.actions.add(5)
    })
    expect(screen.getByTestId('widget').textContent).toBe('true:15')
    r1.unmount()
    env1.dispose()

    // Test run 2 with a fresh store & runtime using the exact same module-level hook
    const store2 = createMainStore('module-counter', {
      autoRegister: false,
      state: { count: 99 },
      actions: (set, get) => ({
        add(n: number) {
          set({ count: get().count + n })
          return get().count
        },
      }),
    })
    const env2 = createTestRuntime({ stores: [store2] })
    configureRenderer({ transport: env2.createTransport() })
    const r2 = render(createElement(Widget))
    await waitFor(() => expect(screen.getByTestId('widget').textContent).toBe('true:99'))
    r2.unmount()
    env2.dispose()
  })

  test('recovers from Main disconnect via resync() and supports AbortSignal cancellation', async () => {
    let aborted = false
    const mainStore = createMainStore('cancel-store', {
      autoRegister: false,
      state: { count: 0 },
      actions: () => ({
        async slow() {
          const ctx = getActionContext()
          await new Promise<void>((_resolve, reject) => {
            if (ctx.signal.aborted) {
              aborted = true
              reject(new Error('aborted'))
              return
            }
            ctx.signal.addEventListener(
              'abort',
              () => {
                aborted = true
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
        },
      }),
    })
    type CancelStore = typeof mainStore

    const env = createTestRuntime({ stores: [mainStore] })
    const win = env.createWindow()
    const useCancel = createStore<CancelStore>('cancel-store', {
      initialState: { count: 0 },
      transport: win.transport,
    })

    function App() {
      const count = useCancel((s) => s.count)
      const phase = useCancel.useStatus((s) => s.phase)
      const error = useCancel.useError()
      return createElement('div', null, `${phase}:${count}:${error?.code ?? 'ok'}`)
    }

    render(createElement(App))
    await waitFor(() => expect(screen.getByText('ready:0:ok')).toBeTruthy())

    const controller = new AbortController()
    const slowPromise = useCancel.invoke('slow', [], { signal: controller.signal })
    await Promise.resolve()
    controller.abort()
    await expect(slowPromise).rejects.toMatchObject({ code: 'ABORTED' })
    expect(aborted).toBe(true)

    act(() => {
      env.runtime.disconnect(win.webContentsId)
    })
    await waitFor(() => expect(screen.getByText('stale:0:FORBIDDEN')).toBeTruthy())

    mainStore.set({ count: 42 })
    act(() => {
      useCancel.resync()
    })
    await waitFor(() => expect(screen.getByText('ready:42:ok')).toBeTruthy())

    env.dispose()
  })

  test('createScopedStore isolates scoped instances, supports .scope(id), switches scopeId dynamically, and cleans cache on release', async () => {
    const docs = createMainScopedStore('react-doc', {
      autoRegister: false,
      state: (scopeId) => ({ title: `doc-${scopeId}`, count: 0 }),
      actions: (set, get) => ({
        increment(amount: number) {
          set({ count: get().count + amount })
          return get().count
        },
      }),
    })
    type DocStore = typeof docs

    const env = createTestRuntime({ stores: [docs] })
    const useDoc = createScopedStore<DocStore>('react-doc', {
      initialState: (scopeId) => ({ title: `doc-${scopeId}`, count: 0 }),
      transport: env.createTransport(),
    })

    // .scope(id) returns a cached ReactStore bound to that scopeId.
    const docA1 = useDoc.scope('a')
    const docA2 = useDoc.scope('a')
    expect(docA1).toBe(docA2)

    let docARenders = 0
    function DocView({ scopeId }: { scopeId: string }) {
      if (scopeId === 'a') docARenders += 1
      const doc = useDoc.scope(scopeId)
      const title = doc((s) => s.title)
      const count = doc((s) => s.count)
      const ready = doc.useReady()
      return createElement('div', { 'data-testid': 'doc-view' }, `${ready}:${title}:${count}`)
    }

    const rendered = render(createElement(DocView, { scopeId: 'a' }))
    await waitFor(() => expect(screen.getByTestId('doc-view').textContent).toBe('true:doc-a:0'))

    const rendersBeforeB = docARenders
    await act(async () => {
      await useDoc.actions('b').increment(5)
    })
    expect(docARenders).toBe(rendersBeforeB)

    await act(async () => {
      await docA1.actions.increment(2)
    })
    expect(screen.getByTestId('doc-view').textContent).toBe('true:doc-a:2')

    rendered.rerender(createElement(DocView, { scopeId: 'b' }))
    await waitFor(() => expect(screen.getByTestId('doc-view').textContent).toBe('true:doc-b:5'))

    rendered.unmount()
    expect(useDoc.release('a')).toBe(true)
    expect(useDoc.has('a')).toBe(false)
    // After release, .scope('a') creates a fresh bound hook rather than returning a disposed one.
    expect(useDoc.scope('a')).not.toBe(docA1)
    expect(useDoc.release('a')).toBe(true)
    expect(useDoc.release('b')).toBe(true)
    env.dispose()
  })
})

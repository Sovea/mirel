import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import { cloneSyncTree } from './internal/sync-value'
import type {
  ScopedStoreActions,
  ScopedStoreLike,
  ScopedStoreName,
  ScopedStoreState,
  StoreActions,
  StoreLike,
  StoreName,
  StoreState,
} from './internal/types'
import { type CreateRuntimeOptions, type IpcMainLike, type MirelRuntime, createRuntime } from './main/runtime'
import {
  type CreateRendererScopedStoreOptionsWithInitial,
  type CreateRendererScopedStoreOptionsWithoutInitial,
  type RendererScopedStore,
  createScopedStore as createRendererScopedStore,
} from './renderer/scoped'
import {
  type CreateRendererStoreOptionsWithInitial,
  type CreateRendererStoreOptionsWithoutInitial,
  type RendererStore,
  createStore as createRendererStore,
} from './renderer/store'
import { type Transport, withStoreRouting } from './renderer/transport'

/**
 * Options for simulating a virtual renderer window inside {@link createTestRuntime}.
 */
export interface TestWindowOptions {
  /** Simulated WebContents numeric id. Auto-assigned when omitted. */
  readonly webContentsId?: number
  /** Simulated main-frame URL seen by `authorize()`. Defaults to `'app://test'`. */
  readonly url?: string
  /** Set `false` to simulate a non-main subframe (rejected by Main by default). Defaults to `true`. */
  readonly isMainFrame?: boolean
}

type WindowStoreOptionsWithInitial<State extends object> = Omit<
  CreateRendererStoreOptionsWithInitial<State>,
  'transport' | 'bridge' | 'namespace' | 'key'
>

type WindowStoreOptionsWithoutInitial = Omit<
  CreateRendererStoreOptionsWithoutInitial,
  'transport' | 'bridge' | 'namespace' | 'key'
>

type WindowScopedStoreOptionsWithInitial<State extends object> = Omit<
  CreateRendererScopedStoreOptionsWithInitial<State>,
  'transport' | 'bridge' | 'namespace' | 'key'
>

type WindowScopedStoreOptionsWithoutInitial = Omit<
  CreateRendererScopedStoreOptionsWithoutInitial,
  'transport' | 'bridge' | 'namespace' | 'key'
>

/**
 * Simulated renderer window connected in-memory to a real Main {@link MirelRuntime}.
 */
export interface TestWindow {
  readonly webContentsId: number
  readonly url: string
  /** Transport ready to pass to `configureRenderer({ transport })` or renderer `createStore(..., { transport })`. */
  readonly transport: Transport
  /** Convenience helper creating a {@link RendererStore} connected to this window's transport. */
  createStore<Store extends StoreLike>(
    name: StoreName<Store>,
    options: WindowStoreOptionsWithInitial<StoreState<Store>>,
  ): RendererStore<StoreState<Store>, StoreActions<Store>, StoreName<Store>>
  createStore<Store extends StoreLike>(
    name: StoreName<Store>,
    options?: WindowStoreOptionsWithoutInitial,
  ): RendererStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>>
  /** Convenience helper creating a {@link RendererScopedStore} connected to this window's transport. */
  createScopedStore<Store extends ScopedStoreLike>(
    name: ScopedStoreName<Store>,
    options: WindowScopedStoreOptionsWithInitial<ScopedStoreState<Store>>,
  ): RendererScopedStore<ScopedStoreState<Store>, ScopedStoreActions<Store>, ScopedStoreName<Store>>
  createScopedStore<Store extends ScopedStoreLike>(
    name: ScopedStoreName<Store>,
    options?: WindowScopedStoreOptionsWithoutInitial,
  ): RendererScopedStore<
    ScopedStoreState<Store> | undefined,
    ScopedStoreActions<Store>,
    ScopedStoreName<Store>
  >
  /** Simulates a cross-document (or same-document) main-frame navigation. */
  navigate(url: string, options?: { readonly isSameDocument?: boolean }): void
  /** Simulates an Electron `render-process-gone` crash event. */
  crash(): void
  /** Simulates closing/destroying the BrowserWindow WebContents. */
  destroy(): void
}

/**
 * Options for {@link createTestRuntime}.
 */
export type CreateTestRuntimeOptions = Omit<CreateRuntimeOptions, 'ipcMain'>

/**
 * In-memory Main + Renderer harness for fast, Electron-free unit and component tests.
 */
export interface TestRuntime {
  /** Real Main {@link MirelRuntime} instance supporting `register`, `unregister`, `disconnect`, and `dispose`. */
  readonly runtime: MirelRuntime
  /** Creates a virtual renderer window backed by an isolated in-memory IPC channel. */
  createWindow(options?: TestWindowOptions): TestWindow
  /** Creates a standalone Transport for a new virtual renderer window. */
  createTransport(options?: TestWindowOptions): Transport
  /** Creates a RendererStore bound to a new virtual renderer window. */
  createStore<Store extends StoreLike>(
    name: StoreName<Store>,
    options: TestWindowOptions & WindowStoreOptionsWithInitial<StoreState<Store>>,
  ): RendererStore<StoreState<Store>, StoreActions<Store>, StoreName<Store>>
  createStore<Store extends StoreLike>(
    name: StoreName<Store>,
    options?: TestWindowOptions & WindowStoreOptionsWithoutInitial,
  ): RendererStore<StoreState<Store> | undefined, StoreActions<Store>, StoreName<Store>>
  /** Creates a RendererScopedStore bound to a new virtual renderer window. */
  createScopedStore<Store extends ScopedStoreLike>(
    name: ScopedStoreName<Store>,
    options: TestWindowOptions & WindowScopedStoreOptionsWithInitial<ScopedStoreState<Store>>,
  ): RendererScopedStore<ScopedStoreState<Store>, ScopedStoreActions<Store>, ScopedStoreName<Store>>
  createScopedStore<Store extends ScopedStoreLike>(
    name: ScopedStoreName<Store>,
    options?: TestWindowOptions & WindowScopedStoreOptionsWithoutInitial,
  ): RendererScopedStore<
    ScopedStoreState<Store> | undefined,
    ScopedStoreActions<Store>,
    ScopedStoreName<Store>
  >
  /** Destroys all virtual windows and disposes the Main runtime. */
  dispose(): void
}

interface VirtualFrame {
  url: string
}

class VirtualWebContents {
  readonly id: number
  readonly mainFrame: VirtualFrame
  readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  readonly #messageListeners = new Set<(message: unknown) => void>()
  #destroyed = false

  constructor(id: number, url: string) {
    this.id = id
    this.mainFrame = { url }
  }

  send(_channel: string, message: unknown): void {
    if (this.#destroyed) return
    const cloned = cloneSyncTree(message, 'ipc.message')
    for (const listener of [...this.#messageListeners]) {
      try {
        listener(cloned)
      } catch {
        // Mirror preload isolation semantics.
      }
    }
  }

  isDestroyed(): boolean {
    return this.#destroyed
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    let set = this.#listeners.get(event)
    if (!set) {
      set = new Set()
      this.#listeners.set(event, set)
    }
    set.add(listener)
  }

  once(event: string, listener: (...args: unknown[]) => void): void {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped)
      listener(...args)
    }
    this.on(event, wrapped)
  }

  off(event: string, listener: (...args: unknown[]) => void): void {
    const set = this.#listeners.get(event)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) this.#listeners.delete(event)
  }

  addMessageListener(listener: (message: unknown) => void): () => void {
    this.#messageListeners.add(listener)
    return () => {
      this.#messageListeners.delete(listener)
    }
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) listener(...args)
  }

  destroy(): void {
    if (this.#destroyed) return
    this.#destroyed = true
    this.#messageListeners.clear()
    this.emit('destroyed')
  }
}

/**
 * Creates an in-memory Mirel runtime running the real Main IPC handler and Renderer mirror
 * state machine with structured-clone boundary fidelity, requiring neither Electron nor mocks.
 */
export function createTestRuntime(options: CreateTestRuntimeOptions = {}): TestRuntime {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const oneWayListeners = new Map<string, Set<(event: IpcMainEvent, ...args: unknown[]) => void>>()
  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener)
    },
    removeHandler(channel) {
      handlers.delete(channel)
    },
    on(channel, listener) {
      let set = oneWayListeners.get(channel)
      if (!set) {
        set = new Set()
        oneWayListeners.set(channel, set)
      }
      set.add(listener)
    },
    off(channel, listener) {
      const set = oneWayListeners.get(channel)
      if (!set) return
      set.delete(listener)
      if (set.size === 0) oneWayListeners.delete(channel)
    },
  }

  const runtime = createRuntime({ ...options, ipcMain })
  const windows: VirtualWebContents[] = []
  let nextWebContentsId = 1
  let disposed = false

  const getHandler = () => {
    for (const handler of handlers.values()) return handler
    return undefined
  }
  const getOneWayListeners = () => {
    for (const set of oneWayListeners.values()) {
      if (set.size > 0) return set
    }
    return undefined
  }

  function createWindow(windowOptions: TestWindowOptions = {}): TestWindow {
    const id = windowOptions.webContentsId ?? nextWebContentsId++
    const initialUrl = windowOptions.url ?? 'app://test'
    const isMainFrame = windowOptions.isMainFrame ?? true
    const sender = new VirtualWebContents(id, initialUrl)
    const subFrame: VirtualFrame = { url: initialUrl }
    windows.push(sender)

    const transport = withStoreRouting({
      async request(request: unknown): Promise<unknown> {
        const handler = getHandler()
        if (!handler || sender.isDestroyed()) {
          return {
            ok: false,
            error: {
              code: 'TRANSPORT_DISCONNECTED',
              message: 'The in-memory IPC transport is unavailable.',
            },
          }
        }
        const clonedRequest = cloneSyncTree(request, 'ipc.request')
        const fakeEvent = {
          sender: sender as unknown as WebContents,
          senderFrame: isMainFrame ? sender.mainFrame : subFrame,
          frameId: isMainFrame ? 0 : 1,
        } as unknown as IpcMainInvokeEvent
        const response = await handler(fakeEvent, clonedRequest)
        return cloneSyncTree(response, 'ipc.response')
      },
      listen(listener) {
        return sender.addMessageListener(listener)
      },
      send(message: unknown) {
        if (sender.isDestroyed()) return
        const listeners = getOneWayListeners()
        if (!listeners) return
        const clonedMessage = cloneSyncTree(message, 'ipc.send')
        const fakeEvent = {
          sender: sender as unknown as WebContents,
          senderFrame: isMainFrame ? sender.mainFrame : subFrame,
          frameId: isMainFrame ? 0 : 1,
        } as unknown as IpcMainEvent
        queueMicrotask(() => {
          if (sender.isDestroyed()) return
          const active = getOneWayListeners()
          if (!active) return
          for (const listener of [...active]) {
            try {
              listener(fakeEvent, clonedMessage)
            } catch {
              // Ignore listener failures on best-effort one-way messages.
            }
          }
        })
      },
    })

    const win: TestWindow = {
      webContentsId: id,
      get url() {
        return sender.mainFrame.url
      },
      transport,
      createStore(name: string, storeOptions?: Record<string, unknown>) {
        return createRendererStore(name as never, { ...storeOptions, transport } as never) as never
      },
      createScopedStore(name: string, storeOptions?: Record<string, unknown>) {
        return createRendererScopedStore(name as never, { ...storeOptions, transport } as never) as never
      },
      navigate(url, navOptions) {
        sender.mainFrame.url = url
        sender.emit('did-start-navigation', {
          url,
          isMainFrame: true,
          isSameDocument: navOptions?.isSameDocument ?? false,
        })
      },
      crash() {
        sender.emit('render-process-gone')
      },
      destroy() {
        sender.destroy()
      },
    }
    return win
  }

  return {
    runtime,
    createWindow,
    createTransport(windowOptions) {
      return createWindow(windowOptions).transport
    },
    createStore(name: string, storeOptions?: unknown) {
      const win = createWindow(storeOptions as TestWindowOptions | undefined)
      return win.createStore(
        name as never,
        stripWindowOptions(storeOptions as Record<string, unknown> | undefined) as never,
      ) as never
    },
    createScopedStore(name: string, storeOptions?: unknown) {
      const win = createWindow(storeOptions as TestWindowOptions | undefined)
      return win.createScopedStore(
        name as never,
        stripWindowOptions(storeOptions as Record<string, unknown> | undefined) as never,
      ) as never
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const win of windows.splice(0)) win.destroy()
      runtime.dispose()
    },
  }
}

function stripWindowOptions(options?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!options) return undefined
  const { webContentsId: _id, url: _url, isMainFrame: _main, ...rest } = options
  return rest
}

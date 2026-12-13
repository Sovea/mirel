import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { configureMain, createStore, getActionContext } from '@sovea/mirel/main'
import { BrowserWindow, app } from 'electron'

const currentDir = dirname(fileURLToPath(import.meta.url))
const page = join(currentDir, '../index.html')
const pageUrl = pathToFileURL(page).href

export type StudioPreset = 'daylight' | 'mist' | 'dusk'

const studioStore = createStore('studio', {
  state: {
    title: 'Untitled Study',
    preset: 'daylight' as StudioPreset,
    exposure: 0.15,
    showGrid: false,
    exportCount: 0,
  },
  actions: (set, get) => ({
    setPreset(preset: StudioPreset) {
      if (preset !== 'daylight' && preset !== 'mist' && preset !== 'dusk') {
        throw new Error('Preset must be daylight, mist, or dusk.')
      }
      set({ preset })
    },
    setExposure(exposure: number) {
      if (typeof exposure !== 'number' || !Number.isFinite(exposure)) {
        throw new Error('Exposure must be a finite number.')
      }
      const clamped = Math.round(Math.min(1, Math.max(-1, exposure)) * 20) / 20
      set({ exposure: clamped })
    },
    toggleGrid() {
      set({ showGrid: !get().showGrid })
    },
    setTitle(title: string) {
      const trimmed = typeof title === 'string' ? title.trim() : ''
      if (!trimmed || trimmed.length > 48) {
        throw new Error('Enter a title of 1 to 48 characters.')
      }
      set({ title: trimmed })
    },
    async exportSnapshot() {
      // Simulate cancellable work in Main. Shared state advances only if it completes.
      await delay(2200, undefined, { signal: getActionContext().signal })
      set({ exportCount: get().exportCount + 1 })
      return get().exportCount
    },
  }),
})

export type StudioStore = typeof studioStore

function createWindow(role: 'canvas' | 'inspector', x: number, y: number, width: number, height: number) {
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    autoHideMenuBar: true,
    x,
    y,
    backgroundColor: role === 'canvas' ? '#ffffff' : '#f5f6f9',
    webPreferences: {
      preload: join(currentDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  void win.loadFile(page, { hash: role })
}

app.whenReady().then(() => {
  const runtime = configureMain({
    authorize: ({ url }) => url === `${pageUrl}#canvas` || url === `${pageUrl}#inspector`,
  })

  createWindow('canvas', 80, 100, 464, 396)
  createWindow('inspector', 568, 120, 296, 360)
  app.on('will-quit', () => runtime.dispose())
})

app.on('window-all-closed', () => app.quit())

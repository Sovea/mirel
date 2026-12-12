import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createScopedStore, createStore } from '@sovea/mirel/main'
import { BrowserWindow, app } from 'electron'

const currentDir = dirname(fileURLToPath(import.meta.url))

// Pure zero-config auto-boot in Electron ESM Main (no configureMain or createRuntime call needed!)
createStore('e2e-store', {
  state: {
    count: 0,
    other: 0,
    items: [],
    map: new Map(),
    set: new Set(),
    updatedAt: new Date(0),
    bytes: new Uint8Array([1, 2]),
  },
  actions: (set, get) => ({
    increment(amount) {
      set({ count: get().count + amount })
      return get().count
    },
    setOther(value) {
      set({ other: value })
    },
    prependItem(item) {
      set((draft) => {
        draft.items.unshift(item)
      })
    },
    updateCollections() {
      set((draft) => {
        draft.map.set(null, 99)
        draft.set.add('alpha')
      })
    },
    denied() {},
    wait() {},
  }),
})

createScopedStore('e2e-doc', {
  state: (id) => ({ id, text: '', edits: 0 }),
  actions: (set, get) => ({
    append(chunk) {
      set((draft) => {
        draft.text += chunk
        draft.edits += 1
      })
      return get().text
    },
  }),
})

app
  .whenReady()
  .then(run)
  .catch((error) => {
    console.error(error?.stack || error)
    app.exit(1)
  })

async function run() {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(currentDir, '../generated/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.webContents.on('preload-error', (_e, p, err) => console.error('[preload-error]', p, err))

  await win.loadFile(join(currentDir, 'renderer.html'))
  await win.webContents.executeJavaScript('window.mirelE2E.ready()')
  await win.webContents.executeJavaScript('window.mirelE2E.verifySharing()')
  const count = await win.webContents.executeJavaScript('window.mirelE2E.increment(7)')
  const docText = await win.webContents.executeJavaScript('window.mirelE2E.docAppend("doc-1", "esm")')
  const snap = await win.webContents.executeJavaScript('window.mirelE2E.getSnapshot()')
  if (
    count !== 7 ||
    snap.count !== 7 ||
    snap.phase !== 'ready' ||
    docText !== 'esm' ||
    snap.doc1Text !== 'esm'
  ) {
    throw new Error(`ESM E2E mismatch: count=${count}, docText=${docText}, snap=${JSON.stringify(snap)}`)
  }

  win.destroy()
  console.log('MIREL_E2E_ESM_OK')
  app.exit(0)
}

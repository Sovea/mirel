import { fileURLToPath } from 'node:url'
import { createRuntime, createStore } from '@sovea/mirel/main'
import { BrowserWindow, app } from 'electron'
import { chunk, plan, prefix, records, scenarios, verifyFinal, width } from './workload.mjs'

const smoke = process.argv.includes('--smoke')
const batching = process.argv.includes('--batched') ? { intervalMs: 16 } : 'microtask'
const warmup = smoke ? 1 : 24
const samples = smoke ? 2 : 120
const rounds = warmup + samples

let calls = 0
const host = createStore('workload', {
  autoRegister: false,
  state: {
    count: 0,
    text: prefix,
    rows: Array.from({ length: records }, (_, id) => ({ id, value: 0 })),
  },
  actions: (set, get) => ({
    increment() {
      calls++
      set({ count: get().count + 1 })
    },
    append() {
      calls++
      set({ text: get().text + chunk })
    },
    deep() {
      calls++
      set((draft) => {
        draft.rows[records - 1].value++
      })
    },
    loop() {
      calls++
      for (let i = 0; i < width; i++) set({ count: get().count + 1 })
    },
    add() {
      calls++
      set({ count: get().count + width })
    },
  }),
})

function createWindow() {
  return new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: fileURLToPath(new URL('../../tests/e2e/generated/preload.cjs', import.meta.url)),
    },
  })
}

function percentiles(values) {
  if (values.some((ms) => !Number.isFinite(ms) || ms < 0)) throw new Error('Invalid duration.')
  values.sort((a, b) => a - b)
  const at = (p) => Number(values[Math.ceil(values.length * p) - 1].toFixed(3))
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}

async function run() {
  const runtime = createRuntime({ stores: [host], batching })
  const windows = [createWindow(), createWindow()]
  const steps = plan(rounds)
  const page = fileURLToPath(new URL('./index.html', import.meta.url))
  await Promise.all(windows.map((win) => win.loadFile(page)))
  const readyMs = await Promise.all(
    windows.map((win, i) => win.webContents.executeJavaScript(`window.start(${i === 1}, ${rounds})`)),
  )
  const measurements = await windows[0].webContents.executeJavaScript(`window.measure(${warmup})`)
  await Promise.all(windows.map((win) => win.webContents.executeJavaScript('window.finish()')))
  verifyFinal(steps.at(-1), host.revision, host.getState())
  if (calls !== steps.reduce((total, step) => total + step.requests, 0)) {
    throw new Error(`Unexpected number of handler calls: ${calls}.`)
  }

  const results = {}
  for (const name of scenarios) {
    const rows = measurements.filter((row) => row.name === name)
    if (rows.length !== samples) throw new Error(`Missing samples for ${name}.`)
    const { requests, commits } = steps.find((step) => step.name === name)
    const messages = rows.map((row) => row.messages)
    results[name] = {
      requests,
      commits,
      messagesPerWindow: [Math.min(...messages), Math.max(...messages)],
      resultMs: percentiles(rows.map((row) => row.resultMs)),
      localMs: percentiles(rows.map((row) => row.localMs)),
      settledMs: percentiles(rows.map((row) => row.settledMs)),
      peerAckMs: percentiles(rows.map((row) => row.peerAckMs)),
    }
  }
  runtime.dispose()
  console.log(
    JSON.stringify({
      electron: process.versions.electron,
      platform: process.platform,
      arch: process.arch,
      batching,
      warmup,
      samples,
      readyMs,
      calls,
      revision: host.revision,
      results,
      mainMaxRssKiB: process.resourceUsage().maxRSS,
    }),
  )
  app.exit(0)
}

app
  .whenReady()
  .then(run)
  .catch((error) => {
    console.error(error)
    app.exit(1)
  })

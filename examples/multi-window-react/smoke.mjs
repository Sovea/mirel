import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserWindow, app } from 'electron'
import './dist/main.mjs'

const run = (win, code) => win.webContents.executeJavaScript(code)

async function waitFor(win, condition) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (await run(win, condition)) return
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${condition}. Saw ${await run(win, 'document.body.innerText')}`)
}

async function test() {
  const windows = BrowserWindow.getAllWindows()
  assert.equal(windows.length, 2)
  const canvas = windows.find((win) => win.webContents.getURL().endsWith('#canvas'))
  const inspector = windows.find((win) => win.webContents.getURL().endsWith('#inspector'))
  assert.ok(canvas && inspector)

  for (const win of [canvas, inspector]) {
    await waitFor(win, "document.querySelector('.rev-pill')?.textContent === 'Rev 0'")
  }

  // Switch preset in Inspector -> Canvas reflects Mist immediately at Rev 1.
  await run(inspector, "document.querySelectorAll('.segmented-option')[1].click()")
  await waitFor(canvas, "document.querySelector('.preview-stage')?.classList.contains('preset-mist')")
  await waitFor(canvas, "document.querySelector('.rev-pill')?.textContent === 'Rev 1'")

  // Toggle grid in Inspector -> Canvas grid turns on at Rev 2.
  await run(inspector, "document.querySelector('.apple-switch').click()")
  await waitFor(canvas, "document.querySelector('.preview-stage')?.classList.contains('has-grid')")
  await waitFor(canvas, "document.querySelector('.rev-pill')?.textContent === 'Rev 2'")

  // Start cancellable export in Inspector, then cancel before completion.
  const exportBtn = "document.querySelector('.btn-export')"
  await run(inspector, `${exportBtn}.click()`)
  await waitFor(inspector, `${exportBtn}.textContent === 'Cancel export'`)
  await run(inspector, `${exportBtn}.click()`)
  await waitFor(inspector, `${exportBtn}.textContent === 'Export snapshot'`)
  assert.equal(await run(canvas, "document.querySelector('.export-badge')"), null)

  // Retry export and let it complete -> Canvas shows Exported 1 at Rev 3.
  await run(inspector, `${exportBtn}.click()`)
  await waitFor(canvas, "document.querySelector('.export-badge')?.textContent === 'Exported 1'")
  await waitFor(canvas, "document.querySelector('.rev-pill')?.textContent === 'Rev 3'")

  console.log('Canvas and Inspector passed live sync, cancellation, and retry.')
}

app
  .whenReady()
  .then(test)
  .then(
    () => app.quit(),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )

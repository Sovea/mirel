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
  for (const win of windows) {
    await waitFor(win, "document.querySelector('header span')?.textContent === 'Revision 0'")
  }
  const [a, b] = windows
  const button = "document.querySelector('footer button')"
  await run(a, `${button}.click()`)
  await waitFor(a, `${button}.textContent === 'Cancel import'`)
  assert.equal(await run(b, `${button}.textContent`), 'Import task (3s)')
  await run(a, `${button}.click()`)
  await waitFor(a, `${button}.textContent === 'Import task (3s)'`)

  await run(a, `${button}.click()`)
  await waitFor(a, `${button}.textContent === 'Cancel import'`)
  await waitFor(a, `${button}.textContent === 'Import task (3s)'`)
  for (const win of windows) {
    await waitFor(win, "document.querySelector('label')?.textContent === 'Review imported notes'")
    assert.equal(await run(win, "document.querySelectorAll('label').length"), 1)
    assert.equal(await run(win, "document.querySelector('header span').textContent"), 'Revision 1')
  }
  await run(b, "document.querySelector('label input').click()")
  await waitFor(a, "document.querySelector('label input').checked")
  console.log('Two windows passed cancellation, retry and synchronization.')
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

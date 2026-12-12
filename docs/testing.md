# Test two windows in Node.js

`createTestRuntime` runs Main and renderer stores in memory. This test
keeps both windows subscribed and checks delivery to the second window
independently of the initiating action's Promise.

```ts
// tests/counter.test.ts
import { expect, test } from 'vitest'
import { createStore } from '@sovea/mirel/main'
import { createTestRuntime } from '@sovea/mirel/testing'

test('both windows see one increment', async () => {
  const host = createStore('counter', {
    autoRegister: false,
    state: { count: 0 },
    actions: (set, get) => ({
      increment() {
        set({ count: get().count + 1 })
      },
    }),
  })
  const env = createTestRuntime({ stores: [host] })
  const a = env.createWindow().createStore<typeof host>('counter')
  const b = env.createWindow().createStore<typeof host>('counter')
  a.subscribe(() => {})
  b.subscribe(() => {})
  try {
    await Promise.all([a.ready(), b.ready()])
    await a.actions.increment()
    expect(a.getState()?.count).toBe(1)
    await expect.poll(() => b.getState()?.count).toBe(1)
    expect(b.getStatus().revision).toBe(host.revision)
  } finally {
    a.dispose()
    b.dispose()
    env.dispose()
    host.dispose()
  }
})
```

## More scenarios

- Use the same `env.createWindow()` result for multiple consumers in one
  window. To simulate another process, create another window.
- Pass `authorize` to the test runtime and use `createWindow({ url })` or
  `createWindow({ isMainFrame: false })` to test denied access.
- Call `navigate(url)`, `crash()` or `destroy()` on a test window to exercise
  cleanup. Verify that cancelled handlers cannot write after resuming.
- For a module-level React hook, call
  `configureRenderer({ transport: env.createTransport() })` before rendering.
  Unmount components, call `resetRendererConfig()` and dispose the test
  runtime in teardown.

Use real Electron tests for bundling, context isolation, sandboxed Preload
and actual IPC. See the [Electron fixtures](../tests/e2e/fixture).

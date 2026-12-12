import { describe, expect, test } from 'vitest'
import { createStore } from '../src/main'
import { createTestRuntime } from '../src/testing'

describe('createTestRuntime (@sovea/mirel/testing)', () => {
  test('synchronizes multiple virtual windows, enforces authorize/main-frame, and handles navigation/crash', async () => {
    const sharedStore = createStore('shared', {
      autoRegister: false,
      state: { count: 0, items: [] as string[] },
      actions: (set, get) => ({
        add(item: string) {
          set((draft) => {
            draft.count += 1
            draft.items.unshift(item)
          })
          return get().count
        },
        restricted() {},
      }),
    })
    type SharedStore = typeof sharedStore

    const env = createTestRuntime({
      stores: [sharedStore],
      authorize: ({ url, action: actionName }) =>
        url.startsWith('app://trusted') && actionName !== 'restricted',
    })

    const win1 = env.createWindow({ url: 'app://trusted/1' })
    const win2 = env.createWindow({ url: 'app://trusted/2' })
    const subframeWin = env.createWindow({ url: 'app://trusted/sub', isMainFrame: false })

    const client1 = win1.createStore<SharedStore>('shared', {
      initialState: { count: 0, items: [] },
    })
    const client2 = win2.createStore<SharedStore>('shared', {
      initialState: { count: 0, items: [] },
    })
    const subClient = subframeWin.createStore<SharedStore>('shared', {
      initialState: { count: 0, items: [] },
    })

    const unsub1 = client1.subscribe(() => {})
    const unsub2 = client2.subscribe(() => {})
    await Promise.all([client1.ready(), client2.ready()])

    await expect(subClient.ready()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(client1.actions.restricted()).rejects.toMatchObject({ code: 'FORBIDDEN' })

    expect(await client1.actions.add('first')).toBe(1)
    expect(await client2.actions.add('second')).toBe(2)

    expect(client1.getState()).toEqual({ count: 2, items: ['second', 'first'] })
    expect(client2.getState()).toEqual({ count: 2, items: ['second', 'first'] })

    win2.navigate('app://untrusted')
    await client1.actions.add('third')
    expect(client1.getState().count).toBe(3)
    expect(client2.getState().count).toBe(2)

    win1.crash()
    unsub1()
    unsub2()
    env.dispose()
  })
})

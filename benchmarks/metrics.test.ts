import { serialize } from 'node:v8'
import { expect, test } from 'vitest'
import type { MainMessage } from '../src/internal/protocol'
import { createStore } from '../src/main/store'
import { createTestRuntime } from '../src/testing'

test('two windows receive only the combined suffix of 32 partial writes to a long string', async () => {
  const prefix = 'x'.repeat(64 * 1024)
  const chunks = Array.from({ length: 32 }, (_, i) => `part-${i}\n`)
  const host = createStore('stream', { autoRegister: false, state: { text: prefix } })
  const env = createTestRuntime({ stores: [host] })
  const windows = [env.createWindow(), env.createWindow()]
  const clients = windows.map((win) => win.createStore<typeof host>('stream'))
  try {
    for (const client of clients) client.subscribe(() => {})
    await Promise.all(clients.map((client) => client.ready()))
    const deliveries = windows.map((win) => {
      const messages: MainMessage[] = []
      win.transport.listen((message) => messages.push(message as MainMessage))
      return messages
    })
    for (const chunk of chunks) host.set({ text: host.getState().text + chunk })
    await Promise.resolve()
    const suffix = chunks.join('')
    for (const [i, client] of clients.entries()) {
      expect(deliveries[i]).toMatchObject([
        {
          type: 'COMMITS',
          commits: [
            {
              baseRevision: 0,
              revision: 32,
              changes: [{ kind: 'string', op: 'append', path: ['text'], value: suffix }],
            },
          ],
        },
      ])
      expect(serialize(deliveries[i][0]).byteLength).toBeLessThan(prefix.length / 16)
      expect(client.getState()?.text).toBe(prefix + suffix)
      expect(client.getStatus().revision).toBe(32)
    }
  } finally {
    for (const client of clients) client.dispose()
    env.dispose()
    host.dispose()
  }
})

test('records steady commit and unshift-splice payload estimates for the window matrix', async () => {
  const rows: {
    records: number
    windows: number
    messages: number
    bytesPerMessage: number
    unshiftBytes: number
    totalBytes: number
    snapshotBytes: number
  }[] = []

  for (const records of [100, 10_000]) {
    for (const windows of [1, 4, 16]) {
      const store = createStore(`metrics-${records}`, {
        autoRegister: false,
        state: {
          scalar: 0,
          records: Array.from({ length: records }, (_, id) => ({ id, value: id })),
        },
      })
      const env = createTestRuntime({ stores: [store] })
      const messages: MainMessage[] = []
      const clients = Array.from({ length: windows }, () => {
        const w = env.createWindow()
        w.transport.listen((message) => messages.push(message as MainMessage))
        const client = w.createStore<typeof store>(store.name)
        client.subscribe(() => {})
        return client
      })
      await Promise.all(clients.map((client) => client.ready()))
      expect(messages).toHaveLength(windows)
      expect(messages[0].type).toBe('SNAPSHOT')
      const snapshotBytes = serialize(messages[0]).byteLength
      messages.length = 0
      store.set({ scalar: 1 })
      await Promise.resolve()
      expect(messages).toHaveLength(windows)
      expect(messages.every((m) => m.type === 'COMMITS')).toBe(true)
      const bytesPerMessage = serialize(messages[0]).byteLength
      const totalBytes = messages.reduce((sum, m) => sum + serialize(m).byteLength, 0)
      messages.length = 0
      store.set((d) => {
        d.records.unshift({ id: -1, value: -1 })
      })
      await Promise.resolve()
      expect(messages).toHaveLength(windows)
      const unshiftBytes = serialize(messages[0]).byteLength
      rows.push({
        records,
        windows,
        messages: messages.length,
        bytesPerMessage,
        unshiftBytes,
        totalBytes,
        snapshotBytes,
      })
      if (records === 10000) {
        expect(bytesPerMessage).toBeLessThan(snapshotBytes / 100)
        expect(unshiftBytes).toBeLessThan(snapshotBytes / 100)
      }
      for (const client of clients) client.dispose()
      env.dispose()
      store.dispose()
    }
  }

  console.table(rows)
})

test('eight handles receive one notification each from a single 32-write Range Commit', async () => {
  const store = createStore('shared', { autoRegister: false, state: { value: 0 } })
  const env = createTestRuntime({ stores: [store] })
  const win = env.createWindow()
  const messages: MainMessage[] = []
  win.transport.listen((message) => messages.push(message as MainMessage))
  try {
    const clients = Array.from({ length: 8 }, () => win.createStore<typeof store>('shared'))
    const calls = clients.map(() => 0)
    for (const [i, client] of clients.entries()) {
      client.subscribe(() => {
        calls[i]++
      })
    }
    await Promise.all(clients.map((client) => client.ready()))
    expect(messages.map((m) => m.type)).toEqual(['SNAPSHOT'])
    calls.fill(0)
    messages.length = 0
    for (let value = 1; value <= 32; value++) store.set({ value })
    await Promise.resolve()
    expect(messages).toMatchObject([{ type: 'COMMITS', commits: [{ baseRevision: 0, revision: 32 }] }])
    expect(calls).toEqual(Array(8).fill(1))
    for (const client of clients) {
      expect(client.getStatus().revision).toBe(32)
      expect(client.getState()).toBe(clients[0].getState())
      expect(client.getState()?.value).toBe(32)
    }
  } finally {
    env.dispose()
    store.dispose()
  }
})

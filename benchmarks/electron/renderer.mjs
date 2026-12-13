import { createBridgeTransport, createStore } from '../../dist/renderer.mjs'
import { matches, plan, verifyFinal, width } from './workload.mjs'

const bridge = createBridgeTransport({ bridge: window.api.mirel })
const channel = new BroadcastChannel('mirel-benchmark')
let messages = 0
let snapshots = 0
let results = 0
let resultAt
let visibleAt
let steps
let completed = 0

const store = createStore('workload', {
  transport: {
    request(request) {
      if (request.type === 'RESYNC') throw new Error('Unexpected resync during steady delivery.')
      const reply = bridge.request(request)
      if (request.type === 'ACTION') {
        // Observe the existing Promise before the action barrier without awaiting a second IPC call.
        reply.then(
          () => {
            resultAt = performance.now()
            results++
          },
          () => {},
        )
      }
      return reply
    },
    listen(listener) {
      return bridge.listen((message) => {
        if (message.type === 'SNAPSHOT') snapshots++
        if (message.type === 'COMMITS') messages++
        listener(message)
      })
    },
    send(message) {
      bridge.send?.(message)
    },
  },
})

window.start = async (peer, rounds) => {
  steps = plan(rounds)
  const start = performance.now()
  store.subscribe((state) => {
    const revision = store.getStatus().revision
    if (revision === 0) return
    const step = steps[completed]
    if (step.name === 'calls' && revision < step.revision) return
    completed++
    const valid = matches(step, revision, state)
    if (peer) {
      channel.postMessage({ revision, valid, messages })
      messages = 0
    } else if (valid) {
      visibleAt = performance.now()
    }
  })
  await store.ready()
  const readyMs = performance.now() - start
  verifyFinal({ revision: 0, count: 0, appends: 0, edits: 0 }, store.getStatus().revision, store.getState())
  return readyMs
}

function dispatch(name) {
  if (name === 'calls') return Promise.all(Array.from({ length: width }, () => store.actions.increment()))
  return store.actions[name]()
}

async function measure(step) {
  // The peer may confirm the write before the initiating action settles.
  const confirmation = new Promise((resolve) => {
    channel.onmessage = ({ data }) => resolve({ ...data, at: performance.now() })
  })
  results = 0
  messages = 0
  visibleAt = undefined
  resultAt = undefined
  const start = performance.now()
  await dispatch(step.name)
  const settledAt = performance.now()
  if (
    visibleAt === undefined ||
    results !== step.requests ||
    !matches(step, store.getStatus().revision, store.getState())
  ) {
    throw new Error('Action settled before the expected results and local state were visible.')
  }
  const peer = await confirmation
  if (!peer.valid || peer.revision !== step.revision) throw new Error('Peer confirmed the wrong state.')
  if (messages !== peer.messages || messages < 1 || messages > step.requests) {
    throw new Error(`Unexpected message counts ${messages} and ${peer.messages}.`)
  }
  return {
    resultMs: resultAt - start,
    localMs: visibleAt - start,
    settledMs: settledAt - start,
    peerAckMs: peer.at - start,
    messages,
  }
}

window.measure = async (warmup) => {
  const samples = []
  for (const step of steps) {
    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for both windows.')), 8000)
    })
    try {
      const sample = await Promise.race([measure(step), deadline])
      if (step.round >= warmup) samples.push({ name: step.name, ...sample })
    } catch (error) {
      throw new Error(`${step.name} at revision ${step.revision}: ${error.message}`)
    } finally {
      clearTimeout(timer)
    }
  }
  return samples
}

window.finish = () => {
  if (completed !== steps.length || snapshots !== 1 || store.getStatus().phase !== 'ready') {
    throw new Error(`Expected one snapshot and ${steps.length} completed operations.`)
  }
  verifyFinal(steps.at(-1), store.getStatus().revision, store.getState())
  channel.close()
  store.dispose()
}

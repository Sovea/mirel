import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const baseline = process.argv[2]
if (!baseline || baseline.startsWith('--')) {
  throw new Error('Pass a baseline dist directory as the first argument.')
}
const candidate = fileURLToPath(new URL('../dist/', import.meta.url))
const worker = fileURLToPath(new URL('./sample.mjs', import.meta.url))
const run = promisify(execFile)
const rounds = 5
const seed = 20261212
const singleClientBaseline = process.argv.includes('--single-client-baseline')

function median(values) {
  return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

function format(values) {
  return ['p50', 'p95', 'p99'].map((key) => median(values.map((v) => v[key])).toFixed(2)).join(' / ')
}

const pairs = []
for (let round = 0; round < rounds; round++) {
  const pair = {}
  const order = round % 2 ? ['after', 'before'] : ['before', 'after']
  for (const name of order) {
    const dist = name === 'before' ? resolve(baseline) : candidate
    const args = [worker, dist, String(seed + round)]
    if (name === 'before' && singleClientBaseline) args.push('--single-client')
    // Keep V8 optimization and heap history private to each build. Run sequentially.
    const { stdout } = await run(process.execPath, args)
    if (!stdout.trim()) throw new Error(`No benchmark results received from ${dist}.`)
    pair[name] = JSON.parse(stdout)
  }
  pairs.push(pair)
  console.error(`Completed pair ${round + 1}/${rounds}`)
}

const rows = Object.keys(pairs[0].after)
  .sort()
  .map((scenario) => {
    const after = pairs.map((p) => p.after[scenario])
    const before = pairs.map((p) => p.before[scenario])
    if (singleClientBaseline && scenario.startsWith('shared ')) {
      return { scenario, before: 'skipped', after: format(after), delta: 'n/a', range: 'n/a' }
    }
    const deltas = after.map((v, i) => v.p50 - before[i].p50)
    return {
      scenario,
      before: format(before),
      after: format(after),
      delta: median(deltas).toFixed(2),
      range: [Math.min(...deltas), Math.max(...deltas)].map((v) => v.toFixed(2)).join(' to '),
    }
  })
console.log(
  `Node ${process.version}, ${process.platform} ${process.arch}, seeds ${seed}–${seed + rounds - 1}`,
)
console.log('Median P50 / P95 / P99 and paired P50 differences (after minus before), in µs')
console.table(rows)

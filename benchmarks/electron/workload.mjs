export const records = 10_000
export const prefix = 'x'.repeat(64 * 1024)
export const chunk = '0123456789abcdef'
export const width = 32
export const scenarios = ['increment', 'append', 'deep', 'calls', 'loop', 'add']

// Both windows know each target before the first write. Rotate which case runs first.
export function plan(rounds) {
  const steps = []
  let revision = 0
  let count = 0
  let appends = 0
  let edits = 0
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < scenarios.length; i++) {
      const name = scenarios[(round + i) % scenarios.length]
      const requests = name === 'calls' ? width : 1
      const commits = name === 'loop' ? width : requests
      revision += commits
      if (name === 'append') appends++
      else if (name === 'deep') edits++
      else count += name === 'increment' ? 1 : width
      steps.push({ name, round, requests, commits, revision, count, appends, edits })
    }
  }
  return steps
}

export function matches(step, revision, state) {
  return (
    revision === step.revision &&
    state.count === step.count &&
    state.text.length === prefix.length + step.appends * chunk.length &&
    state.rows[records - 1].value === step.edits
  )
}

export function verifyFinal(step, revision, state) {
  if (
    !matches(step, revision, state) ||
    state.text !== prefix + chunk.repeat(step.appends) ||
    state.rows.length !== records ||
    !state.rows.every((row, i) => row.id === i && row.value === (i === records - 1 ? step.edits : 0))
  ) {
    throw new Error(`Unexpected final state at revision ${revision}.`)
  }
}

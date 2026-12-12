import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const require = createRequire(import.meta.url)
const electronPath = require('electron') as string
const testDirectory = dirname(fileURLToPath(import.meta.url))

test('CJS main + sandboxed preload + React hook synchronize two windows, enforce selectors, cancel, reload, resync, and abort', async () => {
  const fixture = resolve(testDirectory, 'fixture/main.cjs')
  const result = await runElectron(fixture)
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain('MIREL_E2E_CJS_OK')
})

test('ESM main + sandboxed preload + React hook synchronize cleanly in Electron ESM mode', async () => {
  const fixture = resolve(testDirectory, 'fixture/main.mjs')
  const result = await runElectron(fixture)
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain('MIREL_E2E_ESM_OK')
})

function runElectron(fixture: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveResult, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electronPath, ['--no-sandbox', fixture], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const timeout = setTimeout(() => {
      child.kill()
      reject(new Error(`Electron fixture timed out.\n${output}`))
    }, 30_000)
    child.stdout.on('data', (chunk) => {
      output += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      output += String(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.on('exit', (code) => {
      clearTimeout(timeout)
      resolveResult({ code, output })
    })
  })
}

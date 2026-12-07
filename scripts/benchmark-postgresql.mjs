import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.cwd()
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const userData = mkdtempSync(path.join(os.tmpdir(), 'gptam-postgres-benchmark-'))
const resultFile = path.join(userData, 'benchmark.json')
const child = spawn(electron, [root, '--disable-gpu', '--disable-gpu-sandbox', `--user-data-dir=${userData}`], {
  cwd: root,
  windowsHide: true,
  env: {
    ...process.env,
    GPT_ACCOUNT_MANAGER_E2E: '1',
    GPT_ACCOUNT_MANAGER_LIFECYCLE_SMOKE: '1',
    GPT_ACCOUNT_MANAGER_DATABASE_BENCHMARK_FILE: resultFile,
    GPT_ACCOUNT_MANAGER_DATABASE_BENCHMARK_COUNT: process.env.GPT_ACCOUNT_MANAGER_DATABASE_BENCHMARK_COUNT || '10000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-10_000) })
child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-10_000) })

await Promise.race([
  new Promise((resolve, reject) => child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Electron exited with ${code}\n${output}`)))),
  delay(120_000).then(() => { child.kill(); throw new Error(`PostgreSQL benchmark timed out\n${output}`) }),
])
if (!existsSync(resultFile)) throw new Error(`Benchmark did not produce a result\n${output}`)
const result = JSON.parse(readFileSync(resultFile, 'utf8'))
if (result.inserted !== result.deleted || result.coreLoaded !== result.inserted || result.matched !== 1 || result.selectedIds !== 1 || !result.selectedIdMatched || result.correctedPage !== 1 || result.correctedPageItems !== 1 || !result.hydrated || !result.settingRoundTrip) {
  throw new Error(`Benchmark validation failed: ${JSON.stringify(result)}`)
}
console.log(JSON.stringify(result))
rmSync(userData, { recursive: true, force: true })

function delay(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds)
    timer.unref?.()
  })
}

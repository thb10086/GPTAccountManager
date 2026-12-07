import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const executable = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(process.cwd(), 'release', 'win-unpacked', 'GPT Account Manager.exe')
const smokeUserData = mkdtempSync(path.join(os.tmpdir(), 'gptam-lifecycle-'))
const lifecycleStatusFile = path.join(smokeUserData, 'login-service-status.txt')
const child = spawn(executable, ['--disable-gpu', '--disable-gpu-sandbox', `--user-data-dir=${smokeUserData}`], {
  cwd: path.dirname(executable),
  windowsHide: true,
  env: {
    ...process.env,
    GPT_ACCOUNT_MANAGER_E2E: '1',
    GPT_ACCOUNT_MANAGER_LIFECYCLE_SMOKE: '1',
    GPT_ACCOUNT_MANAGER_LIFECYCLE_STATUS_FILE: lifecycleStatusFile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let desktopOutput = ''
child.stdout.on('data', (chunk) => { desktopOutput = `${desktopOutput}${chunk}`.slice(-4_000) })
child.stderr.on('data', (chunk) => { desktopOutput = `${desktopOutput}${chunk}`.slice(-4_000) })

let observed = false
let enginePid = 0
const deadline = Date.now() + 10_000
while (Date.now() < deadline && child.exitCode === null) {
  const status = readLifecycleStatus()
  if (status?.state === 'ready' && Number(status.pid) > 0) {
    observed = true
    enginePid = Number(status.pid)
    break
  }
  await delay(100)
}
if (!observed) {
  child.kill()
  const lifecycleStatus = existsSync(lifecycleStatusFile) ? readFileSync(lifecycleStatusFile, 'utf8') : ''
  rmSync(smokeUserData, { recursive: true, force: true })
  throw new Error(`desktop app did not start the embedded login engine${lifecycleStatus ? `\nstatus: ${lifecycleStatus}` : ''}${desktopOutput.trim() ? `\n${desktopOutput.trim()}` : ''}`)
}

await Promise.race([
  new Promise((resolve, reject) => {
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`desktop exited with ${code}`)))
  }),
  delay(15_000).then(() => { throw new Error('desktop lifecycle smoke timed out') }),
])

const stopDeadline = Date.now() + 5_000
while (Date.now() < stopDeadline && processExists(enginePid)) await delay(100)
if (processExists(enginePid)) throw new Error(`embedded login engine remained after desktop exit (pid=${enginePid})`)
rmSync(smokeUserData, { recursive: true, force: true })
console.log('desktop lifecycle smoke passed (embedded engine started and stopped with Electron)')

function readLifecycleStatus() {
  if (!existsSync(lifecycleStatusFile)) return null
  try { return JSON.parse(readFileSync(lifecycleStatusFile, 'utf8')) } catch { return null }
}

function processExists(pid) {
  if (!pid) return false
  const result = spawnSync('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
  return result.stdout.includes(`\"${pid}\"`)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.cwd()
const executableArgument = process.argv.slice(2).find((value) => !value.startsWith('--'))
const packagedExecutable = executableArgument ? path.resolve(executableArgument) : ''
const electron = packagedExecutable || path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const psql = packagedExecutable
  ? path.join(path.dirname(packagedExecutable), 'resources', 'postgresql', 'bin', 'psql.exe')
  : path.join(root, 'vendor', 'postgresql', 'pgsql', 'bin', 'psql.exe')
const userData = mkdtempSync(path.join(os.tmpdir(), 'gptam-postgres-'))
const lifecycleStatusFile = path.join(userData, 'login-service-status.json')
const dataDirectory = path.join(userData, 'postgresql', 'data')
if (process.argv.includes('--partial')) {
  mkdirSync(dataDirectory, { recursive: true })
  writeFileSync(path.join(dataDirectory, 'interrupted-init.tmp'), 'partial initialization fixture')
}
const pidFile = path.join(dataDirectory, 'postmaster.pid')
const launchArgs = packagedExecutable
  ? ['--disable-gpu', '--disable-gpu-sandbox', `--user-data-dir=${userData}`]
  : [root, '--disable-gpu', '--disable-gpu-sandbox', `--user-data-dir=${userData}`]
const child = spawn(electron, launchArgs, {
  cwd: root,
  windowsHide: true,
  env: {
    ...process.env,
    GPT_ACCOUNT_MANAGER_E2E: '1',
    GPT_ACCOUNT_MANAGER_LIFECYCLE_SMOKE: '1',
    GPT_ACCOUNT_MANAGER_POSTGRES_SMOKE: '1',
    GPT_ACCOUNT_MANAGER_LIFECYCLE_STATUS_FILE: lifecycleStatusFile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let output = ''
child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8_000) })
child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8_000) })

const deadline = Date.now() + 30_000
let port = 0
let serverPid = 0
let databaseReady = false
while (Date.now() < deadline && child.exitCode === null) {
  if (existsSync(pidFile)) {
    const lines = readFileSync(pidFile, 'utf8').split(/\r?\n/)
    serverPid = Number(lines[0])
    port = Number(lines[3])
    const probe = spawnSync(psql, [
      '-h', '127.0.0.1', '-p', String(port), '-U', 'gptam', '-d', 'gpt_account_manager',
      '-Atc', "SELECT count(*) FROM pg_indexes WHERE indexname IN ('accounts_status_order_idx','accounts_search_trgm_idx','mailbox_token_cache_email_idx','mailbox_token_cache_expiry_idx')",
    ], { encoding: 'utf8', windowsHide: true })
    if (probe.status === 0 && Number(probe.stdout.trim()) === 4) {
      databaseReady = true
      break
    }
  }
  await delay(100)
}

if (!databaseReady || !port || !serverPid) {
  child.kill()
  throw new Error(`PostgreSQL did not become ready.\n${output}`)
}
const serviceDeadline = Date.now() + 15_000
let serviceStatus
while (Date.now() < serviceDeadline && child.exitCode === null) {
  if (existsSync(lifecycleStatusFile)) {
    serviceStatus = JSON.parse(readFileSync(lifecycleStatusFile, 'utf8'))
    break
  }
  await delay(100)
}
if (serviceStatus?.state !== 'ready') {
  child.kill()
  throw new Error(`Packaged login service did not connect to embedded PostgreSQL.\n${JSON.stringify(serviceStatus)}\n${output}`)
}
if (process.argv.includes('--partial')) {
  const recovered = readdirSync(path.dirname(dataDirectory)).some((name) => name.startsWith('data.failed-'))
  if (!recovered) throw new Error('Interrupted PostgreSQL directory was not retained as a recovery backup')
}

const functional = spawnSync(psql, [
  '-h', '127.0.0.1', '-p', String(port), '-U', 'gptam', '-d', 'gpt_account_manager', '-v', 'ON_ERROR_STOP=1', '-Atc',
  `INSERT INTO accounts (id,email,password,sort_order,status,imported_at,updated_at) VALUES ('smoke@example.com','smoke@example.com','pw',1,'ready',now(),now()); INSERT INTO mailbox_token_cache (cache_key,email,client_id,scope_fingerprint,access_token,refresh_token,access_expires_at,updated_at) VALUES ('smoke-key','smoke@example.com','client','scope','at','rt',9999999999,1); SELECT email FROM accounts WHERE status='ready' ORDER BY sort_order LIMIT 1; SELECT refresh_token FROM mailbox_token_cache WHERE cache_key='smoke-key'; DELETE FROM mailbox_token_cache WHERE cache_key='smoke-key'; DELETE FROM accounts WHERE id='smoke@example.com';`,
], { encoding: 'utf8', windowsHide: true })
if (functional.status !== 0 || !functional.stdout.includes('smoke@example.com') || !functional.stdout.includes('rt')) {
  child.kill()
  throw new Error(`PostgreSQL CRUD smoke failed.\n${functional.stderr}\n${output}`)
}

await Promise.race([
  new Promise((resolve, reject) => child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Electron exited with ${code}\n${output}`)))),
  delay(20_000).then(() => { throw new Error('Electron/PostgreSQL shutdown timed out') }),
])

const stopDeadline = Date.now() + 10_000
while (Date.now() < stopDeadline && processExists(serverPid)) await delay(100)
if (processExists(serverPid)) throw new Error(`PostgreSQL remained running after app exit (pid=${serverPid})`)
rmSync(userData, { recursive: true, force: true })
console.log(`PostgreSQL lifecycle, schema, index and CRUD smoke passed (port ${port})`)

function processExists(pid) {
  const result = spawnSync('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
  return result.stdout.includes(`"${pid}"`)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

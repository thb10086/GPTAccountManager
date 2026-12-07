import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.cwd()
const source = path.join(process.env.APPDATA || '', 'gpt-account-manager', 'accounts.secure')
const useCurrentData = process.argv.includes('--current-data')
if (useCurrentData && !existsSync(source)) {
  console.log('legacy migration smoke skipped: accounts.secure was not found')
  process.exit(0)
}
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const psql = path.join(root, 'vendor', 'postgresql', 'pgsql', 'bin', 'psql.exe')
const userData = useCurrentData ? path.dirname(source) : mkdtempSync(path.join(os.tmpdir(), 'gptam-legacy-migration-'))
if (useCurrentData) {
  copyFileSync(source, `${source}.pre-postgresql-backup`)
} else {
  const now = new Date().toISOString()
  const fixtures = Array.from({ length: 3 }, (_, index) => ({
    id: `legacy-${index}@example.com`, email: `legacy-${index}@example.com`, password: `pw-${index}`,
    sortOrder: index, importedAt: now, updatedAt: now, status: 'ready',
    credentials: { email: `legacy-${index}@example.com`, accessToken: `token-${index}`, refreshCookie: '', apiKey: '' },
  }))
  writeFileSync(path.join(userData, 'accounts.secure'), JSON.stringify(fixtures), 'utf8')
}
const dataDirectory = path.join(userData, 'postgresql', 'data')
const pidFile = path.join(dataDirectory, 'postmaster.pid')
const electronArgs = [root, '--disable-gpu', '--disable-gpu-sandbox']
if (!useCurrentData) electronArgs.push(`--user-data-dir=${userData}`)
const child = spawn(electron, electronArgs, {
  cwd: root,
  windowsHide: true,
  env: { ...process.env, GPT_ACCOUNT_MANAGER_E2E: '1', GPT_ACCOUNT_MANAGER_LIFECYCLE_SMOKE: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8_000) })
child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8_000) })

let migratedCount = 0
const deadline = Date.now() + 30_000
while (Date.now() < deadline && child.exitCode === null) {
  if (existsSync(pidFile)) {
    const lines = readFileSync(pidFile, 'utf8').split(/\r?\n/)
    const port = Number(lines[3])
    const probe = spawnSync(psql, [
      '-h', '127.0.0.1', '-p', String(port), '-U', 'gptam', '-d', 'gpt_account_manager', '-Atc',
      "SELECT count(*) FROM accounts WHERE email <> '' AND password <> ''",
    ], { encoding: 'utf8', windowsHide: true })
    if (probe.status === 0 && Number(probe.stdout.trim()) > 0) {
      migratedCount = Number(probe.stdout.trim())
      break
    }
  }
  await delay(100)
}
if (!migratedCount) {
  child.kill()
  throw new Error(`Legacy accounts were not migrated\n${output}`)
}

await new Promise((resolve, reject) => child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Electron exited with ${code}\n${output}`))))
const backups = readdirSync(userData).filter((name) => /^accounts\.secure\.migrated-.+\.bak$/.test(name))
if (existsSync(path.join(userData, 'accounts.secure')) || backups.length !== 1) {
  throw new Error(`Legacy source was not converted to exactly one backup: ${backups.join(', ')}`)
}
if (!useCurrentData) rmSync(userData, { recursive: true, force: true })
console.log(`legacy account store migration passed (${migratedCount} accounts, backup retained)`)

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

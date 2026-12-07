import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { get } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const version = '17.10-1'
const archiveUrl = `https://get.enterprisedb.com/postgresql/postgresql-${version}-windows-x64-binaries.zip`
const expectedSha256 = 'F9AAFCA58E7026A1EF2CAEEE711ACF761671E57904D430ADC85F468374F5A821'
const cacheDir = join(root, '.build-cache', 'postgresql-17.10')
const archivePath = join(cacheDir, `postgresql-${version}-windows-x64-binaries.zip`)
const runtimeRoot = join(root, 'vendor', 'postgresql')
const postgresExe = join(runtimeRoot, 'pgsql', 'bin', 'postgres.exe')

if (process.platform !== 'win32') {
  throw new Error('The bundled PostgreSQL runtime currently targets Windows x64 only.')
}

if (await isPrepared()) {
  console.log('PostgreSQL 17.10 runtime is ready.')
  process.exit(0)
}

await mkdir(cacheDir, { recursive: true })
if (!existsSync(archivePath) || (await sha256(archivePath)) !== expectedSha256) {
  await rm(archivePath, { force: true })
  console.log(`Downloading PostgreSQL ${version}...`)
  await download(archiveUrl, archivePath)
}
const actualHash = await sha256(archivePath)
if (actualHash !== expectedSha256) {
  throw new Error(`PostgreSQL archive checksum mismatch: ${actualHash}`)
}

await rm(runtimeRoot, { recursive: true, force: true })
await mkdir(runtimeRoot, { recursive: true })
const sevenZip = join(root, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe')
if (!existsSync(sevenZip)) throw new Error('7zip-bin is missing; restore project dependencies first.')
await run(sevenZip, [
  'x', archivePath,
  'pgsql\\bin\\*',
  'pgsql\\lib\\*',
  'pgsql\\share\\*',
  'pgsql\\server_license.txt',
  'pgsql\\commandlinetools_3rd_party_licenses.txt',
  `-o${runtimeRoot}`,
  '-y',
])
if (!(await isPrepared())) throw new Error('PostgreSQL runtime extraction did not produce postgres.exe.')
console.log('PostgreSQL 17.10 runtime prepared and checksum verified.')

async function isPrepared() {
  try {
    return (await stat(postgresExe)).size > 0
  } catch {
    return false
  }
}

async function sha256(file) {
  const data = await readFile(file)
  return createHash('sha256').update(data).digest('hex').toUpperCase()
}

function download(url, target, redirects = 0) {
  return new Promise((resolvePromise, reject) => {
    const request = get(url, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        if (redirects >= 5) return reject(new Error('Too many PostgreSQL download redirects.'))
        return download(new URL(response.headers.location, url).toString(), target, redirects + 1)
          .then(resolvePromise, reject)
      }
      if (response.statusCode !== 200) {
        response.resume()
        return reject(new Error(`PostgreSQL download failed: HTTP ${response.statusCode}`))
      }
      const output = createWriteStream(target)
      response.pipe(output)
      output.on('finish', () => output.close(resolvePromise))
      output.on('error', reject)
    })
    request.on('error', reject)
  })
}

function run(command, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('exit', (code) => code === 0
      ? resolvePromise()
      : reject(new Error(`${command} exited with ${code}`)))
  })
}

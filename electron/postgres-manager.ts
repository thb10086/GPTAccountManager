import { app } from 'electron'
import { closeSync, openSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import postgres, { type Sql } from 'postgres'

const DATABASE_NAME = 'gpt_account_manager'
const DATABASE_USER = 'gptam'
const FIRST_PORT = 55432
const LAST_PORT = 55531
const BIN_EXT = process.platform === 'win32' ? '.exe' : ''

export interface PostgresStatus {
  state: 'stopped' | 'starting' | 'ready' | 'error'
  engine: 'PostgreSQL'
  version: string
  host: '127.0.0.1'
  port?: number
  database: string
  dataDirectory: string
  error?: string
}

class PostgresManager {
  private state: PostgresStatus['state'] = 'stopped'
  private error?: string
  private port?: number
  private client?: Sql
  private child?: ChildProcess
  private startFlight?: Promise<Sql>
  private healthFlight?: Promise<Sql>
  private lastHealthyAt = 0
  private healthTimer?: ReturnType<typeof setInterval>
  private useRestrictedLauncher = false

  getStatus(): PostgresStatus {
    return {
      state: this.state,
      engine: 'PostgreSQL',
      version: '17.10',
      host: '127.0.0.1',
      port: this.port,
      database: DATABASE_NAME,
      dataDirectory: this.dataDirectory,
      error: this.error,
    }
  }

  async ensureReady(): Promise<Sql> {
    if (this.client && this.state === 'ready') {
      if (Date.now() - this.lastHealthyAt < 5_000) return this.client
      if (!this.healthFlight) {
        const current = this.client
        this.healthFlight = (async () => {
          try {
            await current`SELECT 1`
            this.lastHealthyAt = Date.now()
            return current
          } catch {
            await this.invalidateClient(current)
            return this.startOnce()
          }
        })().finally(() => {
          this.healthFlight = undefined
        })
      }
      return this.healthFlight
    }
    return this.startOnce()
  }

  async repair(): Promise<Sql> {
    if (this.startFlight) await this.startFlight.catch(() => undefined)
    await this.invalidateClient()
    this.error = undefined
    this.state = 'stopped'
    return this.startOnce()
  }

  startHealthMonitor() {
    if (this.healthTimer) return
    this.healthTimer = setInterval(() => {
      void this.ensureReady().catch(() => undefined)
    }, 30_000)
    this.healthTimer.unref()
  }

  private startOnce(): Promise<Sql> {
    if (!this.startFlight) {
      this.startFlight = this.start().finally(() => {
        this.startFlight = undefined
      })
    }
    return this.startFlight
  }

  private async invalidateClient(expected?: Sql) {
    if (expected && this.client !== expected) return
    const client = this.client
    this.client = undefined
    this.lastHealthyAt = 0
    if (client) await client.end({ timeout: 2 }).catch(() => undefined)
  }

  async stop() {
    if (this.healthTimer) clearInterval(this.healthTimer)
    this.healthTimer = undefined
    const client = this.client
    this.client = undefined
    if (client) await client.end({ timeout: 5 }).catch(() => undefined)
    if (this.port && await this.clusterIsRunning()) {
      await run(this.pgCtl, ['stop', '-D', this.dataDirectory, '-m', 'fast', '-w', '-t', '15'])
        .catch(() => undefined)
    }
    this.child = undefined
    this.port = undefined
    this.lastHealthyAt = 0
    this.state = 'stopped'
  }

  private get runtimeDirectory() {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'postgresql')
      : path.join(process.cwd(), 'vendor', 'postgresql', 'pgsql')
  }

  private get dataDirectory() {
    return path.join(app.getPath('userData'), 'postgresql', 'data')
  }

  private get logPath() {
    return path.join(app.getPath('userData'), 'postgresql', 'postgresql.log')
  }

  private get startLockPath() {
    return path.join(app.getPath('userData'), 'postgresql', 'start.lock')
  }

  private get postgresExe() {
    return path.join(this.runtimeDirectory, 'bin', `postgres${BIN_EXT}`)
  }

  private get initDb() {
    return path.join(this.runtimeDirectory, 'bin', `initdb${BIN_EXT}`)
  }

  private get pgCtl() {
    return path.join(this.runtimeDirectory, 'bin', `pg_ctl${BIN_EXT}`)
  }

  private get pgIsReady() {
    return path.join(this.runtimeDirectory, 'bin', `pg_isready${BIN_EXT}`)
  }

  private get restrictedLauncher() {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'tools', 'restricted-launcher.exe')
      : path.join(process.cwd(), 'build', 'restricted-launcher.exe')
  }

  private async start(): Promise<Sql> {
    this.state = 'starting'
    this.error = undefined
    try {
      await this.assertRuntime()
      this.useRestrictedLauncher = await isElevatedProcess()
      const releaseStartLock = await this.acquireStartLock()
      try {
        await fs.mkdir(path.dirname(this.dataDirectory), { recursive: true })
        if (!await exists(path.join(this.dataDirectory, 'PG_VERSION'))) {
          if (await directoryHasEntries(this.dataDirectory)) {
            const failedDirectory = `${this.dataDirectory}.failed-${new Date().toISOString().replace(/[:.]/g, '-')}`
            await fs.rename(this.dataDirectory, failedDirectory)
          }
          await fs.mkdir(this.dataDirectory, { recursive: true })
          await this.runDatabaseBinary(this.initDb, [
            '-D', this.dataDirectory,
            '--username', DATABASE_USER,
            '--encoding', 'UTF8',
            '--locale', 'C',
            '--auth', 'trust',
            '--no-instructions',
          ])
        }

        const existingPort = await this.runningClusterPort()
        if (existingPort) {
          this.port = existingPort
        } else {
          this.port = await findAvailablePort(FIRST_PORT, LAST_PORT)
          await this.launchServer(this.port)
          await this.waitUntilReady(this.port)
        }

        const admin = postgres({
          host: '127.0.0.1',
          port: this.port,
          database: 'postgres',
          username: DATABASE_USER,
          max: 1,
          connect_timeout: 10,
          idle_timeout: 20,
        })
        try {
          const existing = await admin<{ exists: boolean }[]>`
            SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = ${DATABASE_NAME}) AS exists
          `
          if (!existing[0]?.exists) await admin.unsafe(`CREATE DATABASE ${DATABASE_NAME}`)
        } finally {
          await admin.end({ timeout: 5 })
        }

        this.client = postgres({
          host: '127.0.0.1',
          port: this.port,
          database: DATABASE_NAME,
          username: DATABASE_USER,
          max: 12,
          connect_timeout: 10,
          idle_timeout: 30,
          max_lifetime: 60 * 30,
          prepare: true,
          onnotice: () => undefined,
        })
        await this.client`SELECT 1`
        this.lastHealthyAt = Date.now()
        this.state = 'ready'
        return this.client
      } finally {
        await releaseStartLock()
      }
    } catch (error) {
      // Never retain a half-open pool after startup/probe failure. Without this,
      // later self-heal attempts can keep reusing a client that already failed.
      await this.invalidateClient()
      this.state = 'error'
      this.error = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  private async assertRuntime() {
    for (const binary of [this.postgresExe, this.initDb, this.pgCtl]) {
      if (!await exists(binary)) throw new Error(`PostgreSQL 运行文件缺失：${binary}`)
    }
    if (await isElevatedProcess() && !await exists(this.restrictedLauncher)) {
      throw new Error(`PostgreSQL 受限启动器缺失：${this.restrictedLauncher}`)
    }
  }

  private async launchServer(port: number) {
    await fs.mkdir(path.dirname(this.logPath), { recursive: true })
    const logFd = openSync(this.logPath, 'a')
    try {
      const tuning = postgresTuning()
      const postgresArguments = [
        '-D', this.dataDirectory,
        '-h', '127.0.0.1',
        '-p', String(port),
        '-c', `max_connections=${tuning.maxConnections}`,
        '-c', `shared_buffers=${tuning.sharedBuffers}`,
        '-c', `effective_cache_size=${tuning.effectiveCacheSize}`,
        '-c', `work_mem=${tuning.workMem}`,
        '-c', `maintenance_work_mem=${tuning.maintenanceWorkMem}`,
        '-c', 'wal_compression=on',
        '-c', 'random_page_cost=1.1',
        '-c', 'effective_io_concurrency=0',
        '-c', 'synchronous_commit=on',
        '-c', 'log_min_messages=warning',
        ...(process.platform !== 'win32' ? ['-c', 'unix_socket_directories='] : []),
      ]
      const command = this.useRestrictedLauncher ? this.restrictedLauncher : this.postgresExe
      const commandArguments = this.useRestrictedLauncher
        ? [this.postgresExe, ...postgresArguments]
        : postgresArguments
      this.child = spawn(command, commandArguments, {
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
      })
      this.child.once('exit', (code) => {
        if (this.state === 'ready' || this.state === 'starting') {
          this.state = 'error'
          this.error = `PostgreSQL 服务意外退出（${code ?? 'unknown'}）`
          this.client = undefined
          this.lastHealthyAt = 0
        }
      })
      this.child.once('error', (error) => {
        this.state = 'error'
        this.error = error.message
      })
    } finally {
      closeSync(logFd)
    }
  }

  private async waitUntilReady(port: number) {
    const hasPgIsReady = await exists(this.pgIsReady)
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      if (hasPgIsReady) {
        const result = await run(this.pgIsReady, [
          '-h', '127.0.0.1', '-p', String(port), '-U', DATABASE_USER, '-d', 'postgres', '-q',
        ], true)
        if (result.code === 0) return
      } else if (await canQueryPostgres(port)) {
        return
      }
      if (this.child?.exitCode !== null || this.state === 'error') break
      await delay(200)
    }
    const tail = await readLogTail(this.logPath)
    throw new Error(`PostgreSQL 启动超时${tail ? `：${tail}` : ''}`)
  }

  private async clusterIsRunning() {
    const result = await run(this.pgCtl, ['status', '-D', this.dataDirectory], true)
    return result.code === 0
  }

  private async runningClusterPort() {
    const statusRunning = await this.clusterIsRunning()
    try {
      const lines = (await fs.readFile(path.join(this.dataDirectory, 'postmaster.pid'), 'utf8')).split(/\r?\n/)
      const pid = Number(lines[0])
      const value = Number(lines[3])
      if (Number.isInteger(value) && value > 0 && (statusRunning || (await isProcessAlive(pid) && await canConnect(value)))) return value
    } catch {
      // A short-lived pid-file read failure should not make us race another
      // instance. Fall through to the port probe below when pg_ctl reports a
      // running cluster.
    }
    if (!statusRunning) return undefined
    for (let port = FIRST_PORT; port <= LAST_PORT; port += 1) {
      if (await canConnect(port)) return port
    }
    throw new Error('检测到 PostgreSQL 已在运行，但无法读取监听端口；请关闭旧客户端后重试')
  }

  private async acquireStartLock() {
    await fs.mkdir(path.dirname(this.startLockPath), { recursive: true })
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      try {
        const handle = await fs.open(this.startLockPath, 'wx')
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8')
        } finally {
          await handle.close().catch(() => undefined)
        }
        let released = false
        return async () => {
          if (released) return
          released = true
          await fs.unlink(this.startLockPath).catch(() => undefined)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (await this.startLockIsStale()) {
          await fs.unlink(this.startLockPath).catch(() => undefined)
          continue
        }
        await delay(250)
      }
    }
    throw new Error('另一个客户端正在启动 PostgreSQL，请稍后重试')
  }

  private async startLockIsStale() {
    try {
      const stats = await fs.stat(this.startLockPath)
      if (Date.now() - stats.mtimeMs > 60_000) return true
      const content = await fs.readFile(this.startLockPath, 'utf8')
      const pid = Number(asLockRecord(content).pid)
      // A newly-created lock can be observed before the owner finishes
      // writing its metadata. Treat that short window as live; only an old
      // malformed lock is considered stale.
      if (!pid) return false
      return !(await isProcessAlive(pid))
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }

  private async runDatabaseBinary(binary: string, args: string[]) {
    return this.useRestrictedLauncher
      ? run(this.restrictedLauncher, [binary, ...args])
      : run(binary, args)
  }
}

async function exists(file: string) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function directoryHasEntries(directory: string) {
  try {
    const entries = await fs.readdir(directory)
    return entries.length > 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function isElevatedProcess() {
  if (process.platform !== 'win32') return false
  const result = await run('whoami.exe', ['/groups'], true)
  return result.code === 0 && (result.output.includes('S-1-16-12288') || result.output.includes('S-1-16-16384'))
}

function postgresTuning() {
  const totalGb = os.totalmem() / 1024 ** 3
  if (totalGb <= 4.5) {
    return {
      maxConnections: 20,
      sharedBuffers: '64MB',
      effectiveCacheSize: '256MB',
      workMem: '2MB',
      maintenanceWorkMem: '64MB',
    }
  }
  if (totalGb <= 10) {
    return {
      maxConnections: 28,
      sharedBuffers: '128MB',
      effectiveCacheSize: '512MB',
      workMem: '4MB',
      maintenanceWorkMem: '96MB',
    }
  }
  return {
    maxConnections: 40,
    sharedBuffers: '256MB',
    effectiveCacheSize: '768MB',
    workMem: '8MB',
    maintenanceWorkMem: '128MB',
  }
}

async function findAvailablePort(first: number, last: number) {
  for (let port = first; port <= last; port += 1) {
    if (await canListen(port)) return port
  }
  throw new Error(`没有可用的本地数据库端口（${first}-${last}）`)
}

function canListen(port: number) {
  return new Promise<boolean>((resolvePromise) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => resolvePromise(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePromise(true)))
  })
}

function canConnect(port: number) {
  return new Promise<boolean>((resolvePromise) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const finish = (value: boolean) => {
      socket.destroy()
      resolvePromise(value)
    }
    socket.setTimeout(250, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function canQueryPostgres(port: number) {
  const probe = postgres({
    host: '127.0.0.1',
    port,
    database: 'postgres',
    username: DATABASE_USER,
    max: 1,
    connect_timeout: 2,
    idle_timeout: 2,
    onnotice: () => undefined,
  })
  try {
    await probe`SELECT 1`
    return true
  } catch {
    return false
  } finally {
    await probe.end({ timeout: 1 }).catch(() => undefined)
  }
}

async function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function asLockRecord(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' ? parsed as { pid?: unknown } : {}
  } catch {
    return {}
  }
}

async function readLogTail(file: string) {
  try {
    const content = decodeNativeOutput(await fs.readFile(file))
    return content.trim().split(/\r?\n/).slice(-3).join(' | ')
  } catch {
    return ''
  }
}

function delay(ms: number) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function run(command: string, args: string[], allowFailure?: false): Promise<void>
function run(command: string, args: string[], allowFailure: true): Promise<{ code: number; output: string }>
function run(command: string, args: string[], allowFailure = false) {
  return new Promise<void | { code: number; output: string }>((resolvePromise, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const output: Buffer[] = []
    child.stdout?.on('data', (chunk) => { output.push(Buffer.from(chunk)) })
    child.stderr?.on('data', (chunk) => { output.push(Buffer.from(chunk)) })
    child.once('error', reject)
    child.once('exit', (code) => {
      const exitCode = code ?? -1
      const message = decodeNativeOutput(Buffer.concat(output))
      if (allowFailure) return resolvePromise({ code: exitCode, output: message })
      if (exitCode === 0) return resolvePromise()
      reject(new Error(`${path.basename(command)} 执行失败（${exitCode}）：${message.trim()}`))
    })
  })
}

function decodeNativeOutput(buffer: Buffer) {
  const utf8 = buffer.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buffer)
  } catch {
    return utf8
  }
}

export const postgresManager = new PostgresManager()

import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { access } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { postgresManager } from './postgres-manager'

export type LoginServiceState = 'stopped' | 'starting' | 'ready' | 'error'

export interface LoginServiceStatus {
  state: LoginServiceState
  managed: true
  url?: string
  pid?: number
  error?: string
  startedAt?: string
}

interface ServiceConnection {
  url: string
  token: string
}

const START_TIMEOUT_MS = 45_000
const HEALTH_INTERVAL_MS = 250
const MAX_RESTARTS = 2

/**
 * Owns the bundled FastAPI login engine for the whole Electron lifecycle.
 * The renderer never needs to know its random port or bearer token.
 */
class LoginServiceManager {
  private child: ChildProcess | null = null
  private connection: ServiceConnection | null = null
  private startPromise: Promise<ServiceConnection> | null = null
  private status: LoginServiceStatus = { state: 'stopped', managed: true }
  private stopping = false
  private restartCount = 0

  getStatus(): LoginServiceStatus {
    return { ...this.status }
  }

  async ensureRunning(): Promise<ServiceConnection> {
    if (this.connection && this.status.state === 'ready') return this.connection
    if (this.startPromise) return this.startPromise
    this.startPromise = this.start().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  async restart(): Promise<ServiceConnection> {
    await this.stop()
    this.stopping = false
    this.restartCount = 0
    return this.ensureRunning()
  }

  async stop(): Promise<void> {
    this.stopping = true
    const child = this.child
    this.child = null
    this.connection = null
    this.status = { state: 'stopped', managed: true }
    if (!child || child.killed) return
    child.kill()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL')
        resolve()
      }, 3_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  async cancelTask(taskId: string): Promise<void> {
    if (!taskId || !this.connection) return
    await fetch(`${this.connection.url}/auth/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: 'POST',
      headers: this.headers(this.connection.token),
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined)
  }

  async fetch(pathname: string, init: RequestInit = {}): Promise<Response> {
    const connection = await this.ensureRunning()
    return fetch(`${connection.url}${pathname}`, {
      ...init,
      headers: {
        ...this.headers(connection.token),
        ...(init.headers || {}),
      },
    })
  }

  private headers(token: string) {
    return { Authorization: `Bearer ${token}` }
  }

  private async start(): Promise<ServiceConnection> {
    this.stopping = false
    this.status = { state: 'starting', managed: true }
    const port = await findAvailablePort()
    const token = randomBytes(32).toString('hex')
    await postgresManager.ensureReady()
    const database = postgresManager.getStatus()
    if (!database.port) throw new Error('内嵌数据库尚未准备完成，无法启动账户登录服务')
    const command = await this.resolveCommand()
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      windowsHide: true,
      env: {
        ...process.env,
        OTP_HOST: '127.0.0.1',
        OTP_PORT: String(port),
        OTP_LOG_DIR: path.join(app.getPath('userData'), 'logs', 'login-service'),
        // The packaged resources directory is read-only. Keep reusable mail.com
        // OAuth tokens beside the PostgreSQL user data so app upgrades retain them.
        OTP_MAILCOM_TOKEN_CACHE: path.join(app.getPath('userData'), 'login-service-cache', 'mailcom-tokens.json'),
        GPTAM_PG_HOST: database.host,
        GPTAM_PG_PORT: String(database.port),
        GPTAM_PG_DATABASE: database.database,
        GPTAM_PG_USER: 'gptam',
        GPT_LOGIN_SERVICE_TOKEN: token,
        PYTHONUNBUFFERED: '1',
        PYTHONUTF8: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child
    const url = `http://127.0.0.1:${port}`
    let recentError = ''
    // Drain stdout so a large import cannot block Python's logging pipe.
    child.stdout!.on('data', () => undefined)
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (chunk: string) => {
      recentError = `${recentError}${chunk}`.slice(-2_000)
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      this.connection = null
      const detail = recentError.trim() || `进程退出（code=${code ?? '-'}, signal=${signal ?? '-'}）`
      this.status = { state: 'error', managed: true, error: detail }
      if (!this.stopping && this.restartCount < MAX_RESTARTS) {
        this.restartCount += 1
        setTimeout(() => void this.ensureRunning().catch(() => undefined), 1_000 * this.restartCount)
      }
    })
    child.on('error', (error) => {
      recentError = error.message
    })

    try {
      await waitForHealth(url, token, child, () => recentError)
      const connection = { url, token }
      this.connection = connection
      this.restartCount = 0
      this.status = {
        state: 'ready',
        managed: true,
        url,
        pid: child.pid,
        startedAt: new Date().toISOString(),
      }
      return connection
    } catch (error) {
      if (this.child === child) this.child = null
      if (!child.killed) child.kill()
      const message = error instanceof Error ? error.message : String(error)
      this.status = { state: 'error', managed: true, error: message }
      throw error
    }
  }

  private async resolveCommand(): Promise<{ executable: string; args: string[]; cwd: string }> {
    if (app.isPackaged) {
      const binName = process.platform === 'win32' ? 'gpt-login-service.exe' : 'gpt-login-service'
      const executable = path.join(process.resourcesPath, 'login-service', binName)
      await assertExists(executable, '安装包缺少内嵌登录引擎')
      return { executable, args: [], cwd: path.dirname(executable) }
    }

    const serviceDir = path.resolve(process.cwd(), 'login-service')
    const configured = process.env.GPT_LOGIN_SERVICE_PYTHON?.trim()
    const candidates = [
      configured,
      path.join(serviceDir, '.venv', 'Scripts', 'python.exe'),
      path.join(serviceDir, '.venv', 'bin', 'python'),
      path.join(serviceDir, '.venv', 'bin', 'python3'),
      path.resolve(process.cwd(), '.venv', 'Scripts', 'python.exe'),
      path.resolve(process.cwd(), '.venv', 'bin', 'python'),
    ].filter(Boolean) as string[]
    for (const executable of candidates) {
      if (await exists(executable)) return { executable, args: ['app.py'], cwd: serviceDir }
    }
    // PATH fallback is intentionally last; spawn errors are surfaced in Settings/Diagnostics.
    return { executable: process.platform === 'win32' ? 'python' : 'python3', args: ['app.py'], cwd: serviceDir }
  }
}

async function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

async function waitForHealth(
  url: string,
  token: string,
  child: ChildProcess,
  getError: () => string
) {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(getError().trim() || `内嵌登录引擎启动失败（退出码 ${child.exitCode}）`)
    }
    try {
      const response = await fetch(`${url}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2_000),
      })
      if (response.ok) return
    } catch {
      // Service is still importing dependencies or binding its port.
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
  }
  throw new Error(`内嵌登录引擎启动超时（${START_TIMEOUT_MS / 1_000}s）${getError().trim() ? `：${getError().trim()}` : ''}`)
}

async function exists(file: string) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

async function assertExists(file: string, message: string) {
  if (!(await exists(file))) throw new Error(`${message}：${file}`)
}

export const loginServiceManager = new LoginServiceManager()

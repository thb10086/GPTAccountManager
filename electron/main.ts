import { app, BrowserWindow, clipboard, dialog, ipcMain, net, safeStorage, session, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { createBrowserProfile, openChatGPTWindow, injectSession, clearBrowserProfile } from './browser'

const DIST = path.join(__dirname, '../dist')
const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const DATA_FILE_NAME = 'accounts.secure'
const SECURE_PREFIX = Buffer.from('GPTAM1\n')

// Load .env (project root / packaged dir) into process.env without extra deps.
// Never commit real secrets: keep them in .env (gitignored), see .env.example.
function loadEnvFile() {
  const candidates = [
    path.join(process.cwd(), '.env'),
    path.join(__dirname, '../.env'),
    path.join(__dirname, '../../.env'),
  ]
  for (const file of candidates) {
    let content: string
    try {
      content = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) continue
      const key = trimmed.slice(0, eq).trim()
      let value = trimmed.slice(eq + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      if (key && !(key in process.env)) process.env[key] = value
    }
  }
}

loadEnvFile()

// The endpoint can be replaced without rebuilding the desktop client.
const RELOGIN_ENDPOINT =
  process.env.GPT_RELOGIN_ENDPOINT || 'https://mailshop.closeai.hk/api/user/gpt/relogin/run'
const RELOGIN_API_KEY = process.env.GPT_RELOGIN_API_KEY || ''

let mainWindow: BrowserWindow | null = null

interface ImportTaskState {
  canceled: boolean
  controllers: Set<AbortController>
}

const importTasks = new Map<string, ImportTaskState>()

function getImportTask(taskId?: string) {
  if (!taskId) return undefined
  let task = importTasks.get(taskId)
  if (!task) {
    task = { canceled: false, controllers: new Set() }
    importTasks.set(taskId, task)
  }
  return task
}

function createTaskController(taskId?: string) {
  const task = getImportTask(taskId)
  const controller = new AbortController()
  if (task?.canceled) controller.abort()
  task?.controllers.add(controller)
  return {
    controller,
    release: () => task?.controllers.delete(controller),
  }
}

function isImportTaskCanceled(taskId?: string) {
  return Boolean(taskId && importTasks.get(taskId)?.canceled)
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#f4f6f8',
    title: 'GPT Account Manager',
    autoHideMenuBar: true,
    show: process.env.GPT_ACCOUNT_MANAGER_E2E !== '1',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  if (VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(VITE_DEV_SERVER_URL)
  } else {
    void mainWindow.loadFile(path.join(DIST, 'index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

app.whenReady().then(() => {
  registerIpcHandlers()
  createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

function registerIpcHandlers() {
  ipcMain.handle('accounts:load', async () => {
    try {
      return { success: true, data: await readAccounts() }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取本地账户失败') }
    }
  })

  ipcMain.handle('accounts:save', async (_event, accounts: unknown[]) => {
    try {
      if (!Array.isArray(accounts)) throw new Error('账户数据格式不正确')
      await writeAccounts(accounts)
      return { success: true, data: { savedAt: new Date().toISOString() } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '保存本地账户失败') }
    }
  })

  ipcMain.handle('accounts:exportText', async (_event, accounts: unknown[], requestedScope: unknown) => {
    try {
      if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('没有可导出的账户')
      const scope = requestedScope === 'available' || requestedScope === 'archived' ? requestedScope : 'all'
      const scopeInfo = {
        all: { title: '导出全部账户 TXT', file: 'all' },
        available: { title: '导出当前可用账户 TXT', file: 'available' },
        archived: { title: '导出已归档账户 TXT', file: 'archived' },
      }[scope]
      const rows = accounts.map((value) => asRecord(value))
      const lines = rows.map((account) => {
        const credentials = asRecord(account.credentials)
        return [account.email, account.password, credentials.accessToken]
          .map((field) => singleLine(field))
          .join('----')
      })
      const options = {
        title: scopeInfo.title,
        defaultPath: path.join(app.getPath('documents'), `gpt-accounts-${scopeInfo.file}-${exportFileStamp()}.txt`),
        filters: [{ name: 'TXT 文本文件', extensions: ['txt'] }],
      }
      const result = mainWindow
        ? await dialog.showSaveDialog(mainWindow, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) {
        return { success: true, data: { canceled: true, count: 0 } }
      }
      await fs.writeFile(result.filePath, lines.join('\r\n'), 'utf8')
      return {
        success: true,
        data: {
          canceled: false,
          filePath: result.filePath,
          count: lines.length,
          missingPassword: rows.filter((account) => !singleLine(account.password)).length,
          missingAccessToken: rows.filter((account) => !singleLine(asRecord(account.credentials).accessToken)).length,
        },
      }
    } catch (error) {
      return { success: false, error: errorMessage(error, '导出 TXT 失败') }
    }
  })

  ipcMain.handle('account:fetchSnapshot', async (_event, email: string, password: string, taskId?: string) => {
    try {
      const credentials = await relogin(email, password, taskId)
      const accountInfo = await queryAccountInfo(credentials.accessToken, taskId)
      return {
        success: true,
        data: {
          credentials,
          accountInfo,
          rechargeToken: buildRechargeToken(credentials, accountInfo),
        },
      }
    } catch (error) {
      return { success: false, error: errorMessage(error, '账户导入失败') }
    }
  })

  ipcMain.handle('accounts:fetchSnapshots', async (_event, accounts: unknown[], rawOptions: unknown) => {
    try {
      if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('没有可导入的账户')
      const normalized = accounts.map((value) => {
        const account = asRecord(value)
        return {
          email: String(account.email || '').trim().toLowerCase(),
          password: String(account.password || ''),
        }
      })
      if (normalized.some((account) => !account.email || !account.password)) {
        throw new Error('批量账户数据不完整')
      }
      const options = asRecord(rawOptions)
      const taskId = String(options.taskId || '')
      if (!taskId) throw new Error('批量导入任务缺少 taskId')
      if (isImportTaskCanceled(taskId)) throw new Error('导入任务已取消')
      const infoConcurrency = Math.min(12, Math.max(1, Math.round(Number(options.infoConcurrency) || 3)))
      return { success: true, data: await fetchAccountSnapshotsBatch(normalized, taskId, infoConcurrency) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '批量账户导入失败') }
    }
  })

  ipcMain.handle('accounts:cancelFetchTask', async (_event, taskId: string) => {
    const task = getImportTask(String(taskId || ''))
    if (!task) return { success: true, data: { canceled: false } }
    task.canceled = true
    for (const controller of task.controllers) controller.abort()
    return { success: true, data: { canceled: true } }
  })

  ipcMain.handle('accounts:finishFetchTask', async (_event, taskId: string) => {
    importTasks.delete(String(taskId || ''))
    return { success: true }
  })

  ipcMain.handle(
    'browser:openChatGPT',
    async (_event, profileId: string, refreshCookie: string) => {
      try {
        if (!refreshCookie) throw new Error('当前账户没有可用的 Session Cookie')
        const profileSession = createBrowserProfile(profileId)
        const win = await openChatGPTWindow(profileSession, profileId)
        await injectSession(win, profileSession, refreshCookie)
        return { success: true }
      } catch (error) {
        return { success: false, error: errorMessage(error, '打开登录浏览器失败') }
      }
    }
  )

  ipcMain.handle('browser:clearProfile', async (_event, profileId: string) => {
    try {
      await clearBrowserProfile(profileId)
      return { success: true }
    } catch (error) {
      return { success: false, error: errorMessage(error, '清理浏览器数据失败') }
    }
  })

  ipcMain.handle('payment:createPhilippinesLink', async (_event, accessToken: string) => {
    try {
      return { success: true, data: await createPhilippinesPaymentLink(accessToken) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '菲律宾区支付链接生成失败') }
    }
  })

  ipcMain.handle('system:openExternal', async (_event, rawUrl: string) => {
    try {
      const url = new URL(rawUrl)
      const host = url.hostname.toLowerCase()
      const allowed = host === 'chatgpt.com' || host.endsWith('.chatgpt.com') ||
        host === 'stripe.com' || host.endsWith('.stripe.com')
      if (url.protocol !== 'https:' || !allowed) throw new Error('不允许打开该地址')
      await shell.openExternal(url.toString())
      return { success: true }
    } catch (error) {
      return { success: false, error: errorMessage(error, '打开支付链接失败') }
    }
  })

  ipcMain.handle('system:copyText', async (_event, value: string) => {
    try {
      if (typeof value !== 'string' || !value) throw new Error('没有可复制的内容')
      clipboard.writeText(value)
      return { success: true }
    } catch (error) {
      return { success: false, error: errorMessage(error, '复制失败') }
    }
  })

  ipcMain.handle('credential:resolveSessionToken', async (_event, rawToken: string) => {
    try {
      return { success: true, data: await resolveSessionToken(rawToken) }
    } catch (error) {
      return { success: false, error: errorMessage(error, 'Session Token 补全失败') }
    }
  })

  ipcMain.handle('credential:exportFiles', async (_event, rawFiles: unknown[], rawBundleName: string) => {
    try {
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) throw new Error('没有可导出的转换结果')
      const files = rawFiles.map((value, index) => {
        const record = asRecord(value)
        const name = safeExportFileName(String(record.name || `credential-${index + 1}.json`))
        const content = String(record.content || '')
        if (!content) throw new Error(`第 ${index + 1} 个导出文件内容为空`)
        return { name, content }
      })
      const bundleName = safeExportFileName(String(rawBundleName || 'credentials'))
      const multiple = files.length > 1
      const extension = multiple ? 'zip' : path.extname(files[0].name).replace(/^\./, '') || 'json'
      const defaultName = multiple ? `${bundleName}-${exportFileStamp()}.zip` : files[0].name
      const options = {
        title: multiple ? `导出 ${files.length} 个凭证文件` : '导出凭证文件',
        defaultPath: path.join(app.getPath('documents'), defaultName),
        filters: [{ name: multiple ? 'ZIP 压缩包' : 'JSON 文件', extensions: [extension] }],
      }
      const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return { success: true, data: { canceled: true, count: 0 } }
      const output = multiple
        ? createStoredZip(files.map((file) => ({ name: file.name, data: Buffer.from(file.content, 'utf8') })))
        : Buffer.from(files[0].content, 'utf8')
      await fs.writeFile(result.filePath, output)
      return { success: true, data: { canceled: false, filePath: result.filePath, count: files.length } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '导出转换结果失败') }
    }
  })

  ipcMain.handle('system:diagnostics', async () => {
    try {
      return { success: true, data: await runSystemDiagnostics() }
    } catch (error) {
      return { success: false, error: errorMessage(error, '系统诊断失败') }
    }
  })
}

async function resolveSessionToken(rawToken: string) {
  const sessionToken = normalizeSessionToken(rawToken)
  if (sessionToken.length < 20 || sessionToken.length > 8192 || /\s/.test(sessionToken)) {
    throw new Error('Session Token 格式不正确')
  }
  const partition = `credential-converter-${randomUUID()}`
  const isolatedSession = session.fromPartition(partition, { cache: false })
  const cookieNames = ['__Secure-next-auth.session-token', '__Secure-authjs.session-token']
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 30_000)
  try {
    for (const name of cookieNames) {
      await isolatedSession.cookies.set({
        url: 'https://chatgpt.com',
        name,
        value: sessionToken,
        secure: true,
        httpOnly: true,
        sameSite: 'no_restriction',
      })
    }
    const response = await isolatedSession.fetch('https://chatgpt.com/api/auth/session', {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Referer: 'https://chatgpt.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      },
      signal: controller.signal,
    })
    if (response.status === 401 || response.status === 403) throw new Error('Session Token 已失效或无权访问')
    if (!response.ok) throw new Error(`Session 接口返回 HTTP ${response.status}`)
    const payload = asRecord(await response.json())
    const accessToken = String(payload.accessToken || payload.access_token || '')
    if (!accessToken) throw new Error('Session Token 未换取到 Access Token，可能已经失效')
    const accountInfo = await queryAccountInfo(accessToken)
    const user = asRecord(payload.user)
    const account = asRecord(payload.account)
    return {
      accessToken,
      sessionToken,
      user: {
        id: String(user.id || accountInfo.userId || ''),
        email: String(user.email || accountInfo.email || ''),
        name: String(user.name || accountInfo.name || ''),
      },
      account: {
        id: String(account.id || accountInfo.accountId || ''),
        planType: String(account.planType || account.plan_type || accountInfo.planType || 'free'),
      },
      expires: String(payload.expires || accountInfo.expiresAt || ''),
      warnings: accountInfo.warnings,
    }
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('Session 接口请求超时，请检查网络后重试')
    throw new Error(networkErrorMessage(error, 'Session Token 请求失败'))
  } finally {
    clearTimeout(timeout)
    await isolatedSession.clearStorageData().catch(() => undefined)
  }
}

function normalizeSessionToken(raw: string) {
  let value = String(raw || '').trim()
  const matched = value.match(/(?:__Secure-next-auth\.session-token|__Secure-authjs\.session-token)=([^;\s]+)/i)
  if (matched) value = matched[1]
  return value.replace(/^['"]|['"]$/g, '')
}

async function runSystemDiagnostics() {
  const targets = [
    { id: 'login-service', name: '账户登录服务', url: RELOGIN_ENDPOINT },
    { id: 'chatgpt-session', name: 'ChatGPT Session 服务', url: 'https://chatgpt.com/api/auth/session' },
    { id: 'chatgpt-api', name: 'ChatGPT 主站', url: 'https://chatgpt.com/' },
  ]
  const checks = await Promise.all(targets.map(async (target) => {
    const startedAt = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 12_000)
    try {
      const response = await net.fetch(target.url, { method: 'HEAD', signal: controller.signal })
      return {
        id: target.id,
        name: target.name,
        ok: response.status < 500,
        latencyMs: Date.now() - startedAt,
        status: response.status,
        detail: response.status < 500 ? '网络可达' : `服务返回 HTTP ${response.status}`,
      }
    } catch (error) {
      return {
        id: target.id,
        name: target.name,
        ok: false,
        latencyMs: Date.now() - startedAt,
        detail: networkErrorMessage(error, '连接失败'),
      }
    } finally {
      clearTimeout(timeout)
    }
  }))
  return {
    appVersion: app.getVersion(),
    platform: `${process.platform} ${process.arch}`,
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    checkedAt: new Date().toISOString(),
    checks,
  }
}

function safeExportFileName(value: string) {
  return value.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/[. ]+$/g, '').slice(0, 140) || 'credentials.json'
}

function createStoredZip(files: Array<{ name: string; data: Buffer }>) {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const checksum = crc32(file.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(file.data.length, 18)
    local.writeUInt32LE(file.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    localParts.push(local, name, file.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(file.data.length, 20)
    central.writeUInt32LE(file.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.length + name.length + file.data.length
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, ...centralParts, end])
}

function crc32(buffer: Buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function createPhilippinesPaymentLink(accessToken: string) {
  if (!accessToken || accessToken.split('.').length !== 3) {
    throw new Error('当前账户没有有效的 Access Token')
  }

  const checkoutController = new AbortController()
  const checkoutTimeout = setTimeout(() => checkoutController.abort(), 30_000)
  let checkoutResponse: Response
  try {
    checkoutResponse = await net.fetch('https://chatgpt.com/backend-api/payments/checkout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: '*/*',
        Origin: 'https://chatgpt.com',
        Referer: 'https://chatgpt.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'sec-ch-ua': '"Chromium";v="142", "Not?A_Brand";v="24", "Google Chrome";v="142"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'oai-device-id': randomUUID(),
        'oai-language': 'en-US',
      },
      body: JSON.stringify({
        plan_name: 'chatgptplusplan',
        billing_details: { country: 'PH', currency: 'PHP' },
      }),
      signal: checkoutController.signal,
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('ChatGPT Checkout 请求超时，请检查网络后重试')
    throw new Error(networkErrorMessage(error, 'ChatGPT Checkout 连接失败'))
  } finally {
    clearTimeout(checkoutTimeout)
  }

  if (!checkoutResponse.ok) {
    const detail = (await checkoutResponse.text()).slice(0, 240)
    if (checkoutResponse.status === 401 || checkoutResponse.status === 403) {
      throw new Error(`账户认证已失效（HTTP ${checkoutResponse.status}），请先重新获取凭证`)
    }
    throw new Error(`ChatGPT Checkout 返回 HTTP ${checkoutResponse.status}${detail ? `：${detail}` : ''}`)
  }

  const checkout = asRecord(await checkoutResponse.json())
  const sessionId = String(checkout.checkout_session_id || checkout.session_id || '')
  const publishableKey = String(checkout.publishable_key || checkout.stripe_public_key || '')
  const provider = String(checkout.checkout_provider || 'stripe').toLowerCase()
  const processorEntity = String(checkout.processor_entity || 'openai_ie')
  if (!/^cs_(?:live|test)_/.test(sessionId)) throw new Error('Checkout 响应缺少有效的 Session ID')

  const canonicalUrl = `https://chatgpt.com/checkout/${encodeURIComponent(processorEntity)}/${encodeURIComponent(sessionId)}`
  let url = canonicalUrl
  let source: 'stripe_hosted' | 'chatgpt_checkout' = 'chatgpt_checkout'
  let warning = ''
  let expiresAt = normalizePaymentExpiry(checkout.expires_at)

  if (publishableKey && provider !== 'open_ai') {
    try {
      const form = new URLSearchParams({
        browser_locale: 'en-US',
        browser_timezone: 'Asia/Manila',
        key: publishableKey,
        _stripe_version: '2025-02-24.acacia',
      })
      const initController = new AbortController()
      const initTimeout = setTimeout(() => initController.abort(), 30_000)
      const initResponse = await net.fetch(`https://api.stripe.com/v1/payment_pages/${sessionId}/init`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://js.stripe.com',
          Referer: 'https://js.stripe.com/',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36',
        },
        body: form,
        signal: initController.signal,
      }).finally(() => clearTimeout(initTimeout))
      if (initResponse.ok) {
        const init = asRecord(await initResponse.json())
        const hostedUrl = String(init.stripe_hosted_url || init.hosted_url || '')
        if (hostedUrl.startsWith('https://')) {
          url = hostedUrl
          source = 'stripe_hosted'
        }
        expiresAt ||= normalizePaymentExpiry(init.expires_at)
      } else {
        warning = `Stripe 托管页初始化返回 HTTP ${initResponse.status}，已改用 ChatGPT 支付地址`
      }
    } catch (error) {
      warning = `Stripe 托管页初始化失败，已改用 ChatGPT 支付地址：${networkErrorMessage(error, '网络错误')}`
    }
  }

  const createdAt = new Date().toISOString()
  return {
    id: sessionId,
    url,
    checkoutSessionId: sessionId,
    processorEntity,
    provider,
    plan: 'plus' as const,
    region: 'PH' as const,
    currency: 'PHP' as const,
    createdAt,
    expiresAt: expiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    source,
    warning: warning || undefined,
  }
}

function normalizePaymentExpiry(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value > 10_000_000_000 ? value : value * 1000).toISOString()
  }
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return ''
}

async function fetchAccountSnapshotsBatch(
  accounts: Array<{ email: string; password: string }>,
  taskId: string,
  infoConcurrency: number
) {
  const startedAt = Date.now()
  const loginResults = await reloginBatch(accounts, taskId)
  const results: Array<{
    email: string
    success: boolean
    snapshot?: ReturnType<typeof buildRechargeSnapshot>
    error?: string
  }> = accounts.map((account) => ({
    email: account.email,
    success: false,
    error: loginResults.errors.get(account.email) || '批量接口未返回该账户结果',
  }))

  const successful = accounts
    .map((account, index) => ({ account, index, credentials: loginResults.credentials.get(account.email) }))
    .filter((item) => Boolean(item.credentials))
  let nextIndex = 0
  const worker = async () => {
    while (nextIndex < successful.length) {
      if (isImportTaskCanceled(taskId)) return
      const item = successful[nextIndex++]
      try {
        const accountInfo = await queryAccountInfo(item.credentials!.accessToken, taskId)
        results[item.index] = {
          email: item.account.email,
          success: true,
          snapshot: buildRechargeSnapshot(item.credentials!, accountInfo),
        }
      } catch (error) {
        results[item.index] = {
          email: item.account.email,
          success: false,
          error: errorMessage(error, '账户信息获取失败'),
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(infoConcurrency, successful.length) }, () => worker()))
  if (isImportTaskCanceled(taskId)) throw new Error('导入任务已取消')
  const succeeded = results.filter((item) => item.success).length
  return {
    results,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    elapsedMs: Date.now() - startedAt,
  }
}

function buildRechargeSnapshot(credentials: any, accountInfo: any) {
  return {
    credentials,
    accountInfo,
    rechargeToken: buildRechargeToken(credentials, accountInfo),
  }
}

async function reloginBatch(accounts: Array<{ email: string; password: string }>, taskId?: string) {
  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 240_000)
  let response: Response
  try {
    response = await net.fetch(RELOGIN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RELOGIN_API_KEY}`,
      },
      body: JSON.stringify({
        accounts: accounts.map((account) => ({
          email: account.email,
          password: account.password,
        })),
        outputDelimiter: '----',
        outputFields: [
          'email',
          'web.accessToken',
          'web.refreshCookie',
          'platform.apiKey',
        ],
        outputTemplate: '',
        taskId: `gpt-account-manager-${randomUUID()}`,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new Error(isImportTaskCanceled(taskId) ? '导入任务已取消' : '批量登录服务请求超时')
    }
    throw new Error(networkErrorMessage(error, '批量登录服务连接失败'))
  } finally {
    clearTimeout(timeout)
    release()
  }

  if (!response.ok) throw new Error(`批量登录服务返回 HTTP ${response.status}`)
  let payload: any
  try {
    payload = await response.json()
  } catch {
    throw new Error('批量登录服务返回了无法解析的数据')
  }
  if (payload?.code !== 0) throw new Error(payload?.msg || '批量登录服务未返回有效结果')

  const data = asRecord(payload.data)
  const credentials = new Map<string, any>()
  const errors = new Map<string, string>()
  const knownEmails = new Set(accounts.map((account) => account.email))
  const outputLines = String(data.output || '').split(/\r?\n/).filter(Boolean)
  for (const line of outputLines) {
    const [rawEmail, accessToken, refreshCookie, apiKey] = line.split('----')
    const email = String(rawEmail || '').trim().toLowerCase()
    if (!knownEmails.has(email) || !accessToken) continue
    credentials.set(email, {
      email,
      accessToken,
      refreshCookie: refreshCookie || '',
      apiKey: apiKey || '',
      billingInfo: {
        chargedCredits: toOptionalNumber(data.chargedCredits),
        creditsBalance: toOptionalNumber(data.creditsBalance),
        unitPrice: toOptionalNumber(data.unitPrice),
      },
    })
  }

  const auxiliaryLines = [data.errorOutput, data.pendingOutput]
    .flatMap((value) => String(value || '').split(/\r?\n/))
    .filter(Boolean)
  for (const line of auxiliaryLines) {
    const email = [...knownEmails].find((candidate) => line.toLowerCase().includes(candidate))
    if (!email) continue
    const fields = line.split('----')
    const detail = String(fields.at(-1) || '').trim()
    errors.set(email, detail && detail !== accounts.find((account) => account.email === email)?.password
      ? detail
      : '批量登录失败')
  }
  for (const account of accounts) {
    if (!credentials.has(account.email) && !errors.has(account.email)) {
      errors.set(account.email, Number(data.pendingCount) > 0 ? '批量登录任务未完成' : '批量接口未返回该账户凭证')
    }
  }
  return { credentials, errors }
}

async function relogin(email: string, password: string, taskId?: string) {
  const normalizedEmail = String(email || '').trim().toLowerCase()
  if (!normalizedEmail || !password) throw new Error('邮箱和密码不能为空')
  if (!RELOGIN_API_KEY) throw new Error('未配置 GPT_RELOGIN_API_KEY')

  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 60_000)
  let response: Response
  try {
    response = await net.fetch(RELOGIN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RELOGIN_API_KEY}`,
      },
      body: JSON.stringify({
        input: `${normalizedEmail}----${password}`,
        delimiter: '----',
        emailColumn: 1,
        passwordColumn: 2,
        outputDelimiter: '----',
        outputFields: [
          'email',
          'web.accessToken',
          'web.refreshCookie',
          'platform.apiKey',
        ],
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new Error(isImportTaskCanceled(taskId) ? '导入任务已取消' : '登录服务请求超时')
    }
    throw new Error(networkErrorMessage(error, '登录服务连接失败'))
  } finally {
    clearTimeout(timeout)
    release()
  }

  if (!response.ok) throw new Error(`登录服务返回 HTTP ${response.status}`)
  let payload: any
  try {
    payload = await response.json()
  } catch {
    throw new Error('登录服务返回了无法解析的数据')
  }
  if (payload?.code !== 0) throw new Error(payload?.msg || '登录服务未返回有效凭证')

  const output = String(payload?.data?.output || '')
  const [outputEmail, accessToken, refreshCookie, apiKey] = output.split('----')
  if (!accessToken) throw new Error('登录成功，但接口未返回 Access Token')

  return {
    email: outputEmail || normalizedEmail,
    accessToken,
    refreshCookie: refreshCookie || '',
    apiKey: apiKey || '',
    billingInfo: {
      chargedCredits: toOptionalNumber(payload?.data?.chargedCredits),
      creditsBalance: toOptionalNumber(payload?.data?.creditsBalance),
      unitPrice: toOptionalNumber(payload?.data?.unitPrice),
    },
  }
}

async function queryAccountInfo(accessToken: string, taskId?: string) {
  const payload = parseJwtPayload(accessToken)
  const profile = asRecord(payload['https://api.openai.com/profile'])
  const auth = asRecord(payload['https://api.openai.com/auth'])
  const warnings: string[] = []

  const [meResult, accountsResult] = await Promise.all([
    fetchJson('https://chatgpt.com/backend-api/me', accessToken, taskId),
    fetchJson('https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27', accessToken, taskId),
  ])

  if (!meResult.ok) warnings.push(`基础信息接口：${meResult.error}`)
  if (!accountsResult.ok) warnings.push(`套餐信息接口：${accountsResult.error}`)

  const meData = asRecord(meResult.data)
  const accountsData = asRecord(accountsResult.data)
  const bestAccount = findBestAccount(accountsData, String(auth.chatgpt_account_id || ''))
  const accountId = String(
    bestAccount.id || auth.chatgpt_account_id || meData.account_id || ''
  )
  const planType = String(
    bestAccount.planType ||
      bestAccount.plan_type ||
      auth.chatgpt_plan_type ||
      'free'
  ).toLowerCase()

  return {
    email: String(profile.email || meData.email || ''),
    name: String(meData.name || profile.name || ''),
    userId: String(auth.chatgpt_user_id || meData.id || ''),
    accountId,
    planType,
    emailVerified: Boolean(profile.email_verified),
    sessionId: String(payload.session_id || ''),
    issuedAt: epochToIso(payload.iat),
    expiresAt: epochToIso(payload.exp),
    fetchedAt: new Date().toISOString(),
    meData,
    accountsData,
    warnings,
  }
}

async function fetchJson(url: string, accessToken: string, taskId?: string) {
  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 25_000)
  try {
    const response = await net.fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        Origin: 'https://chatgpt.com',
        Referer: 'https://chatgpt.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      },
      signal: controller.signal,
    })
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}`, data: {} }
    return { ok: true, data: await response.json(), error: '' }
  } catch (error) {
    const message = (error as Error)?.name === 'AbortError'
      ? '请求超时'
      : networkErrorMessage(error, 'ChatGPT 接口连接失败')
    return { ok: false, error: message, data: {} }
  } finally {
    clearTimeout(timeout)
    release()
  }
}

function buildRechargeToken(credentials: any, info: any) {
  const claims = parseJwtPayload(credentials.accessToken)
  const accountId = info.accountId || ''
  return {
    user: {
      id: info.userId || '',
      name: info.name || '',
      email: info.email || credentials.email || '',
      image: null,
      picture: null,
      idp: String(claims.idp || 'auth0'),
      iat: typeof claims.iat === 'number' ? claims.iat : undefined,
      mfa: Boolean(asRecord(info.meData).mfa),
    },
    expires: info.expiresAt || '',
    accessToken: credentials.accessToken,
    authProvider: String(claims.idp || 'auth0'),
    sessionToken: credentials.refreshCookie || '',
    account: {
      id: accountId,
      planType: info.planType || 'free',
      structure: 'personal',
      workspaceType: 'personal',
    },
  }
}

async function readAccounts(): Promise<unknown[]> {
  const dataPath = path.join(app.getPath('userData'), DATA_FILE_NAME)
  try {
    const buffer = await fs.readFile(dataPath)
    if (buffer.subarray(0, SECURE_PREFIX.length).equals(SECURE_PREFIX)) {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('当前系统暂时无法解密账户数据')
      }
      const decrypted = safeStorage.decryptString(buffer.subarray(SECURE_PREFIX.length))
      const data = JSON.parse(decrypted)
      return Array.isArray(data) ? data : []
    }
    const data = JSON.parse(buffer.toString('utf8'))
    return Array.isArray(data) ? data : []
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw error
  }
}

async function writeAccounts(accounts: unknown[]) {
  const dataPath = path.join(app.getPath('userData'), DATA_FILE_NAME)
  const json = JSON.stringify(accounts)
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统安全存储不可用，为避免明文保存凭证，本次写入已取消')
  }
  const output = Buffer.concat([SECURE_PREFIX, safeStorage.encryptString(json)])
  await fs.mkdir(path.dirname(dataPath), { recursive: true })
  await fs.writeFile(dataPath, output)
}

function findBestAccount(accountsData: Record<string, unknown>, preferredId: string) {
  const candidates: Record<string, unknown>[] = []
  const collect = (value: unknown, key = '') => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const record = value as Record<string, unknown>
    if (record.planType || record.plan_type || record.account_id || record.id) {
      candidates.push({ ...record, id: record.id || record.account_id || key })
    }
    for (const [childKey, child] of Object.entries(record)) collect(child, childKey)
  }
  collect(accountsData)
  return (
    candidates.find((item) => String(item.id || '') === preferredId) ||
    candidates.find((item) => String(item.planType || item.plan_type || '').toLowerCase() !== 'free') ||
    candidates[0] ||
    {}
  )
}

function parseJwtPayload(token: string): Record<string, any> {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return {}
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {}
}

function epochToIso(value: unknown) {
  return typeof value === 'number' ? new Date(value * 1000).toISOString() : ''
}

function toOptionalNumber(value: unknown) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function singleLine(value: unknown) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim()
}

function exportFileStamp() {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

function networkErrorMessage(error: unknown, fallback: string) {
  const record = asRecord(error)
  const cause = asRecord(record.cause)
  const code = String(record.code || cause.code || '')
  const detail = `${String(record.message || '')} ${String(cause.message || '')} ${code}`

  if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|PROXY/i.test(detail)) {
    return `${fallback}：系统代理无法连接${code ? `（${code}）` : ''}`
  }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|DNS/i.test(detail)) {
    return `${fallback}：DNS 解析失败${code ? `（${code}）` : ''}`
  }
  if (/ERR_CERT|CERT_|certificate/i.test(detail)) {
    return `${fallback}：系统证书校验失败${code ? `（${code}）` : ''}`
  }
  if (/ERR_CONNECTION_TIMED_OUT|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|timeout/i.test(detail)) {
    return `${fallback}：连接超时${code ? `（${code}）` : ''}`
  }
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/i.test(detail)) {
    return `${fallback}：连接被拒绝${code ? `（${code}）` : ''}`
  }
  if (/ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ECONNRESET|EPIPE/i.test(detail)) {
    return `${fallback}：连接被远端中断${code ? `（${code}）` : ''}`
  }
  if (/ERR_INTERNET_DISCONNECTED|ENETUNREACH/i.test(detail)) {
    return `${fallback}：当前设备未连接互联网${code ? `（${code}）` : ''}`
  }
  if (/ERR_NETWORK_CHANGED/i.test(detail)) {
    return `${fallback}：网络发生变化，请重试`
  }
  if (/fetch failed|failed to fetch/i.test(detail)) {
    return `${fallback}：网络连接失败，请检查系统代理、防火墙或 DNS${code ? `（${code}）` : ''}`
  }

  const message = errorMessage(error, '')
  return message ? `${fallback}：${message}` : fallback
}

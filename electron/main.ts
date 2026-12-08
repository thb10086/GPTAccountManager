import { app, BrowserWindow, clipboard, dialog, ipcMain, net, powerMonitor, safeStorage, session, shell, type Session } from 'electron'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs, readFileSync } from 'node:fs'
import { createConnection as createNetConnection, createServer as createNetServer, type Server, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { SocksClient } from 'socks'
import {
  clearBrowserProfile,
  createBrowserProfile,
  injectSession,
  openChatGPTWindow,
  readChatGPTSessionCookie,
  replaceChatGPTSessionCookies,
} from './browser'
import { loginServiceManager } from './login-service'
import { preferFreshPlan, resolveAccountPlan } from './account-plan'
import { accountRepository, backupLegacyAccountFile } from './account-repository'
import { postgresManager } from './postgres-manager'
import { parseRechargeApiError, rechargeErrorPayload, RechargeApiError } from './recharge-api-error'
import { buildCodexResetConsumePayload, normalizeCodexResetConsumeResponse, normalizeCodexResetCredits } from '../src/lib/codex-usage'
import {
  normalizeProxyAddress,
  parseProxyPool,
  parseSystemProxyCandidates,
  proxyProtocolLabel,
  toChromiumProxyRules,
  validateProxyAddress,
} from '../src/lib/proxy'
import { RefundService } from './refund-service'
import type { AutoRefundPolicy } from '../src/types/refund'
import type { DiagnosticCheck } from '../src/types'
import {
  DEFAULT_THIRD_PARTY_LOGIN_ENDPOINT,
  looksLikeAuthenticationFailure,
  normalizeThirdPartyLoginEndpoint,
  thirdPartyLoginConfigView,
  thirdPartyProbeBody,
  type ThirdPartyLoginConfig,
} from './third-party-login-config'

const DIST = path.join(__dirname, '../dist')
const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const DATA_FILE_NAME = 'accounts.secure'
const SECURE_PREFIX = Buffer.from('GPTAM1\n')
const RECHARGE_CONFIG_FILE_NAME = 'recharge-config.secure'
const RECHARGE_CONFIG_PREFIX = Buffer.from('GPTAMRC1\n')
const DEFAULT_RECHARGE_BASE_URL = 'https://admin.gptpluscdk.com/api/v2/open'
const PAYMENT_PLAN_NAMES = {
  plus: 'chatgptplusplan',
  pro_x5: 'chatgptprolite',
  pro_x20: 'chatgptpro',
} as const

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

// Environment values are used once as an upgrade-friendly seed. Runtime
// requests always read the PostgreSQL-backed configuration edited in Settings.
const ENV_RELOGIN_ENDPOINT = process.env.GPT_RELOGIN_ENDPOINT || DEFAULT_THIRD_PARTY_LOGIN_ENDPOINT
const ENV_RELOGIN_API_KEY = process.env.GPT_RELOGIN_API_KEY || ''

let mainWindow: BrowserWindow | null = null
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) app.quit()

app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

interface ImportTaskState {
  canceled: boolean
  controllers: Set<AbortController>
}

interface LocalLoginJobContext {
  jobId: string
  taskId: string
}

const importTasks = new Map<string, ImportTaskState>()
const localLoginJobs = new Map<string, LocalLoginJobContext>()
const oauthWindowsByTask = new Map<string, BrowserWindow>()
const proxySessions = new Map<string, Promise<Session>>()
const socksProxyBridges = new Map<string, Promise<{ url: string; server: Server }>>()
const refundService = new RefundService({
  request: (apiPath, init, expectedSite) => rechargeApiRequest(apiPath, init, expectedSite),
  siteBaseUrl: async () => (await readRechargeConfig()).baseUrl,
  verifyAccount: (accountId) => refreshRefundAccount(accountId),
  afterSuccess: async (accountId) => { await refreshRefundAccount(accountId) },
  notify: (event, payload) => mainWindow?.webContents.send(event, payload),
})

async function refreshRefundAccount(accountId: string) {
  const account = await accountRepository.getById(accountId)
  if (!account) throw new Error('账户不存在')
  let credentials = asRecord(account.credentials)
  const settings = await accountRepository.getSetting<{ proxy?: string }>('import_settings')
  const proxy = String(settings?.proxy ?? account.proxy ?? '')
  let info
  try {
    const token = String(credentials.accessToken || asRecord(account.rechargeToken).accessToken || '')
    if (!token) throw new Error('缺少网页 Access Token')
    info = await queryAccountInfo(token, undefined, proxy)
    credentials = { ...credentials, accessToken: token }
  } catch (error) {
    const cookie = String(credentials.refreshCookie || asRecord(account.rechargeToken).sessionToken || '')
    if (!cookie) throw error
    const refreshed = await resolveSessionToken(cookie, proxy)
    credentials = { ...credentials, accessToken: refreshed.accessToken, refreshCookie: refreshed.sessionToken,
      accessTokenExpiresAt: refreshed.accessTokenExpiresAt }
    info = refreshed.accountInfo
  }
  if (info.planTypeSource !== 'accounts') throw new Error('暂时无法从官方账户接口核实订阅，请检查代理后刷新资料')
  if (!info.email || info.email.toLowerCase() !== String(account.email).toLowerCase()) throw new Error('网页凭证与账号邮箱不一致，已停止退款')
  const rechargeToken = buildRechargeToken(credentials, info)
  // Update only the refreshed fields: do not restore stale groups, archive state or history.
  await accountRepository.updateAccountSnapshot(accountId, credentials, info, rechargeToken)
  mainWindow?.webContents.send('refund:account-updated', { accountId, accountInfo: info, credentials })
  const current = await accountRepository.getById(accountId)
  if (!current || current.status === 'archived') throw new Error('账号已删除或归档，已停止退款')
  return { ...current, credentials, accountInfo: info, rechargeToken }
}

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

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
  registerIpcHandlers()
  postgresManager.startHealthMonitor()
  createMainWindow()
  // Database startup can be slow on first launch or while antivirus scans the
  // bundled runtime. Keep the renderer responsive and finish bootstrap in the
  // background; every repository call can safely join the same start flight.
  refundService.start()
  void (async () => {
    try {
      await accountRepository.initialize()
      const migration = await accountRepository.migrateLegacy(readLegacyAccounts)
      if (migration.migrated && migration.count >= (migration.sourceCount || 0)) {
        await backupLegacyAccountFile()
      }
      await runDatabaseBenchmarkIfRequested()
    } catch (error) {
      console.error('[postgresql] startup or migration failed:', error)
    } finally {
      if (process.env.GPT_ACCOUNT_MANAGER_LIFECYCLE_SMOKE === '1') {
        const smokeLifetime = process.env.GPT_ACCOUNT_MANAGER_POSTGRES_SMOKE === '1' ? 15_000 : 4_000
        setTimeout(() => app.quit(), smokeLifetime)
      }
    }
  })()
  // The protocol engine belongs to the desktop app lifecycle. Startup failures are
  // shown in Settings/Diagnostics and retried on the first local login request.
  void loginServiceManager.ensureRunning().then(() => {
    const status = loginServiceManager.getStatus()
    void writeLifecycleSmokeStatus(JSON.stringify({ state: 'ready', pid: status.pid }))
  }).catch((error) => {
    console.error('[login-service] startup failed:', error)
    void writeLifecycleSmokeStatus(JSON.stringify({ state: 'error', error: errorMessage(error, 'unknown startup failure') }))
  })
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })

  powerMonitor.on('resume', () => {
    void refundService.tick()
    void postgresManager.ensureReady().catch((error) => {
      console.error('[postgresql] resume health check failed:', error)
    })
  })
})

let shutdownStarted = false
let shutdownComplete = false
app.on('before-quit', (event) => {
  if (shutdownComplete) return
  event.preventDefault()
  if (shutdownStarted) return
  shutdownStarted = true
  void Promise.allSettled([
    loginServiceManager.stop(),
    refundService.stop().finally(() => postgresManager.stop()),
    closeSocksProxyBridges(),
  ]).finally(() => {
    shutdownComplete = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

async function writeLifecycleSmokeStatus(status: string) {
  const target = process.env.GPT_ACCOUNT_MANAGER_LIFECYCLE_STATUS_FILE
  if (!target) return
  await fs.writeFile(target, status, 'utf8').catch(() => undefined)
}

async function closeSocksProxyBridges() {
  const bridges = [...socksProxyBridges.values()]
  socksProxyBridges.clear()
  await Promise.allSettled(bridges.map(async (pending) => {
    const { server } = await pending
    server.close()
  }))
}

async function runDatabaseBenchmarkIfRequested() {
  const target = process.env.GPT_ACCOUNT_MANAGER_DATABASE_BENCHMARK_FILE
  if (!target) return
  const count = Math.min(100_000, Math.max(1, Number(process.env.GPT_ACCOUNT_MANAGER_DATABASE_BENCHMARK_COUNT) || 10_000))
  const prefix = `benchmark-${randomUUID().slice(0, 8)}`
  const now = new Date().toISOString()
  const accounts = Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${String(index).padStart(6, '0')}@example.com`,
    email: `${prefix}-${String(index).padStart(6, '0')}@example.com`,
    password: `password-${index}`,
    sortOrder: index,
    status: index % 10 === 0 ? 'error' : 'ready',
    group: `group-${index % 20}`,
    displayName: `Benchmark ${index}`,
    importedAt: now,
    updatedAt: now,
    credentials: { email: `${prefix}-${index}@example.com`, accessToken: `token-${index}`, refreshCookie: `session-${index}`, apiKey: '' },
    accountInfo: { planType: index % 3 === 0 ? 'plus' : 'free' },
    paymentLinks: index % 100 === 0 ? [{ id: `link-${index}`, url: `https://example.com/${index}`, createdAt: now }] : [],
    rechargeJobs: index % 100 === 0 ? [{ job_id: `job-${index}`, status: 'succeeded', created_at: now }] : [],
  }))
  const startedAt = Date.now()
  const inserted = await accountRepository.upsertAccounts(accounts)
  const writeMs = Date.now() - startedAt
  const loadStartedAt = Date.now()
  const coreAccounts = await accountRepository.loadAll()
  const loadAllMs = Date.now() - loadStartedAt
  const queryStartedAt = Date.now()
  const targetIndex = Math.max(0, count - (count % 100 || 100))
  const result = await accountRepository.list({
    page: 1,
    pageSize: 50,
    search: `${prefix}-${String(targetIndex).padStart(6, '0')}`,
    filter: 'all',
  })
  const selectedIds = await accountRepository.listIds({
    search: `${prefix}-${String(targetIndex).padStart(6, '0')}`,
    filter: 'attention',
  })
  const correctedPage = await accountRepository.list({
    page: 999,
    pageSize: 50,
    search: `${prefix}-${String(targetIndex).padStart(6, '0')}`,
    filter: 'all',
  })
  const queryMs = Date.now() - queryStartedAt
  const detail = result.items[0]?.id ? await accountRepository.getById(String(result.items[0].id)) : undefined
  await accountRepository.setSetting('benchmark_setting', { count, prefix })
  const storedSetting = await accountRepository.getSetting<{ count: number; prefix: string }>('benchmark_setting')
  const hydrated = detail?.password === `password-${targetIndex}`
    && detail?.credentials?.accessToken === `token-${targetIndex}`
    && detail?.paymentLinks?.[0]?.id === `link-${targetIndex}`
    && detail?.rechargeJobs?.[0]?.job_id === `job-${targetIndex}`
  const deleteStartedAt = Date.now()
  const deleted = await accountRepository.deleteAccounts(accounts.map((account) => account.id))
  const deleteMs = Date.now() - deleteStartedAt
  await fs.writeFile(target, JSON.stringify({
    inserted,
    coreLoaded: coreAccounts.length,
    matched: result.total,
    selectedIds: selectedIds.length,
    selectedIdMatched: selectedIds[0] === `${prefix}-${String(targetIndex).padStart(6, '0')}@example.com`,
    correctedPage: correctedPage.page,
    correctedPageItems: correctedPage.items.length,
    hydrated,
    settingRoundTrip: storedSetting?.count === count && storedSetting?.prefix === prefix,
    deleted,
    writeMs,
    loadAllMs,
    queryMs,
    deleteMs,
  }), 'utf8')
}

function registerIpcHandlers() {
  ipcMain.handle('accounts:load', async () => {
    try {
      return { success: true, data: await accountRepository.loadAll() }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取 PostgreSQL 账户失败') }
    }
  })

  ipcMain.handle('accounts:save', async (_event, accounts: unknown[]) => {
    try {
      if (!Array.isArray(accounts)) throw new Error('账户数据格式不正确')
      const count = await accountRepository.upsertAccounts(accounts)
      return { success: true, data: { savedAt: new Date().toISOString(), count } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '保存 PostgreSQL 账户失败') }
    }
  })

  ipcMain.handle('accounts:delete', async (_event, ids: unknown[]) => {
    try {
      if (!Array.isArray(ids)) throw new Error('账户 ID 格式不正确')
      const count = await accountRepository.deleteAccounts(ids.map(String))
      return { success: true, data: { count } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '永久删除账户失败') }
    }
  })

  ipcMain.handle('accounts:list', async (_event, query: unknown) => {
    try {
      return { success: true, data: await accountRepository.list(asRecord(query)) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '查询 PostgreSQL 账户失败') }
    }
  })

  ipcMain.handle('accounts:listIds', async (_event, query: unknown) => {
    try {
      return { success: true, data: await accountRepository.listIds(asRecord(query)) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取所选账户失败') }
    }
  })

  ipcMain.handle('accounts:get', async (_event, rawId: unknown) => {
    try {
      const id = String(rawId || '').trim().toLowerCase()
      if (!id) throw new Error('账户 ID 为空')
      return { success: true, data: await accountRepository.getById(id) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取账户详情失败') }
    }
  })

  ipcMain.handle('database:status', async () => {
    try {
      await accountRepository.initialize()
      return { success: true, data: { ...postgresManager.getStatus(), accountCount: await accountRepository.count() } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '数据库状态检查失败'), data: postgresManager.getStatus() }
    }
  })

  ipcMain.handle('database:repair', async () => {
    try {
      await postgresManager.repair()
      await accountRepository.initialize()
      return { success: true, data: { ...postgresManager.getStatus(), accountCount: await accountRepository.count() } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '数据库自动修复失败'), data: postgresManager.getStatus() }
    }
  })

  ipcMain.handle('system:capacity', async () => {
    try {
      return { success: true, data: buildSystemCapacityRecommendation() }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取电脑配置失败') }
    }
  })

  ipcMain.handle('settings:get', async (_event, key: unknown) => {
    try {
      const normalizedKey = normalizeSettingKey(key)
      return { success: true, data: await accountRepository.getSetting(normalizedKey) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取设置失败') }
    }
  })

  ipcMain.handle('settings:save', async (_event, key: unknown, value: unknown) => {
    try {
      const normalizedKey = normalizeSettingKey(key)
      if (value === null) await accountRepository.deleteSetting(normalizedKey)
      else await accountRepository.setSetting(normalizedKey, value)
      return { success: true, data: { savedAt: new Date().toISOString() } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '保存设置失败') }
    }
  })

  ipcMain.handle('thirdparty-login:getConfig', async () => {
    try {
      return { success: true, data: thirdPartyLoginConfigView(await readThirdPartyLoginConfig()) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取第三方登录配置失败') }
    }
  })

  ipcMain.handle('thirdparty-login:saveConfig', async (_event, rawConfig: unknown) => {
    try {
      const input = asRecord(rawConfig)
      const existing = await readThirdPartyLoginConfig()
      const apiKey = String(input.apiKey || '').trim() || existing.apiKey
      if (!apiKey || apiKey.length < 16) throw new Error('请填写有效的 API Key')
      const config = {
        endpoint: normalizeThirdPartyLoginEndpoint(String(input.endpoint || existing.endpoint)),
        apiKey,
      }
      await writeThirdPartyLoginConfig(config)
      return { success: true, data: thirdPartyLoginConfigView(config) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '保存第三方登录配置失败') }
    }
  })

  ipcMain.handle('thirdparty-login:testConfig', async () => {
    try {
      return { success: true, data: await testThirdPartyLoginConfig() }
    } catch (error) {
      return { success: false, error: errorMessage(error, '第三方登录服务连接失败') }
    }
  })

  ipcMain.handle('accounts:exportText', async (_event, requestedScope: unknown, requestedFormat: unknown, requestedIds: unknown, requestedQuery: unknown) => {
    try {
      const scope = requestedScope === 'available' || requestedScope === 'archived' || requestedScope === 'selected' || requestedScope === 'filtered' ? requestedScope : 'all'
      const format = requestedFormat === 'codex_rt' ? 'codex_rt' : 'access_token'
      const accountIds = Array.isArray(requestedIds) ? requestedIds.map(String).filter(Boolean) : []
      const rawQuery = asRecord(requestedQuery)
      const query = {
        search: typeof rawQuery.search === 'string' ? rawQuery.search : undefined,
        filter: rawQuery.filter === 'all' || rawQuery.filter === 'active' || rawQuery.filter === 'ready' || rawQuery.filter === 'attention' || rawQuery.filter === 'archived' ? rawQuery.filter : undefined,
        group: typeof rawQuery.group === 'string' ? rawQuery.group : undefined,
      }
      const formatInfo = format === 'codex_rt'
        ? { file: 'codex-rt', fieldLabel: 'Codex Refresh Token' }
        : { file: 'access-token', fieldLabel: 'Access Token' }
      const scopeInfo = {
        all: { title: '全部账户', file: 'all' },
        available: { title: '当前可用账户', file: 'available' },
        archived: { title: '归档账户', file: 'archived' },
        selected: { title: '选中账户', file: 'selected' },
        filtered: { title: '当前筛选结果', file: 'filtered' },
      }[scope]
      if (scope === 'selected' && !accountIds.length) throw new Error('请先选择要导出的账户')
      const rows = await accountRepository.exportRows(scope, accountIds, query)
      if (!rows.length) throw new Error('没有可导出的账户')
      const lines = rows.map((account) => {
        const credential = format === 'codex_rt' ? account.codexRefreshToken : account.accessToken
        return [account.email, account.password, credential]
          .map((field) => singleLine(field))
          .join('----')
      })
      const options = {
        title: `${scopeInfo.title} · ${formatInfo.fieldLabel}`,
        defaultPath: path.join(app.getPath('documents'), `gpt-accounts-${scopeInfo.file}-${formatInfo.file}-${exportFileStamp()}.txt`),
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
          format,
          missingPassword: rows.filter((account) => !singleLine(account.password)).length,
          missingAccessToken: rows.filter((account) => !singleLine(account.accessToken)).length,
          missingCodexRefreshToken: rows.filter((account) => !singleLine(account.codexRefreshToken)).length,
        },
      }
    } catch (error) {
      return { success: false, error: errorMessage(error, '导出 TXT 失败') }
    }
  })

  ipcMain.handle('account:fetchSnapshot', async (_event, email: string, password: string, taskId?: string, rawExtra?: unknown) => {
    try {
      const extra = asRecord(rawExtra)
      const providerConfig = asRecord(extra.provider) as LoginProviderConfig
      const provider = createLoginProvider(providerConfig)
      const credentials = await provider.relogin(
        {
          email: String(email || '').trim().toLowerCase(),
          password: String(password || ''),
          mailboxPassword: extra.mailboxPassword ? String(extra.mailboxPassword) : undefined,
          openaiPassword: extra.openaiPassword ? String(extra.openaiPassword) : undefined,
          totpSecret: extra.totpSecret ? String(extra.totpSecret) : undefined,
          msClientId: extra.msClientId ? String(extra.msClientId) : undefined,
          msRefreshToken: extra.msRefreshToken ? String(extra.msRefreshToken) : undefined,
          includeOAuth: extra.includeOAuth === true,
        },
        taskId
      )
      const primaryProxy = parseProxyPool(providerConfig.proxy)[0] || ''
      const accountInfo = await queryAccountInfo(credentials.accessToken, taskId, primaryProxy)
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
          mailboxPassword: account.mailboxPassword ? String(account.mailboxPassword) : undefined,
          openaiPassword: account.openaiPassword ? String(account.openaiPassword) : undefined,
          totpSecret: account.totpSecret ? String(account.totpSecret) : undefined,
          msClientId: account.msClientId ? String(account.msClientId) : undefined,
          msRefreshToken: account.msRefreshToken ? String(account.msRefreshToken) : undefined,
          includeOAuth: account.includeOAuth === true,
        }
      })
      if (normalized.some((account) => !account.email || (!account.password && !(account.msClientId && account.msRefreshToken)))) {
        throw new Error('批量账户数据不完整')
      }
      const options = asRecord(rawOptions)
      const taskId = String(options.taskId || '')
      if (!taskId) throw new Error('批量导入任务缺少 taskId')
      if (isImportTaskCanceled(taskId)) throw new Error('导入任务已取消')
      const infoConcurrency = Math.min(24, Math.max(1, Math.round(Number(options.infoConcurrency) || 6)))
      const providerConfig = asRecord(options.provider) as LoginProviderConfig
      const provider = createLoginProvider(providerConfig)
      const includeOAuth = options.includeOAuth === true
      return {
        success: true,
        data: await fetchAccountSnapshotsBatch(
          normalized.map((account) => ({ ...account, includeOAuth: includeOAuth || account.includeOAuth })),
          taskId,
          infoConcurrency,
          provider,
          providerConfig.proxy
        ),
      }
    } catch (error) {
      return { success: false, error: errorMessage(error, '批量账户导入失败') }
    }
  })

  ipcMain.handle('accounts:startFetchJob', async (_event, accounts: unknown[], rawOptions: unknown) => {
    try {
      if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('没有可导入的账户')
      const options = asRecord(rawOptions)
      const taskId = String(options.taskId || '').trim()
      if (!taskId) throw new Error('批量导入任务缺少 taskId')
      if (isImportTaskCanceled(taskId)) throw new Error('导入任务已取消')
      getImportTask(taskId)
      const provider = asRecord(options.provider) as LoginProviderConfig
      if (provider.method !== 'local') throw new Error('登录任务队列仅用于应用内登录')
      const proxyPool = parseProxyPool(provider.proxy)
      const includeOAuth = options.includeOAuth === true
      const normalized = accounts.map((value, index) => {
        const account = asRecord(value)
        const email = String(account.email || '').trim().toLowerCase()
        const password = String(account.password || '')
        const msClientId = account.msClientId ? String(account.msClientId).trim() : ''
        const msRefreshToken = account.msRefreshToken ? String(account.msRefreshToken).trim() : ''
        if (!email || (!password && !(msClientId && msRefreshToken))) throw new Error('批量账户数据不完整')
        const assignedProxy = proxyPool.length ? proxyPool[index % proxyPool.length] : null
        return {
          email,
          password: String(account.openaiPassword || ''),
          email_password: String(account.mailboxPassword || password),
          totp_secret: account.totpSecret ? String(account.totpSecret) : null,
          ms_client_id: msClientId || null,
          ms_refresh_token: msRefreshToken || null,
          auto_register: true,
          proxy: assignedProxy,
          task_id: taskId,
          include_oauth: includeOAuth || account.includeOAuth === true,
        }
      })
      const mailboxConcurrency = Math.min(24, Math.max(1, Math.round(Number(provider.concurrency) || 12)))
      const openaiConcurrency = Math.min(12, Math.max(1, Math.round(Number(provider.openaiConcurrency) || 3)))
      const response = await loginServiceManager.fetch('/auth/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accounts: normalized,
          concurrency: mailboxConcurrency,
          mailbox_concurrency: mailboxConcurrency,
          openai_concurrency: openaiConcurrency,
          task_id: taskId,
        }),
        // Includes a possible cold start of the bundled Python engine.
        signal: AbortSignal.timeout(60_000),
      })
      const payload: any = await response.json().catch(() => null)
      if (!response.ok || !payload?.job_id) {
        throw new Error(String(payload?.detail || payload?.error || `本地登录任务创建失败（HTTP ${response.status}）`))
      }
      const jobId = String(payload.job_id)
      localLoginJobs.set(jobId, {
        jobId,
        taskId,
      })
      return { success: true, data: {
        jobId,
        taskId: String(payload.task_id || taskId),
        status: String(payload.status || 'queued'),
        total: Number(payload.total || normalized.length),
        mailboxConcurrency: Number(payload.mailbox_concurrency || mailboxConcurrency),
        openaiConcurrency: Number(payload.openai_concurrency || openaiConcurrency),
        createdAt: String(payload.created_at || new Date().toISOString()),
      } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '本地登录任务创建失败') }
    }
  })

  ipcMain.handle('accounts:pollFetchJob', async (_event, rawJobId: unknown, rawAfterEventId: unknown, rawOptions: unknown) => {
    const jobId = String(rawJobId || '').trim()
    try {
      if (!jobId) throw new Error('登录任务 ID 为空')
      const options = asRecord(rawOptions)
      const taskId = String(options.taskId || '').trim()
      const context = localLoginJobs.get(jobId)
      if (!context || (taskId && context.taskId !== taskId)) throw new Error('登录任务不存在或已结束')
      if (isImportTaskCanceled(context.taskId)) throw new Error('导入任务已取消')
      const afterEventId = Math.max(0, Math.round(Number(rawAfterEventId) || 0))
      const response = await loginServiceManager.fetch(`/auth/jobs/${encodeURIComponent(jobId)}?after_event_id=${afterEventId}&include_items=false`, {
        signal: AbortSignal.timeout(15_000),
      })
      const payload: any = await response.json().catch(() => null)
      if (!response.ok || !payload) {
        throw new Error(String(payload?.detail || payload?.error || `读取登录任务失败（HTTP ${response.status}）`))
      }
      const rawEvents: any[] = Array.isArray(payload.events) ? payload.events : []
      const events = resolveLocalLoginJobEvents(rawEvents)
      const data = {
        jobId,
        taskId: String(payload.task_id || context.taskId),
        status: String(payload.status || 'running'),
        total: Number(payload.total || 0),
        queued: Number(payload.queued || 0),
        running: Number(payload.running || 0),
        succeeded: Number(payload.succeeded || 0),
        failed: Number(payload.failed || 0),
        canceled: Number(payload.canceled ?? payload.cancelled ?? 0),
        completed: Number(payload.completed || 0),
        complete: Boolean(payload.complete),
        elapsedMs: Number(payload.elapsed_ms || 0),
        lastEventId: Number(payload.last_event_id || afterEventId),
        events,
      }
      if (data.complete) {
        // Each bounded chunk is final once the renderer receives its terminal
        // snapshot. Release it immediately instead of retaining every finished
        // chunk until a very large import ends.
        await loginServiceManager.fetch(`/auth/jobs/${encodeURIComponent(jobId)}`, {
          method: 'DELETE',
          signal: AbortSignal.timeout(3_000),
        }).catch(() => undefined)
        localLoginJobs.delete(jobId)
      }
      return { success: true, data }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取本地登录任务失败') }
    }
  })

  ipcMain.handle('accounts:resolveImportedToken', async (_event, rawToken: unknown, rawTaskId: unknown, rawProxy?: unknown) => {
    const taskId = String(rawTaskId || '')
    try {
      if (!taskId) throw new Error('Token 导入任务缺少 taskId')
      if (isImportTaskCanceled(taskId)) throw new Error('导入任务已取消')
      const token = normalizeSessionToken(String(rawToken || ''))
      const proxy = String(rawProxy || '').trim()
      if (token.length < 20 || token.length > 8192 || /\s/.test(token)) throw new Error('Token 格式不正确')
      if (looksLikeAccessToken(token)) {
        const accountInfo = await queryAccountInfo(token, taskId, proxy)
        const profileVerified = Object.keys(asRecord(accountInfo.meData)).length > 0 || Object.keys(asRecord(accountInfo.accountsData)).length > 0
        if (!profileVerified) {
          throw new Error(accountInfo.warnings?.join('；') || '未能通过 ChatGPT 接口验证 Access Token，请检查网络或代理')
        }
        if (!accountInfo.email) throw new Error('Access Token 有效，但账户接口没有返回邮箱')
        const credentials = {
          email: accountInfo.email,
          accessToken: token,
          accessTokenExpiresAt: epochToIso(parseJwtPayload(token).exp) || accountInfo.expiresAt,
          lastRefreshedAt: new Date().toISOString(),
          refreshCookie: '',
          apiKey: '',
        }
        return {
          success: true,
          data: {
            kind: 'access',
            snapshot: { credentials, accountInfo, rechargeToken: buildRechargeToken(credentials, accountInfo) },
          },
        }
      }
      const sessionResult = await resolveSessionToken(token, proxy, taskId)
      const accountInfo = sessionResult.accountInfo || await queryAccountInfo(sessionResult.accessToken, taskId, proxy)
      if (!accountInfo.email) throw new Error('Session Token 有效，但账户接口没有返回邮箱')
      const credentials = {
        email: accountInfo.email,
        accessToken: sessionResult.accessToken,
        accessTokenExpiresAt: sessionResult.accessTokenExpiresAt || accountInfo.expiresAt,
        sessionExpiresAt: sessionResult.sessionExpiresAt,
        lastRefreshedAt: new Date().toISOString(),
        refreshCookie: sessionResult.sessionToken,
        apiKey: '',
      }
      return {
        success: true,
        data: {
          kind: 'session',
          snapshot: { credentials, accountInfo, rechargeToken: buildRechargeToken(credentials, accountInfo) },
        },
      }
    } catch (error) {
      return { success: false, error: errorMessage(error, 'Token 导入失败') }
    }
  })

  ipcMain.handle('accounts:cancelFetchTask', async (_event, taskId: string) => {
    const task = getImportTask(String(taskId || ''))
    if (!task) return { success: true, data: { canceled: false } }
    task.canceled = true
    // Tell the Python engine first so its worker threads stop at the next
    // cooperative cancellation point, then abort renderer-facing HTTP calls.
    await loginServiceManager.cancelTask(String(taskId || ''))
    await Promise.all([...localLoginJobs.values()]
      .filter((job) => job.taskId === String(taskId || ''))
      .map((job) => loginServiceManager.fetch(`/auth/jobs/${encodeURIComponent(job.jobId)}/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(3_000),
      }).catch(() => undefined)))
    const oauthWindow = oauthWindowsByTask.get(String(taskId || ''))
    if (oauthWindow && !oauthWindow.isDestroyed()) oauthWindow.close()
    oauthWindowsByTask.delete(String(taskId || ''))
    for (const controller of task.controllers) controller.abort()
    return { success: true, data: { canceled: true } }
  })

  ipcMain.handle('accounts:finishFetchTask', async (_event, taskId: string) => {
    importTasks.delete(String(taskId || ''))
    const finishedJobs = [...localLoginJobs.values()].filter((job) => job.taskId === String(taskId || ''))
    await Promise.all(finishedJobs.map((job) => loginServiceManager.fetch(`/auth/jobs/${encodeURIComponent(job.jobId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined)))
    for (const [jobId, job] of localLoginJobs) {
      if (job.taskId === String(taskId || '')) localLoginJobs.delete(jobId)
    }
    return { success: true }
  })

  ipcMain.handle(
    'browser:openChatGPT',
    async (_event, profileId: string, refreshCookie: string, proxy?: string) => {
      try {
        if (!refreshCookie) throw new Error('当前账户没有可用的 Session Cookie')
        const profileSession = createBrowserProfile(profileId)
        const resolvedProxy = parseProxyPool(proxy)[0] || ''
        if (resolvedProxy) {
          await configureProxySession(profileSession, resolvedProxy)
        } else {
          await profileSession.setProxy({ mode: 'system' })
        }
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

  ipcMain.handle('payment:createPhilippinesLink', async (_event, accessToken: string, proxy?: string, rawOptions?: unknown) => {
    try {
      return { success: true, data: await createPhilippinesPaymentLink(accessToken, proxy, rawOptions) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '菲律宾区支付链接生成失败') }
    }
  })

  ipcMain.handle('account:refreshInfo', async (_event, accessToken: string, proxy?: string) => {
    try {
      if (!accessToken || accessToken.length < 20) throw new Error('账户缺少可用的 Access Token')
      return { success: true, data: await queryAccountInfo(accessToken, undefined, proxy) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '刷新账户套餐失败') }
    }
  })

  ipcMain.handle('account:codexUsage', async (_event, accessToken: string, accountId?: string, proxy?: string) => {
    try {
      const token = String(accessToken || '').trim()
      if (!token || token.length < 20) throw new Error('账户尚未取得可用的 Codex Access Token')
      return { success: true, data: await queryCodexUsage(token, String(accountId || '').trim(), proxy) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '查询 Codex 额度失败') }
    }
  })

  ipcMain.handle('account:codexResetConsume', async (_event, accessToken: string, accountId?: string, creditId?: string, proxy?: string) => {
    try {
      const token = String(accessToken || '').trim()
      if (!token || token.length < 20) throw new Error('账户尚未取得可用的 Codex Access Token')
      return { success: true, data: await consumeCodexResetCredit(token, String(accountId || '').trim(), String(creditId || '').trim(), proxy) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '使用 Codex 重置次数失败') }
    }
  })

  ipcMain.handle('recharge:getConfig', async () => {
    try {
      return { success: true, data: rechargeConfigView(await readRechargeConfig()) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取充值站点配置失败') }
    }
  })

  ipcMain.handle('recharge:saveConfig', async (_event, rawConfig: unknown) => {
    try {
      const input = asRecord(rawConfig)
      const existing = await readRechargeConfig()
      const apiKey = String(input.apiKey || '').trim() || existing.apiKey
      if (!apiKey || apiKey.length < 20) throw new Error('请填写有效的 API Key')
      const config = {
        baseUrl: normalizeRechargeBaseUrl(String(input.baseUrl || existing.baseUrl)),
        apiKey,
      }
      await writeRechargeConfig(config)
      return { success: true, data: rechargeConfigView(config) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '保存充值站点配置失败') }
    }
  })

  ipcMain.handle('recharge:getOverview', async () => {
    try {
      const [ping, plans, capacity] = await Promise.all([
        rechargeApiRequest('/v1/ping'),
        rechargeApiRequest('/v1/plans'),
        rechargeApiRequest('/v1/capacity'),
      ])
      return { success: true, data: { ping, plans, capacity } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取充值服务信息失败') }
    }
  })

  ipcMain.handle('recharge:loadBatches', async () => {
    try {
      return { success: true, data: await accountRepository.loadRechargeBatches() }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取充值队列失败') }
    }
  })

  ipcMain.handle('recharge:listRecentJobs', async (_event, rawLimit: unknown) => {
    try {
      return { success: true, data: await accountRepository.listRecentRechargeJobs(Number(rawLimit) || 500) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '读取充值记录失败') }
    }
  })

  ipcMain.handle('recharge:saveBatch', async (_event, batch: unknown) => {
    try {
      await accountRepository.saveRechargeBatch(batch)
      return { success: true, data: { savedAt: new Date().toISOString() } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '保存充值队列失败') }
    }
  })

  ipcMain.handle('recharge:deleteBatches', async (_event, ids: unknown) => {
    try {
      if (!Array.isArray(ids)) throw new Error('充值批次参数不正确')
      return { success: true, data: { count: await accountRepository.deleteRechargeBatches(ids.map(String)) } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '清理充值批次失败') }
    }
  })

  ipcMain.handle('recharge:createJobs', async (_event, rawInputs: unknown[], rawConcurrency?: unknown) => {
    try {
      if (!Array.isArray(rawInputs) || rawInputs.length === 0) throw new Error('请至少选择一个账户')
      if (rawInputs.length > 500) throw new Error('单次最多提交 500 个账户')
      const concurrency = clampInteger(rawConcurrency, 1, 20, 3)
      const inputs = rawInputs.map((value) => normalizeRechargeInput(value))
      const results = await mapWithConcurrency(inputs, concurrency, async (input) => {
        let refundIntentId: string | undefined
        try {
          if (input.autoRefund) {
            refundIntentId = await refundService.prepareAutomaticRefund(input.accountId, input.plan as any, input.autoRefund, input.externalOrderId, input.chatgptToken, input.email)
          }
          const job = await createRechargeJob(input)
          if (refundIntentId) {
            // Recharge success is authoritative even if this optional local update fails.
            // The durable waiting intent will reconcile by original recharge order.
            try { await refundService.reconcileAutomatic(refundIntentId, asRecord(job)) } catch { /* scheduler recovers */ }
          }
          return { accountId: input.accountId, email: input.email, success: true, job }
        } catch (error) {
          // Keep the intent waiting on network timeouts/5xx: the scheduler will
          // reconcile the original recharge order and must never create a new
          // order. Cancel only when the recharge service explicitly rejects it.
          if (refundIntentId && error instanceof RechargeApiError && error.status >= 400 && error.status < 500 && error.status !== 409 && error.status !== 429) {
            try { await refundService.reconcileAutomatic(refundIntentId, { status: 'failed', message: errorMessage(error, '充值失败') }) } catch { /* preserve recharge result */ }
          }
          return {
            accountId: input.accountId,
            email: input.email,
            success: false,
            ...rechargeErrorPayload(error, '创建充值任务失败'),
          }
        }
      })
      return { success: true, data: results }
    } catch (error) {
      return { success: false, error: errorMessage(error, '批量创建充值任务失败') }
    }
  })

  ipcMain.handle('refund:list', async (_event, rawQuery: unknown) => {
    try { return { success: true, data: await refundService.list(asRecord(rawQuery)) } }
    catch (error) { return { success: false, error: errorMessage(error, '读取退款记录失败') } }
  })
  ipcMain.handle('refund:detail', async (_event, rawId: unknown) => {
    try { return { success: true, data: await refundService.detail(String(rawId || '').trim()) } }
    catch (error) { return { success: false, error: errorMessage(error, '读取退款详情失败') } }
  })
  ipcMain.handle('refund:create', async (_event, rawInput: unknown) => {
    try { return { success: true, data: await refundService.create(rawInput as any) } }
    catch (error) { return { success: false, error: errorMessage(error, '创建退款任务失败') } }
  })
  ipcMain.handle('refund:cancel', async (_event, rawId: unknown) => {
    try { return { success: true, data: await refundService.cancel(String(rawId || '').trim()) } }
    catch (error) { return { success: false, error: errorMessage(error, '取消退款任务失败') } }
  })
  ipcMain.handle('refund:refresh', async (_event, rawId: unknown) => {
    try { return { success: true, data: await refundService.refresh(String(rawId || '').trim()) } }
    catch (error) { return { success: false, error: errorMessage(error, '刷新退款任务失败') } }
  })

  ipcMain.handle('recharge:getJob', async (_event, rawJobId: string) => {
    try {
      const jobId = normalizeRechargeJobId(rawJobId)
      return { success: true, data: await rechargeApiRequest(`/v1/recharge-jobs/${encodeURIComponent(jobId)}`) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '查询充值任务失败') }
    }
  })

  ipcMain.handle('recharge:getJobDetail', async (_event, rawJobId: string, rawAfterId?: unknown) => {
    try {
      const jobId = normalizeRechargeJobId(rawJobId)
      const afterId = clampInteger(rawAfterId, 0, Number.MAX_SAFE_INTEGER, 0)
      const [job, logs] = await Promise.all([
        rechargeApiRequest(`/v1/recharge-jobs/${encodeURIComponent(jobId)}`),
        rechargeApiRequest(`/v1/recharge-jobs/${encodeURIComponent(jobId)}/logs?after_id=${afterId}&limit=200`),
      ])
      return { success: true, data: { job, logs: Array.isArray(logs) ? logs : [] } }
    } catch (error) {
      return { success: false, error: errorMessage(error, '查询充值详情失败') }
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

  ipcMain.handle('credential:resolveSessionToken', async (_event, rawToken: string, proxy?: string) => {
    try {
      return { success: true, data: await resolveSessionToken(rawToken, proxy) }
    } catch (error) {
      return { success: false, error: errorMessage(error, 'Session Token 补全失败') }
    }
  })

  ipcMain.handle('credential:refreshOAuth', async (_event, rawToken: string, proxy?: string) => {
    try {
      const refreshToken = String(rawToken || '').trim()
      if (!refreshToken) throw new Error('OAuth Refresh Token 为空')
      const response = await loginServiceManager.fetch('/auth/oauth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken, proxy: String(proxy || '') || null }),
      })
      const payload: any = await response.json().catch(() => null)
      if (!response.ok || !payload?.access_token) {
        throw new Error(String(payload?.detail || `OAuth 凭证刷新失败（HTTP ${response.status}）`))
      }
      return {
        success: true,
        data: {
          accessToken: String(payload.access_token || ''),
          refreshToken: String(payload.refresh_token || refreshToken),
          idToken: String(payload.id_token || ''),
          expiresAt: String(payload.expires_at || ''),
        },
      }
    } catch (error) {
      return { success: false, error: errorMessage(error, 'OAuth 凭证刷新失败') }
    }
  })

  ipcMain.handle('credential:authorizeOAuth', async (_event, rawProfileId: string, rawSessionToken: string, proxy?: string, rawTaskId?: string) => {
    try {
      const profileId = String(rawProfileId || '').trim()
      const sessionToken = String(rawSessionToken || '').trim()
      if (!profileId || !sessionToken) throw new Error('账户缺少可用的 Web Session，请先刷新账户')
      const result = await authorizeOAuthInWindow(profileId, sessionToken, String(proxy || ''), String(rawTaskId || ''))
      return { success: true, data: result }
    } catch (error) {
      return { success: false, error: errorMessage(error, 'OAuth 授权失败') }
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

  ipcMain.handle('system:diagnostics', async (_event, rawProvider?: unknown) => {
    try {
      return { success: true, data: await runSystemDiagnostics(asRecord(rawProvider) as LoginProviderConfig) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '系统诊断失败') }
    }
  })

  ipcMain.handle('system:detectProxy', async (_event, rawCurrent?: unknown) => {
    try {
      return { success: true, data: await detectAvailableProxy(String(rawCurrent || '')) }
    } catch (error) {
      return { success: false, error: errorMessage(error, '自动识别本机代理失败') }
    }
  })

  ipcMain.handle('login-service:status', () => ({ success: true, data: loginServiceManager.getStatus() }))
  ipcMain.handle('login-service:restart', async () => {
    try {
      await loginServiceManager.restart()
      return { success: true, data: loginServiceManager.getStatus() }
    } catch (error) {
      return { success: false, data: loginServiceManager.getStatus(), error: errorMessage(error, '内嵌登录引擎重启失败') }
    }
  })
}

async function resolveSessionToken(rawToken: string, rawProxy?: string, taskId?: string) {
  const sessionToken = normalizeSessionToken(rawToken)
  if (sessionToken.length < 20 || sessionToken.length > 8192 || /\s/.test(sessionToken)) {
    throw new Error('Session Token 格式不正确')
  }
  const partition = `credential-converter-${randomUUID()}`
  const isolatedSession = session.fromPartition(partition, { cache: false })
  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 30_000)
  try {
    const proxy = normalizeProxyAddress(rawProxy)
    if (proxy) await configureProxySession(isolatedSession, proxy)
    await replaceChatGPTSessionCookies(isolatedSession, sessionToken, true)
    const response = await fetchWithSession(isolatedSession, 'https://chatgpt.com/api/auth/session', {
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
    const accountInfo = await queryAccountInfo(accessToken, taskId, proxy)
    const user = asRecord(payload.user)
    const account = asRecord(payload.account)
    const refreshedSession = await readChatGPTSessionCookie(isolatedSession, sessionToken)
    const accessTokenExpiresAt = epochToIso(parseJwtPayload(accessToken).exp) || accountInfo.expiresAt
    const planType = preferFreshPlan(
      accountInfo.planType,
      accountInfo.planTypeSource,
      account.planType,
      account.plan_type,
    )
    return {
      accessToken,
      sessionToken: refreshedSession.value || sessionToken,
      accessTokenExpiresAt,
      sessionExpiresAt: refreshedSession.expiresAt || String(payload.expires || ''),
      user: {
        id: String(user.id || accountInfo.userId || ''),
        email: String(user.email || accountInfo.email || ''),
        name: String(user.name || accountInfo.name || ''),
      },
      account: {
        id: String(accountInfo.accountId || account.id || ''),
        planType,
        planTypeSource: accountInfo.planTypeSource,
      },
      // Backward-compatible field: this always means Access Token expiry.
      expires: accessTokenExpiresAt,
      warnings: accountInfo.warnings,
      accountInfo,
    }
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('Session 接口请求超时，请检查网络后重试')
    throw new Error(networkErrorMessage(error, 'Session Token 请求失败'))
  } finally {
    clearTimeout(timeout)
    release()
    await isolatedSession.clearStorageData().catch(() => undefined)
  }
}

function looksLikeAccessToken(token: string) {
  const payload = parseJwtPayload(token)
  const audience = Array.isArray(payload.aud) ? payload.aud.join(' ') : String(payload.aud || '')
  return Boolean(payload['https://api.openai.com/auth']) || /api\.openai\.com/i.test(audience)
}

function normalizeSessionToken(raw: string) {
  let value = String(raw || '').trim()
  const matched = value.match(/(?:__Secure-next-auth\.session-token|__Secure-authjs\.session-token)=([^;\s]+)/i)
  if (matched) value = matched[1]
  return value.replace(/^['"]|['"]$/g, '')
}

type ProxyCredentials = { username: string; password: string }

const proxyCredentials = new Map<string, ProxyCredentials>()
const proxyCredentialsBySession = new WeakMap<Session, ProxyCredentials>()
let proxyLoginHandlerInstalled = false

function proxyCredentialKey(host: unknown, port: unknown) {
  const normalizedHost = String(host || '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  const normalizedPort = String(port || '').trim()
  return `${normalizedHost}:${normalizedPort}`
}

function proxyCredentialsForAuth(authInfo: { isProxy?: boolean; host?: string; port?: number }, proxySession?: Session) {
  if (!authInfo.isProxy) return undefined
  return (proxySession ? proxyCredentialsBySession.get(proxySession) : undefined)
    || proxyCredentials.get(proxyCredentialKey(authInfo.host, authInfo.port))
}

function registerProxyCredentials(proxy: string, proxySession?: Session) {
  let parsed: URL
  try { parsed = new URL(proxy) } catch { return }
  const decode = (value: string) => {
    try { return decodeURIComponent(value) } catch { return value }
  }
  const username = decode(parsed.username)
  const password = decode(parsed.password)
  if (!username && !password) return
  const credentials = { username, password }
  proxyCredentials.set(proxyCredentialKey(parsed.hostname, parsed.port || (parsed.protocol === 'https:' ? '443' : '80')), credentials)
  if (proxySession) proxyCredentialsBySession.set(proxySession, credentials)
  if (proxyLoginHandlerInstalled) return
  proxyLoginHandlerInstalled = true
  app.on('login', (event, _webContents, _request, authInfo, callback) => {
    const credentials = proxyCredentialsForAuth(authInfo)
    if (!credentials) return
    event.preventDefault()
    callback(credentials.username, credentials.password)
  })
}

function proxyTargetFromAuthority(authority: string) {
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']')
    const host = authority.slice(1, closing)
    const port = Number(authority.slice(closing + 1).replace(/^:/, ''))
    return host && Number.isFinite(port) ? { host, port } : null
  }
  const separator = authority.lastIndexOf(':')
  if (separator <= 0) return null
  const host = authority.slice(0, separator)
  const port = Number(authority.slice(separator + 1))
  return host && Number.isFinite(port) ? { host, port } : null
}

function proxyRequestHeaderEnd(buffer: Buffer) {
  const marker = buffer.indexOf('\r\n\r\n')
  return marker === -1 ? -1 : marker + 4
}

function closeSocketSafely(socket: Socket | null) {
  try {
    socket?.destroy()
  } catch {
    // Socket teardown is best effort.
  }
}

function httpProxyFailure(socket: Socket, status: number, message: string) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
}

/**
 * Chromium's fixed-server SOCKS implementation does not expose username and
 * password through its login event. Bridge authenticated SOCKS4/5 to a local,
 * no-auth HTTP CONNECT proxy so every Chromium consumer supports the same
 * credential formats as curl and the Python engine.
 */
async function getSocksProxyBridge(proxy: string) {
  const existing = socksProxyBridges.get(proxy)
  if (existing) return existing
  const created = (async () => {
    const parsed = new URL(proxy)
    const username = decodeURIComponent(parsed.username)
    const password = decodeURIComponent(parsed.password)
    const proxyType = parsed.protocol === 'socks4:' ? 4 : 5
    const server = createNetServer((client) => {
      let buffered = Buffer.alloc(0)
      let handled = false
      const onData = (chunk: Buffer) => {
        if (handled) return
        buffered = Buffer.concat([buffered, chunk])
        const headerEnd = proxyRequestHeaderEnd(buffered)
        if (headerEnd === -1) {
          if (buffered.length > 64 * 1024) {
            handled = true
            client.off('data', onData)
            httpProxyFailure(client, 431, 'Request Header Fields Too Large')
          }
          return
        }
        handled = true
        client.off('data', onData)
        client.pause()
        const headerText = buffered.subarray(0, headerEnd).toString('latin1')
        const extra = buffered.subarray(headerEnd)
        const [requestLine, ...headerLines] = headerText.split('\r\n')
        const requestParts = requestLine.trim().split(/\s+/)
        const method = requestParts[0] || ''
        const target = requestParts[1] || ''
        let targetHost = ''
        let targetPort = 0
        let targetUrl: URL | null = null
        if (method === 'CONNECT') {
          const targetParts = proxyTargetFromAuthority(target)
          if (!targetParts) {
            httpProxyFailure(client, 400, 'Bad Request')
            return
          }
          targetHost = targetParts.host
          targetPort = targetParts.port
        } else {
          try {
            targetUrl = new URL(target)
          } catch {
            httpProxyFailure(client, 400, 'Bad Request')
            return
          }
          if (!['http:', 'https:'].includes(targetUrl.protocol)) {
            httpProxyFailure(client, 400, 'Bad Request')
            return
          }
          targetHost = targetUrl.hostname.replace(/^\[|\]$/g, '')
          targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80)
        }
        void SocksClient.createConnection({
          command: 'connect',
          destination: { host: targetHost, port: targetPort },
          proxy: {
            host: parsed.hostname.replace(/^\[|\]$/g, ''),
            port: Number(parsed.port || 1080),
            type: proxyType,
            userId: username || undefined,
            password: password || undefined,
          },
          timeout: 20_000,
        }).then(({ socket: upstream }) => {
          if (client.destroyed) {
            closeSocketSafely(upstream)
            return
          }
          if (method === 'CONNECT') {
            client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: GPT-Account-Manager\r\n\r\n')
          } else {
            if (!targetUrl) {
              closeSocketSafely(upstream)
              httpProxyFailure(client, 500, 'Internal Server Error')
              return
            }
            const origin = `${targetUrl.pathname || '/'}${targetUrl.search}`
            const safeHeaders = headerLines.filter((line) => !/^proxy-(?:authorization|connection)\s*:/i.test(line))
            upstream.write(`${method} ${origin} HTTP/1.1\r\n${safeHeaders.join('\r\n')}\r\n\r\n`)
            if (extra.length) upstream.write(extra)
          }
          client.pipe(upstream)
          upstream.pipe(client)
          client.resume()
          client.once('error', () => closeSocketSafely(upstream))
          upstream.once('error', () => closeSocketSafely(client))
          client.once('close', () => closeSocketSafely(upstream))
          upstream.once('close', () => closeSocketSafely(client))
        }).catch(() => {
          httpProxyFailure(client, 502, 'Bad Gateway')
        })
      }
      client.on('data', onData)
      client.once('error', () => closeSocketSafely(client))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    server.unref()
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('SOCKS 本地适配器启动失败')
    return { url: `http://127.0.0.1:${address.port}`, server }
  })()
  socksProxyBridges.set(proxy, created)
  created.catch(() => socksProxyBridges.delete(proxy))
  return created
}

async function configureProxySession(proxySession: Session, rawProxy: string) {
  const proxy = normalizeProxyAddress(rawProxy)
  if (!proxy) return ''
  const validationError = validateProxyAddress(proxy)
  if (validationError) throw new Error(`代理地址无效：${validationError}`)
  const parsed = new URL(proxy)
  const socksBridge = parsed.protocol.startsWith('socks')
    ? await getSocksProxyBridge(proxy)
    : null
  if (!socksBridge) registerProxyCredentials(proxy, proxySession)
  const chromiumProxy = socksBridge
    ? `http=${socksBridge.url.replace(/^http:\/\//, '')};https=${socksBridge.url.replace(/^http:\/\//, '')}`
    : toChromiumProxyRules(proxy)
  // Credentials are intentionally removed from proxyRules. Chromium asks for
  // them through the app-level `login` event, handled by registerProxyCredentials.
  await proxySession.setProxy({
    mode: 'fixed_servers',
    proxyRules: chromiumProxy,
    proxyBypassRules: '<local>,localhost,127.0.0.1',
  })
  // Do not let pooled direct connections survive a proxy change.
  await proxySession.closeAllConnections().catch(() => undefined)
  return proxy
}

async function getProxySession(rawProxy?: string) {
  const proxy = normalizeProxyAddress(rawProxy)
  if (!proxy) return undefined
  let pending = proxySessions.get(proxy)
  if (!pending) {
    pending = (async () => {
      const digest = createHash('sha256').update(proxy).digest('hex').slice(0, 24)
      const proxySession = session.fromPartition(`network-proxy-${digest}`, { cache: false })
      await configureProxySession(proxySession, proxy)
      return proxySession
    })()
    proxySessions.set(proxy, pending)
    pending.catch(() => proxySessions.delete(proxy))
  }
  return pending
}

function requestHeaders(init: RequestInit) {
  const headers: Record<string, string | string[]> = {}
  if (!init.headers) return headers
  if (init.headers instanceof Headers) {
    init.headers.forEach((value, key) => { headers[key] = value })
    return headers
  }
  if (Array.isArray(init.headers)) {
    for (const [key, value] of init.headers) headers[key] = value
    return headers
  }
  for (const [key, value] of Object.entries(init.headers)) {
    if (Array.isArray(value)) headers[key] = value.map(String)
    else if (value !== undefined) headers[key] = String(value)
  }
  return headers
}

async function requestBody(body: RequestInit['body']) {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return body
  if (body instanceof URLSearchParams) return body.toString()
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (typeof Blob !== 'undefined' && body instanceof Blob) return Buffer.from(await body.arrayBuffer())
  return String(body)
}

/** Session.fetch cannot answer proxy 407 challenges; net.request exposes a login callback. */
async function fetchWithSession(proxySession: Session, url: string, init: RequestInit = {}) {
  const body = await requestBody(init.body)
  return await new Promise<Response>((resolve, reject) => {
    const request = net.request({
      url,
      method: init.method || 'GET',
      headers: requestHeaders(init),
      session: proxySession,
      credentials: 'include',
      useSessionCookies: true,
    })
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const onAbort = () => {
      request.abort()
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      fail(error)
    }
    if (init.signal?.aborted) {
      onAbort()
      return
    }
    init.signal?.addEventListener('abort', onAbort, { once: true })
    request.on('login', (authInfo, callback) => {
      const credentials = proxyCredentialsForAuth(authInfo, proxySession)
      if (credentials) callback(credentials.username, credentials.password)
      else callback()
    })
    request.on('response', (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      response.on('end', () => {
        if (settled) return
        settled = true
        init.signal?.removeEventListener('abort', onAbort)
        const headers = new Headers()
        for (const [key, values] of Object.entries(response.headers || {})) {
          for (const value of Array.isArray(values) ? values : [values]) {
            if (value !== undefined) headers.append(key, String(value))
          }
        }
        resolve(new Response(Buffer.concat(chunks), {
          status: response.statusCode,
          statusText: response.statusMessage || undefined,
          headers,
        }))
      })
      response.on('error', fail)
    })
    request.on('error', fail)
    if (body === undefined) request.end()
    else request.end(body)
  })
}

async function fetchWithOptionalProxy(url: string, init: RequestInit, proxy?: string) {
  const proxySession = await getProxySession(proxy)
  return proxySession ? fetchWithSession(proxySession, url, init) : net.fetch(url, init)
}

type ProxyDetectionSource = 'system' | 'environment' | 'current' | 'local'

interface ProxyDetectionCandidate {
  proxy: string
  source: ProxyDetectionSource
  sourceLabel: string
}

const COMMON_LOCAL_PROXY_CANDIDATES: ProxyDetectionCandidate[] = [
  { proxy: 'http://127.0.0.1:7890', source: 'local', sourceLabel: 'Clash / Mihomo HTTP' },
  { proxy: 'socks5://127.0.0.1:7891', source: 'local', sourceLabel: 'Clash / Mihomo SOCKS5' },
  { proxy: 'http://127.0.0.1:7897', source: 'local', sourceLabel: 'Clash Verge HTTP' },
  { proxy: 'socks5://127.0.0.1:10808', source: 'local', sourceLabel: 'v2rayN SOCKS5' },
  { proxy: 'http://127.0.0.1:10809', source: 'local', sourceLabel: 'v2rayN HTTP' },
  { proxy: 'socks5://127.0.0.1:1080', source: 'local', sourceLabel: '通用 SOCKS5' },
  { proxy: 'http://127.0.0.1:8118', source: 'local', sourceLabel: 'Privoxy HTTP' },
  { proxy: 'http://127.0.0.1:6152', source: 'local', sourceLabel: 'Surge HTTP' },
  { proxy: 'socks5://127.0.0.1:6153', source: 'local', sourceLabel: 'Surge SOCKS5' },
  { proxy: 'http://127.0.0.1:8080', source: 'local', sourceLabel: '通用 HTTP' },
]

function addProxyCandidate(
  candidates: ProxyDetectionCandidate[],
  seen: Set<string>,
  rawProxy: unknown,
  source: ProxyDetectionSource,
  sourceLabel: string,
) {
  const proxy = normalizeProxyAddress(rawProxy)
  if (!proxy || validateProxyAddress(proxy) || seen.has(proxy)) return
  seen.add(proxy)
  candidates.push({ proxy, source, sourceLabel })
}

async function probeProxyTcp(proxy: string) {
  const parsed = new URL(proxy)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const port = Number(parsed.port)
  if (!host || !port) return false
  return await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (reachable: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    const socket = createNetConnection({ host, port, timeout: 1_200 })
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function verifyProxyCandidate(candidate: ProxyDetectionCandidate) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 7_000)
  try {
    const proxySession = await getProxySession(candidate.proxy)
    if (!proxySession) return null
    const response = await fetchWithSession(proxySession, 'https://chatgpt.com/api/auth/providers', {
      method: 'GET',
      signal: controller.signal,
    })
    if (response.status < 200 || response.status >= 400) return null
    return {
      proxy: candidate.proxy,
      source: candidate.source,
      sourceLabel: candidate.sourceLabel,
      protocol: proxyProtocolLabel(candidate.proxy),
      latencyMs: Date.now() - startedAt,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

async function detectAvailableProxy(rawCurrent = '') {
  const candidates: ProxyDetectionCandidate[] = []
  const seen = new Set<string>()

  const systemResult = await session.defaultSession.resolveProxy('https://chatgpt.com/api/auth/providers')
    .catch(() => '')
  for (const proxy of parseSystemProxyCandidates(systemResult)) {
    addProxyCandidate(candidates, seen, proxy, 'system', '系统代理')
  }

  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    addProxyCandidate(candidates, seen, process.env[name], 'environment', `环境变量 ${name}`)
  }
  addProxyCandidate(candidates, seen, rawCurrent, 'current', '当前配置')
  for (const candidate of COMMON_LOCAL_PROXY_CANDIDATES) {
    addProxyCandidate(candidates, seen, candidate.proxy, candidate.source, candidate.sourceLabel)
  }

  const openFlags = await Promise.all(candidates.map((candidate) => probeProxyTcp(candidate.proxy)))
  const openCandidates = candidates.filter((_candidate, index) => openFlags[index])
  const verified = await Promise.all(openCandidates.map(verifyProxyCandidate))
  return verified.find((result) => result !== null) || null
}

async function runSystemDiagnostics(provider?: LoginProviderConfig) {
  const targets = [
    { id: 'chatgpt-session', name: '客户端 ChatGPT 会话连接', url: 'https://chatgpt.com/api/auth/session' },
    ...(provider?.method === 'local' ? [] : [
      { id: 'chatgpt-providers', name: 'ChatGPT 前置接口', url: 'https://chatgpt.com/api/auth/providers' },
    ]),
  ]
  const proxy = normalizeProxyAddress(provider?.proxy)
  const diagnosticSession = proxy
    ? session.fromPartition('diagnostics-network', { cache: false })
    : null
  if (diagnosticSession) {
    await configureProxySession(diagnosticSession, proxy)
  }
  const remoteChecks = Promise.all(targets.map(async (target) => {
    const startedAt = Date.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 12_000)
    try {
      const response = diagnosticSession
        ? await fetchWithSession(diagnosticSession, target.url, { method: 'GET', signal: controller.signal })
        : await net.fetch(target.url, { method: 'GET', signal: controller.signal })
      const ok = response.status >= 200 && response.status < 400
      return {
        id: target.id,
        name: target.name,
        ok,
        latencyMs: Date.now() - startedAt,
        status: response.status,
        detail: ok
          ? proxy ? '通过已配置代理可达' : '网络可达（直连）'
          : response.status === 403
            ? '连接已被风控拦截（HTTP 403），请切换代理节点后重试'
            : response.status === 407
              ? '代理认证失败（HTTP 407），请检查用户名、密码及代理 URL 编码'
            : `服务返回 HTTP ${response.status}`,
      }
    } catch (error) {
      return {
        id: target.id,
        name: target.name,
        ok: false,
        latencyMs: Date.now() - startedAt,
        detail: networkErrorMessage(error, '连接失败', Boolean(proxy)),
      }
    } finally {
      clearTimeout(timeout)
    }
  }))
  const loginNetworkChecks = provider?.method === 'local'
    ? checkManagedLoginNetwork(proxy)
    : Promise.resolve([])
  const thirdPartyConfig = provider?.method === 'local' ? null : await readThirdPartyLoginConfig()
  const loginCheck = provider?.method === 'local'
    ? await checkManagedLoginService()
    : !thirdPartyConfig?.apiKey
      ? {
          id: 'login-service',
          name: '第三方账户登录服务',
          ok: false,
          detail: '尚未配置 API Key，请前往设置完成第三方登录配置',
        }
      : await checkNetworkTarget({ id: 'login-service', name: '第三方账户登录服务', url: thirdPartyConfig.endpoint }, proxy)
  const checks = [loginCheck, ...(await remoteChecks), ...(await loginNetworkChecks)]
  let databaseStatus = postgresManager.getStatus()
  let accountCount: number | undefined
  try {
    accountCount = await accountRepository.count()
    databaseStatus = postgresManager.getStatus()
  } catch {
    // Keep the database manager's error state in the diagnostic payload.
  }
  return {
    appVersion: app.getVersion(),
    platform: `${process.platform} ${process.arch}`,
    database: { ...databaseStatus, accountCount },
    checkedAt: new Date().toISOString(),
    checks,
  }
}

async function checkManagedLoginNetwork(proxy: string): Promise<DiagnosticCheck[]> {
  const startedAt = Date.now()
  try {
    const response = await loginServiceManager.fetch('/diagnostics/network', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proxy: proxy || null }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`登录链路检测返回 HTTP ${response.status}，请检查登录引擎版本`)
    const payload = await response.json()
    const required = ['login-providers', 'login-csrf', 'openai-auth']
    const checks = Array.isArray(payload?.checks) ? payload.checks as DiagnosticCheck[] : []
    if (!required.every((id) => checks.some((check) =>
      check.id === id && typeof check.ok === 'boolean' && typeof check.detail === 'string'
    ))) throw new Error('登录链路检测结果不完整')
    return checks
  } catch (error) {
    return [{
      id: 'login-network',
      name: '登录链路检测',
      ok: false,
      latencyMs: Date.now() - startedAt,
      detail: errorMessage(error, '无法检测实际登录链路'),
    }]
  }
}

async function checkManagedLoginService() {
  const startedAt = Date.now()
  try {
    const response = await loginServiceManager.fetch('/health', { signal: AbortSignal.timeout(12_000) })
    const status = loginServiceManager.getStatus()
    return {
      id: 'login-service',
      name: '内嵌纯协议登录引擎',
      ok: response.ok,
      latencyMs: Date.now() - startedAt,
      status: response.status,
      detail: response.ok ? `运行正常${status.pid ? `（PID ${status.pid}）` : ''}` : `服务返回 HTTP ${response.status}`,
    }
  } catch (error) {
    return {
      id: 'login-service',
      name: '内嵌纯协议登录引擎',
      ok: false,
      latencyMs: Date.now() - startedAt,
      detail: errorMessage(error, '启动或健康检查失败'),
    }
  }
}

function buildSystemCapacityRecommendation() {
  const logicalProcessors = Math.max(1, os.cpus().length)
  const totalMemoryGb = Number((os.totalmem() / 1024 ** 3).toFixed(1))
  const freeMemoryGb = Number((os.freemem() / 1024 ** 3).toFixed(1))
  const constrained = logicalProcessors <= 4 || totalMemoryGb < 6 || freeMemoryGb < 1.5
  const capable = logicalProcessors >= 12 && totalMemoryGb >= 16 && freeMemoryGb >= 4
  const recommended = constrained
    ? { openaiConcurrency: 1, concurrency: 4, batchSize: 50 }
    : capable
      ? { openaiConcurrency: 3, concurrency: 18, batchSize: 200 }
      : { openaiConcurrency: 2, concurrency: 12, batchSize: 100 }
  const profile = constrained ? 'conservative' : capable ? 'performance' : 'balanced'
  return {
    logicalProcessors,
    totalMemoryGb,
    freeMemoryGb,
    profile,
    recommended,
    reason: constrained
      ? '当前设备资源较紧张，建议优先保证客户端流畅。'
      : capable
        ? '当前设备性能充足，可以在保持流畅的同时处理更多账户。'
        : '当前设备适合均衡配置，在速度和资源占用之间保持余量。',
  }
}

async function checkNetworkTarget(target: { id: string; name: string; url: string }, proxy?: string) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 12_000)
  try {
    const response = await fetchWithOptionalProxy(target.url, { method: 'HEAD', signal: controller.signal }, proxy)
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
      detail: networkErrorMessage(error, '连接失败', Boolean(proxy)),
    }
  } finally {
    clearTimeout(timeout)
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

async function createPhilippinesPaymentLink(accessToken: string, proxy?: string, rawOptions?: unknown) {
  if (!accessToken || accessToken.split('.').length !== 3) {
    throw new Error('当前账户没有有效的 Access Token')
  }
  const options = asRecord(rawOptions)
  const plan = String(options.plan || 'plus') as keyof typeof PAYMENT_PLAN_NAMES
  if (!(plan in PAYMENT_PLAN_NAMES)) throw new Error('暂不支持该支付套餐')
  const region = String(options.region || 'PH').toUpperCase()
  if (region !== 'PH') throw new Error('当前仅支持菲律宾区支付链接')

  const checkoutController = new AbortController()
  const checkoutTimeout = setTimeout(() => checkoutController.abort(), 30_000)
  let checkoutResponse: Response
  try {
    checkoutResponse = await fetchWithOptionalProxy('https://chatgpt.com/backend-api/payments/checkout', {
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
        plan_name: PAYMENT_PLAN_NAMES[plan],
        billing_details: { country: 'PH', currency: 'PHP' },
      }),
      signal: checkoutController.signal,
    }, proxy)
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
      const initResponse = await fetchWithOptionalProxy(`https://api.stripe.com/v1/payment_pages/${sessionId}/init`, {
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
      }, proxy).finally(() => clearTimeout(initTimeout))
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
    plan,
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

// ── 登录 Provider 策略：第三方聚合服务 / 本地自建协议服务 ──────────
interface LoginAccountInput {
  email: string
  password: string
  mailboxPassword?: string
  openaiPassword?: string
  totpSecret?: string
  msClientId?: string
  msRefreshToken?: string
  includeOAuth?: boolean
}

interface ReloginCredentials {
  email: string
  accessToken: string
  accessTokenExpiresAt?: string
  sessionExpiresAt?: string
  lastRefreshedAt?: string
  refreshCookie: string
  oauthAccessToken?: string
  oauthRefreshToken?: string
  oauthIdToken?: string
  oauthExpiresAt?: string
  oauthLastRefreshedAt?: string
  oauthError?: string
  msRefreshToken?: string
  registeredPassword?: string
  newlyRegistered?: boolean
  registrationStatus?: 'newly_registered' | 'existing' | 'unregistered' | 'unknown'
  apiKey: string
  billingInfo?: { chargedCredits?: number; creditsBalance?: number; unitPrice?: number }
}

interface LoginProviderConfig {
  method?: 'thirdparty' | 'local'
  proxy?: string
  localServiceUrl?: string
  concurrency?: number
  openaiConcurrency?: number
}

interface LoginProvider {
  relogin(input: LoginAccountInput, taskId?: string): Promise<ReloginCredentials>
  reloginBatch(
    inputs: LoginAccountInput[],
    taskId?: string
  ): Promise<{ credentials: Map<string, ReloginCredentials>; errors: Map<string, string> }>
}

/** 第三方聚合 relogin 服务；可通过同一出网代理访问第三方接口。 */
class ThirdPartyLoginProvider implements LoginProvider {
  constructor(private readonly proxy = '') {}

  relogin(input: LoginAccountInput, taskId?: string) {
    // Passwordless relogin needs the mailbox password to read OTP. In the
    // three-field format input.password is the GPT password, so prefer the
    // explicitly parsed mailbox credential for this provider.
    return relogin(input.email, input.mailboxPassword || input.password, taskId, this.proxy)
  }
  reloginBatch(inputs: LoginAccountInput[], taskId?: string) {
    return reloginBatch(
      inputs.map((item) => ({ email: item.email, password: item.mailboxPassword || item.password })),
      taskId,
      this.proxy,
    )
  }
}

/** 本地自建 login-service（Python FastAPI）：纯协议登录 + mail.com 取码。
 *
 * 注意：这里用 Node 的全局 fetch 而非 Electron 的 net.fetch。
 * net.fetch 走 Chromium 网络栈，会受系统/应用代理配置影响；本服务是 localhost，
 * 若代理未设置 localhost 绕行就会连不上。Node fetch 不经代理栈，最稳。
 */
class LocalLoginProvider implements LoginProvider {
  private readonly proxyPool: string[]

  constructor(
    private readonly proxy: string,
    private readonly concurrency: number,
    private readonly openaiConcurrency: number = 3,
  ) {
    this.proxyPool = parseProxyPool(proxy)
  }

  /** 映射为本地服务的 LoginRequest：email_password/ms_oauth 读 OTP，password 为 OpenAI 密码（passwordless 可空）。 */
  private toRequest(input: LoginAccountInput, index = 0) {
    const assignedProxy = this.proxyPool.length
      ? this.proxyPool[index % this.proxyPool.length]
      : (this.proxy || null)
    return {
      email: input.email,
      password: input.openaiPassword || '',
      email_password: input.mailboxPassword || input.password,
      totp_secret: input.totpSecret || null,
      ms_client_id: input.msClientId || null,
      ms_refresh_token: input.msRefreshToken || null,
      auto_register: true,
      proxy: assignedProxy,
      task_id: undefined as string | undefined,
      include_oauth: input.includeOAuth === true,
    }
  }

  async relogin(input: LoginAccountInput, taskId?: string): Promise<ReloginCredentials> {
    const { controller, release } = createTaskController(taskId)
    const timeout = setTimeout(() => controller.abort(), 180_000)
    let response: Response
    try {
      const request = this.toRequest(input)
      request.task_id = taskId
      response = await loginServiceManager.fetch('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') {
        throw new Error(isImportTaskCanceled(taskId) ? '导入任务已取消' : '本地登录服务请求超时')
      }
      throw new Error(networkErrorMessage(error, '本地登录服务连接失败'))
    } finally {
      clearTimeout(timeout)
      release()
    }
    if (!response.ok) throw new Error(`本地登录服务返回 HTTP ${response.status}`)
    return mapLocalResult(await response.json().catch(() => null), input.email)
  }

  async reloginBatch(inputs: LoginAccountInput[], taskId?: string) {
    const credentials = new Map<string, ReloginCredentials>()
    const errors = new Map<string, string>()
    const { controller, release } = createTaskController(taskId)
    const timeout = setTimeout(() => controller.abort(), 900_000)
    let response: Response
    try {
      response = await loginServiceManager.fetch('/auth/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accounts: inputs.map((item, index) => this.toRequest(item, index)),
          concurrency: this.concurrency,
          mailbox_concurrency: this.concurrency,
          openai_concurrency: this.openaiConcurrency,
          task_id: taskId,
        }),
        signal: controller.signal,
      })
    } catch (error) {
      const message =
        (error as Error)?.name === 'AbortError'
          ? isImportTaskCanceled(taskId)
            ? '导入任务已取消'
            : '本地批量登录请求超时'
          : networkErrorMessage(error, '本地登录服务连接失败')
      for (const input of inputs) errors.set(input.email, message)
      return { credentials, errors }
    } finally {
      clearTimeout(timeout)
      release()
    }
    if (!response.ok) {
      for (const input of inputs) errors.set(input.email, `本地登录服务返回 HTTP ${response.status}`)
      return { credentials, errors }
    }
    const payload: any = await response.json().catch(() => null)
    const results: any[] = Array.isArray(payload?.results) ? payload.results : []
    const byEmail = new Map(results.map((item) => [String(item?.email || '').trim().toLowerCase(), item]))
    for (const input of inputs) {
      const result = byEmail.get(input.email)
      if (result?.success && result?.credentials?.access_token) {
        credentials.set(input.email, mapLocalCredentials(result.credentials, input.email))
      } else {
        errors.set(input.email, String(result?.error || '本地登录未返回该账户凭证'))
      }
    }
    return { credentials, errors }
  }
}

function mapLocalCredentials(cred: any, fallbackEmail: string): ReloginCredentials {
  const accessToken = String(cred?.access_token || '')
  return {
    email: String(cred?.email || fallbackEmail).trim().toLowerCase(),
    accessToken,
    accessTokenExpiresAt: epochToIso(parseJwtPayload(accessToken).exp),
    sessionExpiresAt: String(cred?.expires || ''),
    lastRefreshedAt: new Date().toISOString(),
    refreshCookie: String(cred?.session_token || ''),
    oauthAccessToken: String(cred?.oauth_access_token || ''),
    oauthRefreshToken: String(cred?.oauth_refresh_token || ''),
    oauthIdToken: String(cred?.oauth_id_token || ''),
    oauthExpiresAt: String(cred?.oauth_expires_at || ''),
    oauthLastRefreshedAt: cred?.oauth_access_token ? new Date().toISOString() : undefined,
    oauthError: String(cred?.oauth_error || ''),
    msRefreshToken: String(cred?.ms_refresh_token || '') || undefined,
    registeredPassword: String(cred?.registered_password || '') || undefined,
    newlyRegistered: cred?.newly_registered === true ? true : undefined,
    registrationStatus: normalizeRegistrationStatus(cred?.registration_status, cred?.newly_registered === true),
    apiKey: '',
    billingInfo: {},
  }
}

function mapLocalResult(payload: any, fallbackEmail: string): ReloginCredentials {
  if (!payload) throw new Error('本地登录服务返回了无法解析的数据')
  if (!payload.success || !payload?.credentials?.access_token) {
    throw new Error(String(payload.error || '本地登录未返回有效凭证'))
  }
  return mapLocalCredentials(payload.credentials, fallbackEmail)
}

function resolveLocalLoginJobEvents(rawEvents: any[]) {
  return rawEvents.map((value) => {
    const event = asRecord(value)
    return event.type === 'result' ? resolveLocalLoginResultEvent(event) : mapLocalLoginJobEvent(event)
  })
}

function mapLocalLoginJobEvent(event: Record<string, unknown>) {
  return {
    id: Number(event.id || 0),
    type: String(event.type || 'stage'),
    index: event.index === null || event.index === undefined ? undefined : Number(event.index),
    email: event.email ? String(event.email).trim().toLowerCase() : undefined,
    status: event.status ? String(event.status) : undefined,
    stage: event.stage ? String(event.stage) : undefined,
    detail: event.detail ? String(event.detail) : '',
    elapsedMs: Number(event.elapsed_ms || 0),
  }
}

function normalizeRegistrationStatus(
  value: unknown,
  newlyRegistered = false
): 'newly_registered' | 'existing' | 'unregistered' | 'unknown' | undefined {
  if (newlyRegistered || value === 'newly_registered') return 'newly_registered'
  if (value === 'existing' || value === 'unregistered' || value === 'unknown') return value
  return undefined
}

function resolveLocalLoginResultEvent(event: Record<string, unknown>) {
  const mapped = mapLocalLoginJobEvent(event)
  const loginResult = asRecord(event.result)
  const email = String(event.email || loginResult.email || '').trim().toLowerCase()
  const resultRegStatus = normalizeRegistrationStatus(loginResult.registration_status)
  const failedStage = String(loginResult.failed_stage || '') || undefined
  const rotatedMsRefreshToken = String(loginResult.ms_refresh_token || '') || undefined
  const registeredPassword = String(loginResult.registered_password || '') || undefined
  if (!loginResult.success) {
    return {
      ...mapped,
      email,
      status: String(event.status || 'failed'),
      error: String(loginResult.error || event.detail || '账户登录失败'),
      registrationStatus: resultRegStatus,
      failedStage,
      msRefreshToken: rotatedMsRefreshToken,
      registeredPassword,
    }
  }
  const rawCredentials = asRecord(loginResult.credentials)
  if (!rawCredentials.access_token) {
    return {
      ...mapped,
      email,
      status: 'failed',
      error: '账户登录成功，但未返回 Access Token',
      registrationStatus: resultRegStatus,
      failedStage,
      msRefreshToken: rotatedMsRefreshToken,
      registeredPassword,
    }
  }
  const credentials = mapLocalCredentials(rawCredentials, email)
  if (!credentials.msRefreshToken && rotatedMsRefreshToken) credentials.msRefreshToken = rotatedMsRefreshToken
  if (!credentials.registeredPassword && registeredPassword) credentials.registeredPassword = registeredPassword
  if (!credentials.registrationStatus && resultRegStatus) credentials.registrationStatus = resultRegStatus
  // Login credentials are the durable outcome. Return them immediately and
  // let the renderer's bounded enrichment queue fetch profile/plan data later;
  // a slow profile endpoint must never hold the login queue or trigger relogin.
  const accountInfo = fallbackAccountInfo(credentials, rawCredentials, '账户资料正在后台补齐')
  return {
    ...mapped,
    email,
    status: 'succeeded',
    detail: credentials.newlyRegistered
      ? '已自动注册 GPT 账号并保存凭证，正在后台补齐账户资料'
      : '登录凭证已保存，正在后台补齐账户资料',
    snapshot: buildRechargeSnapshot(credentials, accountInfo),
    profilePending: true,
    registrationStatus: credentials.registrationStatus,
  }
}

function fallbackAccountInfo(credentials: ReloginCredentials, rawCredentials: Record<string, unknown>, warning: string) {
  const claims = parseJwtPayload(credentials.accessToken)
  const profile = asRecord(claims['https://api.openai.com/profile'])
  const auth = asRecord(claims['https://api.openai.com/auth'])
  const email = String(rawCredentials.email || profile.email || credentials.email || '').trim().toLowerCase()
  return {
    email,
    name: String(profile.name || email.split('@')[0] || ''),
    userId: String(rawCredentials.user_id || auth.user_id || claims.sub || ''),
    accountId: String(rawCredentials.account_id || auth.chatgpt_account_id || ''),
    planType: String(rawCredentials.plan_type || auth.chatgpt_plan_type || 'unknown'),
    planTypeSource: rawCredentials.plan_type ? 'accounts' : 'unknown',
    emailVerified: Boolean(profile.email_verified),
    sessionId: String(claims.session_id || ''),
    issuedAt: epochToIso(claims.iat),
    expiresAt: credentials.accessTokenExpiresAt || epochToIso(claims.exp),
    fetchedAt: new Date().toISOString(),
    warnings: [warning],
  }
}

const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const CODEX_OAUTH_REDIRECT_URI = 'http://localhost:1455/auth/callback'

function base64Url(buffer: Buffer) {
  return buffer.toString('base64url')
}

async function authorizeOAuthInWindow(profileId: string, refreshCookie: string, proxy: string, taskId = '') {
  const verifier = base64Url(randomBytes(64))
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = base64Url(randomBytes(24))
  const authorizeUrl = new URL('https://auth.openai.com/oauth/authorize')
  authorizeUrl.search = new URLSearchParams({
    client_id: CODEX_OAUTH_CLIENT_ID,
    response_type: 'code',
    redirect_uri: CODEX_OAUTH_REDIRECT_URI,
    scope: 'openid email profile offline_access',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: 'codex_cli_rs',
    ...(profileId.includes('@') ? { login_hint: profileId } : {}),
  }).toString()

  // Reuse the account's regular browser partition. If the user has opened this
  // account before, auth.openai.com can also reuse its account-selection state.
  const profileSession = createBrowserProfile(profileId)
  await replaceChatGPTSessionCookies(profileSession, refreshCookie, true)
  if (proxy) await configureProxySession(profileSession, proxy)
  const win = new BrowserWindow({
    width: 760,
    height: 820,
    minWidth: 620,
    minHeight: 620,
    title: '完成 OpenAI OAuth 授权',
    autoHideMenuBar: true,
    parent: mainWindow || undefined,
    modal: Boolean(mainWindow),
    webPreferences: { session: profileSession, contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  if (taskId) oauthWindowsByTask.set(taskId, win)

  let callbackUrl = ''
  const capture = (url: string) => {
    if (!url.startsWith(CODEX_OAUTH_REDIRECT_URI)) return false
    callbackUrl = url
    return true
  }
  return await new Promise<{ accessToken: string; refreshToken: string; idToken: string; expiresAt?: string }>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error, value?: { accessToken: string; refreshToken: string; idToken: string; expiresAt?: string }) => {
      if (settled) return
      settled = true
      if (taskId && oauthWindowsByTask.get(taskId) === win) oauthWindowsByTask.delete(taskId)
      if (!win.isDestroyed()) win.close()
      error ? reject(error) : resolve(value!)
    }
    const handleNavigation = (event: Electron.Event, url: string) => {
      if (!capture(url)) return
      event.preventDefault()
      const parsed = new URL(callbackUrl)
      if (parsed.searchParams.get('state') !== state) return finish(new Error('OAuth 回调校验失败'))
      const code = parsed.searchParams.get('code') || ''
      if (!code) return finish(new Error(parsed.searchParams.get('error_description') || 'OAuth 回调缺少授权码'))
      void (async () => {
        try {
          // Use the same partition as the authorization window so its proxy
          // configuration also covers the final code exchange.
          const response = await fetchWithSession(profileSession, 'https://auth.openai.com/oauth/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              client_id: CODEX_OAUTH_CLIENT_ID,
              code,
              redirect_uri: CODEX_OAUTH_REDIRECT_URI,
              code_verifier: verifier,
            }).toString(),
          })
          const data: any = await response.json().catch(() => null)
          if (!response.ok || !data?.access_token || !data?.refresh_token || !data?.id_token) {
            throw new Error(`OAuth 令牌交换失败（HTTP ${response.status}）`)
          }
          const expiresAt = Number(data.expires_in) > 0
            ? new Date(Date.now() + Number(data.expires_in) * 1000).toISOString()
            : undefined
          finish(undefined, {
            accessToken: String(data.access_token),
            refreshToken: String(data.refresh_token),
            idToken: String(data.id_token || ''),
            expiresAt,
          })
        } catch (error) {
          finish(error instanceof Error ? error : new Error('OAuth 令牌交换失败'))
        }
      })()
    }
    win.webContents.on('will-redirect', handleNavigation)
    win.webContents.on('will-navigate', handleNavigation)
    win.on('closed', () => {
      if (!settled) finish(new Error('已取消 OAuth 授权'))
    })
    void win.loadURL(authorizeUrl.toString()).catch((error) => finish(error))
  })
}

/** 按配置选择登录 provider；缺省或非 local 一律走第三方（向后兼容）。 */
function createLoginProvider(config?: LoginProviderConfig): LoginProvider {
  if (config?.method === 'local') {
    return new LocalLoginProvider(
      config.proxy || '',
      Math.min(24, Math.max(1, config.concurrency || 12)),
      Math.min(12, Math.max(1, config.openaiConcurrency || 3)),
    )
  }
  return new ThirdPartyLoginProvider(normalizeProxyAddress(config?.proxy))
}

async function fetchAccountSnapshotsBatch(
  accounts: LoginAccountInput[],
  taskId: string,
  _infoConcurrency: number,
  provider: LoginProvider,
  _proxy?: string
) {
  const startedAt = Date.now()
  const loginResults = await provider.reloginBatch(accounts, taskId)
  const results: Array<{
    email: string
    success: boolean
    snapshot?: ReturnType<typeof buildRechargeSnapshot>
    error?: string
    profilePending?: boolean
  }> = accounts.map((account) => ({
    email: account.email,
    success: false,
    error: loginResults.errors.get(account.email) || '批量接口未返回该账户结果',
  }))

  accounts.forEach((account, index) => {
    const credentials = loginResults.credentials.get(account.email)
    if (!credentials) return
    const accountInfo = fallbackAccountInfo(credentials, {}, '账户资料正在后台补齐')
    results[index] = {
      email: account.email,
      success: true,
      snapshot: buildRechargeSnapshot(credentials, accountInfo),
      profilePending: true,
    }
  })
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

async function reloginBatch(accounts: Array<{ email: string; password: string }>, taskId?: string, rawProxy?: string) {
  const config = await readThirdPartyLoginConfig()
  if (!config.apiKey) throw new Error('第三方登录尚未配置 API Key，请前往设置完成配置')
  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 240_000)
  let response: Response
  try {
    response = await fetchWithOptionalProxy(config.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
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
    }, rawProxy)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new Error(isImportTaskCanceled(taskId) ? '导入任务已取消' : '批量登录服务请求超时')
    }
    throw new Error(networkErrorMessage(error, '批量登录服务连接失败'))
  } finally {
    clearTimeout(timeout)
    release()
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('第三方登录 API Key 无效或已失效，请前往设置重新配置')
    if (response.status === 429) throw new Error('第三方登录服务请求过于频繁，请稍后重试或降低并发数')
    throw new Error(`批量登录服务返回 HTTP ${response.status}`)
  }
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
      accessTokenExpiresAt: epochToIso(parseJwtPayload(accessToken).exp),
      lastRefreshedAt: new Date().toISOString(),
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

async function relogin(email: string, password: string, taskId?: string, rawProxy?: string) {
  const normalizedEmail = String(email || '').trim().toLowerCase()
  if (!normalizedEmail || !password) throw new Error('邮箱和密码不能为空')
  const config = await readThirdPartyLoginConfig()
  if (!config.apiKey) throw new Error('第三方登录尚未配置 API Key，请前往设置完成配置')

  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 60_000)
  let response: Response
  try {
    response = await fetchWithOptionalProxy(config.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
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
    }, rawProxy)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      throw new Error(isImportTaskCanceled(taskId) ? '导入任务已取消' : '登录服务请求超时')
    }
    throw new Error(networkErrorMessage(error, '登录服务连接失败'))
  } finally {
    clearTimeout(timeout)
    release()
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('第三方登录 API Key 无效或已失效，请前往设置重新配置')
    if (response.status === 429) throw new Error('第三方登录服务请求过于频繁，请稍后重试')
    throw new Error(`登录服务返回 HTTP ${response.status}`)
  }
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
    accessTokenExpiresAt: epochToIso(parseJwtPayload(accessToken).exp),
    lastRefreshedAt: new Date().toISOString(),
    refreshCookie: refreshCookie || '',
    apiKey: apiKey || '',
    billingInfo: {
      chargedCredits: toOptionalNumber(payload?.data?.chargedCredits),
      creditsBalance: toOptionalNumber(payload?.data?.creditsBalance),
      unitPrice: toOptionalNumber(payload?.data?.unitPrice),
    },
  }
}

async function queryAccountInfo(accessToken: string, taskId?: string, proxy?: string) {
  const payload = parseJwtPayload(accessToken)
  const profile = asRecord(payload['https://api.openai.com/profile'])
  const auth = asRecord(payload['https://api.openai.com/auth'])
  const warnings: string[] = []
  const requestSession = await getProxySession(proxy)

  const [meResult, accountsResult] = await Promise.all([
    fetchJson('https://chatgpt.com/backend-api/me', accessToken, taskId, requestSession),
    fetchJson('https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27', accessToken, taskId, requestSession),
  ])

  if (!meResult.ok) warnings.push(`基础信息接口：${meResult.error}`)
  if (!accountsResult.ok) warnings.push(`套餐信息接口：${accountsResult.error}`)

  const meData = asRecord(meResult.data)
  const accountsData = asRecord(accountsResult.data)
  if (accountsResult.status === 401 || accountsResult.status === 403) {
    throw new Error(`Session Token 已失效或无权读取套餐信息（HTTP ${accountsResult.status}）`)
  }
  const preferredAccountId = String(auth.chatgpt_account_id || meData.account_id || '')
  const resolvedPlan = resolveAccountPlan(accountsData, preferredAccountId, auth.chatgpt_plan_type)

  return {
    email: String(profile.email || meData.email || ''),
    name: String(meData.name || profile.name || ''),
    userId: String(auth.chatgpt_user_id || meData.id || ''),
    accountId: resolvedPlan.accountId || preferredAccountId,
    planType: resolvedPlan.planType,
    planTypeSource: resolvedPlan.source,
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

/**
 * Read the Codex usage windows for one account. This is the same WHAM endpoint
 * used by the Codex client; it is intentionally separate from the ChatGPT
 * profile endpoints because it requires the Codex OAuth access token.
 */
async function queryCodexUsage(accessToken: string, accountId: string, proxy?: string) {
  const requestSession = await getProxySession(proxy)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20_000)
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      Origin: 'https://chatgpt.com',
      Referer: 'https://chatgpt.com/',
      'User-Agent': 'Codex Desktop/26.707.31428 (win32; x64)',
      originator: 'Codex Desktop',
      'x-client-request-id': `req_${randomUUID()}`,
    }
    if (accountId) headers['ChatGPT-Account-Id'] = accountId
    const request = (url: string) => requestSession
      ? fetchWithSession(requestSession, url, { headers, signal: controller.signal })
      : net.fetch(url, { headers, signal: controller.signal })
    let response = await request('https://chatgpt.com/backend-api/wham/usage')
    // Keep a compatibility fallback for clients/regions that expose the
    // Codex usage route under the older endpoint name.
    if (response.status === 404 || response.status === 405) {
      response = await request('https://chatgpt.com/backend-api/codex/usage')
    }
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new Error(`Codex Access Token 已失效（HTTP ${response.status}），请先补全 OAuth`)
      if (response.status === 429) throw new Error('Codex 额度接口请求过于频繁，请稍后刷新')
      throw new Error(`Codex 额度接口返回 HTTP ${response.status}`)
    }
    return normalizeCodexUsage(payload)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('查询 Codex 额度超时，请检查代理或网络')
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

/** Consume one banked Codex reset. This is only called after an explicit user action. */
async function consumeCodexResetCredit(accessToken: string, accountId: string, creditId: string, proxy?: string) {
  const requestSession = await getProxySession(proxy)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20_000)
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Origin: 'https://chatgpt.com',
      Referer: 'https://chatgpt.com/',
      'User-Agent': 'Codex Desktop/26.707.31428 (win32; x64)',
      originator: 'Codex Desktop',
      'x-client-request-id': `req_${randomUUID()}`,
    }
    if (accountId) headers['ChatGPT-Account-Id'] = accountId
    const body = JSON.stringify(buildCodexResetConsumePayload(randomUUID(), creditId))
    const request = (url: string) => requestSession
      ? fetchWithSession(requestSession, url, { method: 'POST', headers, body, signal: controller.signal })
      : net.fetch(url, { method: 'POST', headers, body, signal: controller.signal })
    let response = await request('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume')
    if (response.status === 404 || response.status === 405) {
      response = await request('https://chatgpt.com/backend-api/codex/rate-limit-reset-credits/consume')
    }
    const payload = asRecord(await response.json().catch(() => ({})))
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new Error(`Codex 重置接口拒绝请求（HTTP ${response.status}），请先刷新 OAuth 凭证`)
      if (response.status === 409) throw new Error('该重置次数已被使用或账户当前没有可重置的额度')
      if (response.status === 429) throw new Error('重置接口请求过于频繁，请稍后再试')
      const detail = String(payload.error || payload.message || '').trim()
      throw new Error(detail || `Codex 重置接口返回 HTTP ${response.status}`)
    }
    const code = String(payload.code || '').trim().toLowerCase()
    if (code && !['reset', 'success', 'ok'].includes(code)) {
      if (code === 'nocredit' || code === 'no_credit' || code === 'rate_limit_reset_ineligible') {
        throw new Error('账户当前没有可用的 Codex 重置次数')
      }
      throw new Error(String(payload.message || payload.error || `Codex 重置接口返回 ${code}`).trim())
    }
    return normalizeCodexResetConsumeResponse(payload)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('使用 Codex 重置次数超时，请检查代理或网络')
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

function normalizeCodexUsage(payload: unknown) {
  const root = asRecord(payload)
  const rateLimit = asRecord(root.rate_limit || root.rateLimit || root.rateLimits)
  const primary = asRecord(
    rateLimit.primary_window || rateLimit.primaryWindow || rateLimit.primary || root.five_hour || root.fiveHour,
  )
  const secondary = asRecord(
    rateLimit.secondary_window || rateLimit.secondaryWindow || rateLimit.secondary || root.seven_day || root.sevenDay || root.weekly,
  )
  const resetCredits = normalizeCodexResetCredits(
    root.rate_limit_reset_credits ?? root.rateLimitResetCredits ?? rateLimit.rate_limit_reset_credits ?? rateLimit.rateLimitResetCredits,
  )
  if (!Object.keys(primary).length && !Object.keys(secondary).length && !resetCredits) {
    throw new Error('Codex 额度接口未返回 5 小时或 7 天额度窗口')
  }
  const planType = String(root.plan_type || root.planType || '').trim().toLowerCase() || undefined
  const candidates = [primary, secondary].filter((window) => Object.keys(window).length > 0)
  const fiveHour = candidates.find((window) => isFiveHourWindow(window))
  const sevenDay = candidates.find((window) => isSevenDayWindow(window))
  // Current Pro responses can legitimately contain only one primary window,
  // and that window is the weekly bucket (secondary is null). For payloads
  // without a duration field, use the plan hint before the legacy ordering.
  const counterpart = (window: Record<string, unknown> | undefined) => candidates.find((candidate) => candidate !== window)
  const inferredFiveHour = fiveHour ||
    (sevenDay && counterpart(sevenDay)) ||
    (!sevenDay && planType !== 'pro' ? primary : undefined)
  const inferredSevenDay = sevenDay ||
    (fiveHour && counterpart(fiveHour)) ||
    (planType === 'pro' && candidates.length === 1 ? primary : undefined) ||
    (candidates.length > 1 ? secondary : undefined)
  return {
    fiveHour: inferredFiveHour ? normalizeCodexUsageWindow(inferredFiveHour) : undefined,
    sevenDay: inferredSevenDay ? normalizeCodexUsageWindow(inferredSevenDay) : undefined,
    resetCredits,
    planType,
    fetchedAt: new Date().toISOString(),
  }
}

function isFiveHourWindow(window: Record<string, unknown>) {
  const duration = windowDurationMins(window)
  return duration !== undefined && duration > 0 && duration <= 6 * 60
}

function isSevenDayWindow(window: Record<string, unknown>) {
  const duration = windowDurationMins(window)
  return duration !== undefined && duration >= 6 * 24 * 60
}

function normalizeCodexUsageWindow(window: Record<string, unknown>) {
  const usedPercent = percentValue(window.used_percent ?? window.usedPercent ?? window.utilization ?? window.utilization_percent)
  const suppliedRemaining = percentValue(window.remaining_percent ?? window.remainingPercent ?? window.remaining)
  const remainingPercent = suppliedRemaining ?? (usedPercent === undefined ? undefined : Math.max(0, Math.min(100, 100 - usedPercent)))
  return {
    usedPercent,
    remainingPercent,
    windowDurationMins: windowDurationMins(window),
    resetAt: normalizeResetAt(window.reset_at ?? window.resetAt ?? window.resets_at ?? window.resetsAt),
    resetAfterSeconds: numericValue(window.reset_after_seconds ?? window.resetAfterSeconds),
  }
}

function windowDurationMins(window: Record<string, unknown>) {
  const minutes = numericValue(window.window_duration_mins ?? window.windowDurationMins)
  if (minutes !== undefined) return minutes
  const seconds = numericValue(window.limit_window_seconds ?? window.limitWindowSeconds)
  return seconds === undefined ? undefined : seconds / 60
}

function numericValue(value: unknown) {
  if (value === null || value === undefined || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function percentValue(value: unknown) {
  const number = numericValue(value)
  return number === undefined ? undefined : Math.max(0, Math.min(100, number))
}

function normalizeResetAt(value: unknown) {
  if (value === null || value === undefined || value === '') return undefined
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value))) {
    const epoch = Number(value)
    const millis = epoch < 10_000_000_000 ? epoch * 1_000 : epoch
    const date = new Date(millis)
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
  }
  const date = new Date(String(value))
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

async function fetchJson(url: string, accessToken: string, taskId?: string, requestSession?: Session) {
  const { controller, release } = createTaskController(taskId)
  const timeout = setTimeout(() => controller.abort(), 25_000)
  try {
    const init: RequestInit = {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        Origin: 'https://chatgpt.com',
        Referer: 'https://chatgpt.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      },
      signal: controller.signal,
    }
    const response = await (requestSession ? fetchWithSession(requestSession, url, init) : net.fetch(url, init))
    if (!response.ok) return { ok: false, status: response.status, error: `HTTP ${response.status}`, data: {} }
    return { ok: true, status: response.status, data: await response.json(), error: '' }
  } catch (error) {
    const message = (error as Error)?.name === 'AbortError'
      ? '请求超时'
      : networkErrorMessage(error, 'ChatGPT 接口连接失败')
    return { ok: false, status: 0, error: message, data: {} }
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

async function readLegacyAccounts(): Promise<unknown[]> {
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

interface RechargeConfig {
  baseUrl: string
  apiKey: string
}

async function readThirdPartyLoginConfig(): Promise<ThirdPartyLoginConfig> {
  const stored = await accountRepository.getSetting<ThirdPartyLoginConfig>('third_party_login_config')
  if (stored) {
    return {
      endpoint: normalizeThirdPartyLoginEndpoint(String(stored.endpoint || ENV_RELOGIN_ENDPOINT)),
      apiKey: String(stored.apiKey || ''),
    }
  }
  const seeded = {
    endpoint: normalizeThirdPartyLoginEndpoint(ENV_RELOGIN_ENDPOINT),
    apiKey: ENV_RELOGIN_API_KEY,
  }
  await accountRepository.setSetting('third_party_login_config', seeded)
  return seeded
}

async function writeThirdPartyLoginConfig(config: ThirdPartyLoginConfig) {
  await accountRepository.setSetting('third_party_login_config', config)
}

async function testThirdPartyLoginConfig() {
  const config = await readThirdPartyLoginConfig()
  if (!config.apiKey) throw new Error('请先填写并保存第三方登录 API Key')
  const importSettings = await accountRepository.getSetting<{ proxy?: string }>('import_settings')
  const proxy = normalizeProxyAddress(importSettings?.proxy)
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await fetchWithOptionalProxy(config.endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(thirdPartyProbeBody()),
      signal: controller.signal,
    }, proxy)
    const payloadText = await response.text()
    if (looksLikeAuthenticationFailure(response.status, payloadText)) {
      throw new Error('API Key 未通过服务端验证，请检查后重新保存')
    }
    if (response.status >= 500) throw new Error(`服务暂时不可用（HTTP ${response.status}）`)
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      status: response.status,
      detail: response.ok
        ? '接口地址和 API Key 已通过验证'
        : `服务已连接，空测试请求被正常拒绝（HTTP ${response.status}）`,
    }
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('连接超时，请检查接口地址和网络')
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

interface NormalizedRechargeInput {
  accountId: string
  email: string
  chatgptToken: string
  plan: string
  region?: string
  externalOrderId: string
  chargeStrategy: 'protocol' | 'automation' | 'oaics'
  autoRefund?: AutoRefundPolicy
}

async function readRechargeConfig(): Promise<RechargeConfig> {
  const stored = await accountRepository.getSetting<RechargeConfig>('recharge_config')
  if (stored) {
    return {
      baseUrl: normalizeRechargeBaseUrl(String(stored.baseUrl || DEFAULT_RECHARGE_BASE_URL)),
      apiKey: String(stored.apiKey || ''),
    }
  }
  const legacy = await readLegacyRechargeConfig()
  await accountRepository.setSetting('recharge_config', legacy)
  await backupLegacyRechargeConfig()
  return legacy
}

async function readLegacyRechargeConfig(): Promise<RechargeConfig> {
  const dataPath = path.join(app.getPath('userData'), RECHARGE_CONFIG_FILE_NAME)
  try {
    const buffer = await fs.readFile(dataPath)
    if (!buffer.subarray(0, RECHARGE_CONFIG_PREFIX.length).equals(RECHARGE_CONFIG_PREFIX)) {
      throw new Error('充值站点配置格式不正确')
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用')
    const value = asRecord(JSON.parse(safeStorage.decryptString(buffer.subarray(RECHARGE_CONFIG_PREFIX.length))))
    return {
      baseUrl: normalizeRechargeBaseUrl(String(value.baseUrl || DEFAULT_RECHARGE_BASE_URL)),
      apiKey: String(value.apiKey || ''),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { baseUrl: DEFAULT_RECHARGE_BASE_URL, apiKey: '' }
    }
    throw error
  }
}

async function writeRechargeConfig(config: RechargeConfig) {
  await accountRepository.setSetting('recharge_config', config)
}

async function backupLegacyRechargeConfig() {
  const source = path.join(app.getPath('userData'), RECHARGE_CONFIG_FILE_NAME)
  try {
    await fs.access(source)
  } catch {
    return
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${source}.migrated-${stamp}.bak`
  await fs.rename(source, target)
  await fs.chmod(target, 0o444).catch(() => undefined)
}

function normalizeSettingKey(value: unknown) {
  const key = String(value || '').trim()
  if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(key)) throw new Error('设置项名称不正确')
  return key
}

function rechargeConfigView(config: RechargeConfig) {
  const apiKey = config.apiKey
  return {
    baseUrl: config.baseUrl,
    hasApiKey: Boolean(apiKey),
    apiKeyMasked: apiKey ? `${apiKey.slice(0, 12)}••••${apiKey.slice(-4)}` : '',
  }
}

function normalizeRechargeBaseUrl(raw: string) {
  const url = new URL(String(raw || DEFAULT_RECHARGE_BASE_URL).trim())
  if (url.protocol !== 'https:') throw new Error('充值站点必须使用 HTTPS')
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  url.pathname = url.pathname
    .replace(/\/(?:docs|openapi\.json)\/?$/i, '')
    .replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

async function rechargeApiRequest(apiPath: string, init?: RequestInit, expectedSite?: string) {
  const config = await readRechargeConfig()
  if (expectedSite && config.baseUrl !== expectedSite) throw new Error('站点地址已变更，未向新站点提交原任务')
  if (!config.apiKey) throw new Error('请先配置充值站点 API Key')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 30_000)
  try {
    const response = await net.fetch(`${config.baseUrl}${apiPath}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-API-Key': config.apiKey,
        ...(init?.headers || {}),
      },
      signal: controller.signal,
    })
    const text = await response.text()
    let payload: any = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    if (!response.ok) throw new RechargeApiError(parseRechargeApiError(
      response.status,
      payload,
      response.headers.get('retry-after'),
      text,
    ))
    if (payload === null) throw new Error('充值服务返回了无法解析的数据')
    return payload
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('充值服务请求超时')
    if (error instanceof RechargeApiError) throw error
    throw new Error(networkErrorMessage(error, '充值服务连接失败'))
  } finally {
    clearTimeout(timeout)
  }
}

function normalizeRechargeInput(value: unknown): NormalizedRechargeInput {
  const input = asRecord(value)
  const accountId = String(input.accountId || '').trim()
  const email = String(input.email || '').trim().toLowerCase()
  const chatgptToken = String(input.chatgptToken || '')
  const plan = String(input.plan || '').trim()
  const region = String(input.region || '').trim().toUpperCase() || undefined
  const externalOrderId = String(input.externalOrderId || '').trim()
  const chargeStrategy = String(input.chargeStrategy || input.charge_strategy || 'oaics').trim().toLowerCase()
  const rawRefund = asRecord(input.autoRefund || input.auto_refund)
  const autoRefund = Object.keys(rawRefund).length ? {
    delayHours: Number(rawRefund.delayHours ?? rawRefund.delay_hours),
    acknowledgeMigration: (rawRefund.acknowledgeMigration ?? rawRefund.acknowledge_refund_migration) === true,
    acknowledgeWebSubscription: (rawRefund.acknowledgeWebSubscription ?? rawRefund.acknowledge_web_subscription) === true,
  } : undefined
  if (!accountId || !email) throw new Error('账户信息不完整')
  if (chatgptToken.length < 20 || chatgptToken.length > 65_536) throw new Error(`${email} 缺少可用的充值 Token`)
  if (!plan || plan.length > 32) throw new Error('充值套餐不正确')
  if (region && !/^[A-Z]{2}$/.test(region)) throw new Error('充值地区不正确')
  if (chargeStrategy !== 'protocol' && chargeStrategy !== 'automation' && chargeStrategy !== 'oaics') {
    throw new Error('充值模式不正确，仅支持 protocol、automation、oaics')
  }
  if (!externalOrderId || externalOrderId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(externalOrderId)) {
    throw new Error('外部订单号不正确')
  }
  if (autoRefund && (!Number.isFinite(autoRefund.delayHours) || autoRefund.delayHours < 0.25 || autoRefund.delayHours > 720)) {
    throw new Error('自动退款时间需在 0.25 至 720 小时之间')
  }
  return { accountId, email, chatgptToken, plan, region, externalOrderId, chargeStrategy, autoRefund }
}

function normalizeRechargeJobId(value: unknown) {
  const jobId = String(value || '').trim()
  if (!jobId || !/^[A-Za-z0-9._:-]+$/.test(jobId)) throw new Error('充值任务 ID 不正确')
  return jobId
}

function clampInteger(value: unknown, minimum: number, maximum: number, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed)
    ? Math.min(maximum, Math.max(minimum, Math.round(parsed)))
    : fallback
}

async function createRechargeJob(input: NormalizedRechargeInput) {
  const body = JSON.stringify({
    external_order_id: input.externalOrderId,
    chatgpt_token: input.chatgptToken,
    plan: input.plan,
    region: input.region,
    charge_strategy: input.chargeStrategy,
  })
  try {
    return await rechargeApiRequest('/v1/recharge-jobs', { method: 'POST', body })
  } catch (error) {
    // 创建请求可能已被服务端接受但客户端未收到响应。此时必须复用同一外部订单号
    // 查询，不能生成新订单号重复扣款。
    if (error instanceof RechargeApiError && error.status < 500) throw error
    try {
      return await rechargeApiRequest(`/v1/recharge-jobs/by-order/${encodeURIComponent(input.externalOrderId)}`)
    } catch {
      throw error
    }
  }
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++
      results[index] = await worker(values[index], index)
    }
  })
  await Promise.all(runners)
  return results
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

function networkErrorMessage(error: unknown, fallback: string, proxyConfigured = false) {
  const record = asRecord(error)
  const cause = asRecord(record.cause)
  const code = String(record.code || cause.code || '')
  const detail = `${String(record.message || '')} ${String(cause.message || '')} ${code}`

  if (/ERR_NO_SUPPORTED_PROXIES/i.test(detail)) {
    return `${fallback}：代理协议或规则格式不受支持，请检查代理类型、主机和端口`
  }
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
    return proxyConfigured
      ? `${fallback}：代理节点主动中断连接，请检查供应商是否封禁当前出口 IP，或该节点是否支持 HTTPS CONNECT${code ? `（${code}）` : ''}`
      : `${fallback}：连接被远端中断${code ? `（${code}）` : ''}`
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

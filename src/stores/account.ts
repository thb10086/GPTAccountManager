import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import type { AccountMetadata, AccountRecord, AccountSnapshot, ActiveAccountStatus, CredentialSessionResult, ImportProgress, PaymentLinkRecord, RechargeToken } from '../types'
import { useSettingsStore } from './settings'

const LEGACY_STORAGE_KEY = 'gpt_accounts_v1'
const WEB_STORAGE_KEY = 'gpt_accounts_v2'

interface ParsedAccount {
  email: string
  password: string
}

interface AccountStore {
  accounts: AccountRecord[]
  selectedAccountId: string | null
  hydrated: boolean
  importProgress: ImportProgress
  hydrate: () => Promise<void>
  importAccounts: (raw: string, group?: string) => Promise<ImportProgress>
  cancelImport: () => Promise<void>
  saveSessionCredential: (session: CredentialSessionResult, group?: string) => Promise<string>
  refreshAccount: (id: string) => Promise<boolean>
  updateAccountMetadata: (id: string, metadata: AccountMetadata) => Promise<void>
  createPaymentLink: (id: string) => Promise<PaymentLinkRecord>
  archiveAccount: (id: string) => Promise<boolean>
  restoreAccount: (id: string) => Promise<boolean>
  archiveAllAccounts: () => Promise<number>
  removeAccounts: (ids: string[]) => Promise<number>
  removeAccount: (id: string) => Promise<void>
  selectAccount: (id: string | null) => void
}

const emptyProgress: ImportProgress = {
  running: false,
  current: 0,
  total: 0,
  active: 0,
  concurrency: 0,
  retried: 0,
  succeeded: 0,
  skipped: 0,
  failed: 0,
}

let saveQueue = Promise.resolve()
let checkpointTimer: ReturnType<typeof setTimeout> | null = null
let importGeneration = 0
let activeImportTaskId: string | null = null

export const useAccountStore = create<AccountStore>((set, get) => ({
  accounts: [],
  selectedAccountId: null,
  hydrated: false,
  importProgress: emptyProgress,

  hydrate: async () => {
    let accounts: AccountRecord[] = []
    if (window.electronAPI) {
      const result = await window.electronAPI.loadAccounts()
      if (result.success && Array.isArray(result.data)) accounts = result.data
    } else {
      accounts = readWebStorage()
    }

    let migrated = false
    if (accounts.length === 0) {
      accounts = migrateLegacyAccounts()
      migrated = accounts.length > 0
    }
    const normalized = accounts.map(normalizeRecord)
    const ordered = normalizeAccountOrder(normalized)
    const changed = migrated || JSON.stringify(ordered) !== JSON.stringify(accounts)
    accounts = ordered
    set({
      accounts,
      selectedAccountId: accounts.find((account) => account.status !== 'archived')?.id || null,
      hydrated: true,
    })
    if (changed) void persistAccounts(accounts)
  },

  importAccounts: async (raw, requestedGroup = '') => {
    if (get().importProgress.running) return get().importProgress
    const generation = ++importGeneration
    const taskId = `account-import-${globalThis.crypto?.randomUUID?.() || Date.now()}`
    activeImportTaskId = taskId
    const settings = useSettingsStore.getState().importSettings
    const parsed = parseAccountLines(raw)
    const group = requestedGroup.trim()
    const parsedIds = new Set(parsed.map((entry) => entry.email.toLowerCase()))
    const existingById = new Map(get().accounts.map((account) => [account.id, account]))
    const skipped = parsed.filter((entry) => isAccountComplete(existingById.get(entry.email.toLowerCase()) || {}))
    const pending = parsed.filter((entry) => !isAccountComplete(existingById.get(entry.email.toLowerCase()) || {}))
    const concurrency = Math.min(settings.concurrency, Math.ceil(pending.length / settings.batchSize))
    const progress: ImportProgress = {
      ...emptyProgress,
      running: true,
      total: parsed.length,
      current: skipped.length,
      skipped: skipped.length,
      concurrency,
      batchSize: settings.batchSize,
      round: 1,
      totalRounds: settings.retryCount + 1,
      canceled: false,
    }
    set({ importProgress: progress })
    if (parsed.length === 0) {
      const finished = { ...progress, running: false }
      set({ importProgress: finished })
      activeImportTaskId = null
      return finished
    }

    const now = new Date().toISOString()
    set((state) => {
      let accounts = state.accounts.map((account) => {
        const included = parsedIds.has(account.id)
        return included && group && isAccountComplete(account) ? { ...account, group } : account
      })
      const nextSortOrder = accounts.reduce(
        (maximum, account) => Math.max(maximum, Number.isFinite(account.sortOrder) ? account.sortOrder! : -1),
        -1
      ) + 1
      let pendingOrder = 0
      for (const entry of pending) {
        const id = entry.email.toLowerCase()
        const existing = existingById.get(id)
        accounts = upsertRecord(accounts, {
          id,
          email: entry.email,
          password: entry.password,
          sortOrder: existing?.sortOrder ?? nextSortOrder + pendingOrder++,
          group: group || existing?.group || '',
          importedAt: existing?.importedAt || now,
          updatedAt: now,
          status: 'importing',
        })
      }
      return { accounts, selectedAccountId: parsed[0]?.email.toLowerCase() || state.selectedAccountId }
    })
    await persistAccounts(get().accounts)

    if (!window.electronAPI?.fetchAccountSnapshots) {
      for (const entry of pending) markImportFailure(entry.email, '请在 Electron 桌面端中导入账户', set)
      const finished = { ...get().importProgress, running: false, current: parsed.length, failed: pending.length }
      set({ importProgress: finished })
      await flushCheckpoint(get().accounts)
      activeImportTaskId = null
      return finished
    }

    set((state) => ({ importProgress: { ...state.importProgress, mode: 'batch' } }))
    let retryQueue = pending.map((entry) => ({ entry, error: '' }))

    try {
      for (let round = 1; round <= settings.retryCount + 1 && retryQueue.length; round += 1) {
        if (generation !== importGeneration) break
        set((state) => ({ importProgress: { ...state.importProgress, round } }))
        const chunks = chunkItems(retryQueue, settings.batchSize)
        const nextRound: typeof retryQueue = []
        let nextChunk = 0

        const worker = async () => {
          while (generation === importGeneration) {
            const chunk = chunks[nextChunk++]
            if (!chunk) return
            set((state) => ({
              importProgress: {
                ...state.importProgress,
                active: state.importProgress.active + chunk.length,
              },
            }))

            let response: Awaited<ReturnType<NonNullable<typeof window.electronAPI>['fetchAccountSnapshots']>>
            try {
              response = await window.electronAPI!.fetchAccountSnapshots(
                chunk.map(({ entry }) => entry),
                { taskId, infoConcurrency: Math.min(12, Math.max(2, settings.concurrency * 2)) }
              )
            } catch (error) {
              response = { success: false, error: error instanceof Error ? error.message : '批量导入请求失败' }
            }
            if (generation !== importGeneration) return

            const resultByEmail = new Map(
              (response.success && response.data ? response.data.results : [])
                .map((result) => [result.email.toLowerCase(), result] as const)
            )
            for (const item of chunk) {
              const result = resultByEmail.get(item.entry.email.toLowerCase())
              if (result?.success && result.snapshot) {
                applySnapshotToStore(item.entry.email, item.entry.email, item.entry.password, result.snapshot, set)
                set((state) => ({
                  importProgress: {
                    ...state.importProgress,
                    current: state.importProgress.current + 1,
                    succeeded: state.importProgress.succeeded + 1,
                  },
                }))
                continue
              }

              const error = result?.error || response.error || '批量接口未返回该账户结果'
              if (round <= settings.retryCount && isRetryableImportError(error)) {
                nextRound.push({ entry: item.entry, error })
              } else {
                markImportFailure(item.entry.email, error, set)
                set((state) => ({
                  importProgress: {
                    ...state.importProgress,
                    current: state.importProgress.current + 1,
                    failed: state.importProgress.failed + 1,
                  },
                }))
              }
            }
            set((state) => ({
              importProgress: {
                ...state.importProgress,
                active: Math.max(0, state.importProgress.active - chunk.length),
              },
            }))
            scheduleCheckpoint()
          }
        }

        await Promise.all(Array.from({ length: Math.min(settings.concurrency, chunks.length) }, () => worker()))
        if (generation !== importGeneration) break
        retryQueue = nextRound
        if (retryQueue.length) {
          set((state) => ({
            accounts: state.accounts.map((account) =>
              retryQueue.some(({ entry }) => entry.email === account.id)
                ? { ...account, status: 'importing', error: undefined }
                : account
            ),
            importProgress: {
              ...state.importProgress,
              retried: state.importProgress.retried + retryQueue.length,
            },
          }))
          await waitWhileCurrent(round === 1 ? 2_000 : 5_000, generation)
        }
      }

      if (generation !== importGeneration) return get().importProgress
      await flushCheckpoint(get().accounts)
      const finished = { ...get().importProgress, running: false, active: 0 }
      set({ importProgress: finished })
      return finished
    } finally {
      await window.electronAPI.finishAccountFetchTask(taskId).catch(() => undefined)
      if (activeImportTaskId === taskId) activeImportTaskId = null
    }
  },

  cancelImport: async () => {
    if (!get().importProgress.running) return
    const taskId = activeImportTaskId
    importGeneration += 1
    set((state) => ({
      accounts: state.accounts.map((account) => account.status === 'importing'
        ? { ...account, status: 'error', error: '导入已取消，尚未完成', updatedAt: new Date().toISOString() }
        : account
      ),
      importProgress: { ...state.importProgress, running: false, active: 0, canceled: true },
    }))
    if (taskId && window.electronAPI) {
      await window.electronAPI.cancelAccountFetchTask(taskId).catch(() => undefined)
    }
    await flushCheckpoint(get().accounts)
  },

  saveSessionCredential: async (session, requestedGroup = '') => {
    const claims = parseJwtPayload(session.accessToken)
    const email = String(session.user.email || '').trim().toLowerCase()
    const accountId = String(session.account.id || '')
    const id = email || accountId || `session-${Date.now()}`
    const now = new Date().toISOString()
    const expires = session.expires || epochToIso(claims.exp)
    const existing = get().accounts.find((account) => account.id === id)
    const nextSortOrder = get().accounts.reduce((maximum, account) => Math.max(maximum, account.sortOrder ?? -1), -1) + 1
    const accountInfo = {
      email,
      name: session.user.name || '',
      userId: session.user.id || String(claims.sub || ''),
      accountId,
      planType: session.account.planType || 'free',
      emailVerified: true,
      sessionId: String(claims.session_id || ''),
      issuedAt: epochToIso(claims.iat),
      expiresAt: expires,
      fetchedAt: now,
      warnings: session.warnings || [],
    }
    const credentials = {
      email,
      accessToken: session.accessToken,
      refreshCookie: session.sessionToken,
      apiKey: existing?.credentials?.apiKey || '',
    }
    const record: AccountRecord = {
      ...existing,
      id,
      email: email || existing?.email || accountId,
      password: existing?.password || '',
      sortOrder: existing?.sortOrder ?? nextSortOrder,
      group: requestedGroup.trim() || existing?.group || '',
      importedAt: existing?.importedAt || now,
      updatedAt: now,
      credentials,
      accountInfo,
      rechargeToken: {
        user: {
          id: accountInfo.userId,
          name: accountInfo.name,
          email: accountInfo.email,
          image: null,
          picture: null,
          idp: String(claims.idp || 'auth0'),
          iat: typeof claims.iat === 'number' ? claims.iat : undefined,
          mfa: false,
        },
        expires,
        accessToken: session.accessToken,
        authProvider: String(claims.idp || 'auth0'),
        sessionToken: session.sessionToken,
        account: {
          id: accountId,
          planType: accountInfo.planType,
          structure: 'personal',
          workspaceType: 'personal',
        },
      },
      status: isExpired(expires) ? 'expired' : 'ready',
      error: undefined,
    }
    const accounts = upsertRecord(get().accounts, record)
    set({ accounts, selectedAccountId: id })
    await persistAccounts(accounts)
    return id
  },

  refreshAccount: async (id): Promise<boolean> => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account?.password || account.status === 'archived') return false
    set((state) => ({
      accounts: state.accounts.map((item) =>
        item.id === id ? { ...item, status: 'importing', error: undefined } : item
      ),
    }))
    return fetchAndStoreSnapshot(id, account.email, account.password, set, get)
  },

  updateAccountMetadata: async (id, metadata) => {
    set((state) => ({
      accounts: state.accounts.map((account) =>
        account.id === id
          ? {
              ...account,
              displayName: metadata.displayName.trim(),
              group: metadata.group.trim(),
              note: metadata.note.trim(),
              password: metadata.password?.trim() || account.password,
            }
          : account
      ),
    }))
    await persistAccounts(get().accounts)
  },

  createPaymentLink: async (id) => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account) throw new Error('未找到当前账户')
    if (account.status === 'archived') throw new Error('请先恢复归档账户，再生成支付链接')
    if (!account.credentials?.accessToken) throw new Error('当前账户没有可用的 Access Token')
    if (!window.electronAPI) throw new Error('请在 Electron 桌面端中生成支付链接')
    const result = await window.electronAPI.createPhilippinesPaymentLink(
      account.credentials.accessToken
    )
    if (!result.success || !result.data) throw new Error(result.error || '支付链接生成失败')
    const paymentLink = result.data
    set((state) => ({
      accounts: state.accounts.map((item) =>
        item.id === id
          ? { ...item, paymentLinks: [paymentLink, ...(item.paymentLinks || [])].slice(0, 10) }
          : item
      ),
    }))
    await persistAccounts(get().accounts)
    return paymentLink
  },

  archiveAccount: async (id) => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account || account.status === 'archived' || account.status === 'importing') return false
    const now = new Date().toISOString()
    const accounts = get().accounts.map((item) => item.id === id
      ? {
          ...item,
          status: 'archived' as const,
          statusBeforeArchive: normalizeActiveStatus(item.status) || 'idle',
          archivedAt: now,
          updatedAt: now,
        }
      : item
    )
    const nextSelected = get().selectedAccountId === id
      ? accounts.find((item) => item.status !== 'archived')?.id || null
      : get().selectedAccountId
    set({ accounts, selectedAccountId: nextSelected })
    await persistAccounts(accounts)
    return true
  },

  restoreAccount: async (id) => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account || account.status !== 'archived') return false
    const now = new Date().toISOString()
    const accounts = get().accounts.map((item) => item.id === id
      ? {
          ...item,
          status: getRestoredStatus(item),
          statusBeforeArchive: undefined,
          archivedAt: undefined,
          updatedAt: now,
        }
      : item
    )
    set({ accounts, selectedAccountId: id })
    await persistAccounts(accounts)
    return true
  },

  archiveAllAccounts: async () => {
    const now = new Date().toISOString()
    const archivable = get().accounts.filter((item) => item.status !== 'archived' && item.status !== 'importing')
    if (!archivable.length) return 0
    const ids = new Set(archivable.map((item) => item.id))
    const accounts = get().accounts.map((item) => ids.has(item.id)
      ? {
          ...item,
          status: 'archived' as const,
          statusBeforeArchive: normalizeActiveStatus(item.status) || 'idle',
          archivedAt: now,
          updatedAt: now,
        }
      : item
    )
    set({ accounts, selectedAccountId: null })
    await persistAccounts(accounts)
    return archivable.length
  },

  removeAccounts: async (ids) => {
    const targetIds = new Set(ids.filter(Boolean))
    const current = get().accounts
    const existingIds = [...targetIds].filter((id) => current.some((account) => account.id === id))
    if (!existingIds.length) return 0
    const existingSet = new Set(existingIds)
    const remaining = current.filter((account) => !existingSet.has(account.id))
    const selectedId = get().selectedAccountId
    const selectedAccount = current.find((account) => account.id === selectedId)
    const selectedWasRemoved = Boolean(selectedId && existingSet.has(selectedId))
    const nextSelected = selectedWasRemoved
      ? selectedAccount?.status === 'archived'
        ? remaining.find((account) => account.status === 'archived')?.id || null
        : remaining.find((account) => account.status !== 'archived')?.id || null
      : selectedId
    set({ accounts: remaining, selectedAccountId: nextSelected })
    await persistAccounts(remaining)
    if (window.electronAPI) {
      await Promise.allSettled(existingIds.map((id) => window.electronAPI!.clearBrowserProfile(id)))
    }
    return existingIds.length
  },

  removeAccount: async (id) => {
    await get().removeAccounts([id])
  },

  selectAccount: (id) => set({ selectedAccountId: id }),
}))

function chunkItems<T>(items: T[], size: number) {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

function markImportFailure(
  id: string,
  error: string,
  set: StoreApi<AccountStore>['setState']
) {
  set((state) => ({
    accounts: state.accounts.map((account) => account.id === id
      ? {
          ...account,
          status: 'error',
          error,
          updatedAt: new Date().toISOString(),
        }
      : account
    ),
  }))
}

async function waitWhileCurrent(milliseconds: number, generation: number) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline && generation === importGeneration) {
    await wait(Math.min(100, deadline - Date.now()))
  }
}

async function fetchAndStoreSnapshot(
  id: string,
  email: string,
  password: string,
  set: StoreApi<AccountStore>['setState'],
  get: StoreApi<AccountStore>['getState'],
  persist = true
) {
  if (!window.electronAPI) {
    set((state) => ({
      accounts: state.accounts.map((item) =>
        item.id === id
          ? { ...item, status: 'error', error: '请在 Electron 桌面端中导入账户' }
          : item
      ),
    }))
    if (persist) await persistAccounts(get().accounts)
    return false
  }

  try {
    const result = await window.electronAPI.fetchAccountSnapshot(email, password)
    if (!result.success || !result.data) throw new Error(result.error || '接口未返回账户数据')
    applySnapshotToStore(id, email, password, result.data, set)
    if (persist) await persistAccounts(get().accounts)
    return true
  } catch (error) {
    set((state) => ({
      accounts: state.accounts.map((item) =>
        item.id === id
          ? {
              ...item,
              status: 'error',
              error: error instanceof Error ? error.message : '导入失败',
              updatedAt: new Date().toISOString(),
            }
          : item
      ),
    }))
    if (persist) await persistAccounts(get().accounts)
    return false
  }
}

function applySnapshotToStore(
  id: string,
  email: string,
  password: string,
  value: AccountSnapshot,
  set: StoreApi<AccountStore>['setState']
) {
  const snapshot = normalizeSnapshot(value, email)
  const now = new Date().toISOString()
  set((state) => ({
    accounts: state.accounts.map((item) =>
      item.id === id
        ? {
            ...item,
            email: snapshot.accountInfo.email || email,
            password,
            credentials: snapshot.credentials,
            accountInfo: snapshot.accountInfo,
            rechargeToken: snapshot.rechargeToken,
            updatedAt: now,
            status: item.status === 'archived'
              ? 'archived'
              : (isExpired(snapshot.accountInfo.expiresAt) ? 'expired' : 'ready'),
            error: undefined,
          }
        : item
    ),
  }))
}

async function fetchSnapshotWithRetry(
  id: string,
  email: string,
  password: string,
  set: StoreApi<AccountStore>['setState'],
  get: StoreApi<AccountStore>['getState']
) {
  const retryDelays = [0, 2_000, 5_000, 10_000]
  const maxAttempts = retryDelays.length
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) {
      set((state) => ({
        accounts: state.accounts.map((item) =>
          item.id === id ? { ...item, status: 'importing', error: undefined } : item
        ),
        importProgress: {
          ...state.importProgress,
          retried: state.importProgress.retried + 1,
        },
      }))
      await wait(retryDelays[attempt - 1])
    }

    const success = await fetchAndStoreSnapshot(id, email, password, set, get, false)
    if (success) return true
    const error = get().accounts.find((item) => item.id === id)?.error || ''
    if (!isRetryableImportError(error) || attempt === maxAttempts) return false
  }
  return false
}

function isRetryableImportError(message: string) {
  return /超时|内部错误|网络|暂时|繁忙|连接失败|连接被远端中断|ERR_CONNECTION_|ECONNRESET|未返回\s*Access Token|HTTP\s*(?:429|5\d\d)|fetch/i.test(message)
}

function wait(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

function normalizeSnapshot(snapshot: AccountSnapshot, fallbackEmail: string): AccountSnapshot {
  const email = snapshot.accountInfo.email || snapshot.credentials.email || fallbackEmail
  return {
    ...snapshot,
    credentials: { ...snapshot.credentials, email },
    accountInfo: { ...snapshot.accountInfo, email },
    rechargeToken: {
      ...snapshot.rechargeToken,
      user: { ...snapshot.rechargeToken.user, email },
    },
  }
}

function parseAccountLines(raw: string): ParsedAccount[] {
  const unique = new Map<string, ParsedAccount>()
  for (const original of raw.split(/\r?\n/)) {
    const line = original.trim()
    if (!line) continue
    const delimiter = line.includes('----') ? '----' : line.includes('\t') ? '\t' : ''
    if (!delimiter) continue
    const index = line.indexOf(delimiter)
    const email = line.slice(0, index).trim().toLowerCase()
    const password = line.slice(index + delimiter.length).trim()
    if (!/^\S+@\S+\.\S+$/.test(email) || !password) continue
    unique.set(email, { email, password })
  }
  return [...unique.values()]
}

function upsertRecord(accounts: AccountRecord[], record: AccountRecord) {
  const index = accounts.findIndex((item) => item.id === record.id)
  if (index === -1) return [...accounts, record]
  return accounts.map((item) => (item.id === record.id ? { ...item, ...record } : item))
}

function normalizeAccountOrder(accounts: AccountRecord[]) {
  const hasStableOrder = accounts.every((account) => Number.isFinite(account.sortOrder))
  if (!hasStableOrder) {
    // Older releases inserted every pasted account at index 0, reversing a batch.
    // Reverse it once and persist a marker so subsequent starts keep the fixed order.
    return accounts.slice().reverse().map((account, sortOrder) => ({ ...account, sortOrder }))
  }
  return accounts.slice().sort((a, b) => a.sortOrder! - b.sortOrder!)
}

function normalizeRecord(record: AccountRecord): AccountRecord {
  const now = new Date().toISOString()
  const expiresAt = record.accountInfo?.expiresAt || record.rechargeToken?.expires || ''
  const rechargeToken = record.credentials?.accessToken && record.accountInfo &&
    (!record.rechargeToken?.accessToken || !record.rechargeToken?.sessionToken)
    ? buildRechargeTokenFromRecord(record)
    : record.rechargeToken
  let status = record.status
  if (status !== 'archived' && record.credentials?.accessToken) {
    status = isAccountComplete({ ...record, rechargeToken })
      ? (isExpired(expiresAt) ? 'expired' : 'ready')
      : 'error'
  }
  if (status === 'importing') status = 'error'
  return {
    ...record,
    id: record.id || record.email.toLowerCase(),
    displayName: record.displayName || '',
    group: record.group || '',
    note: record.note || '',
    paymentLinks: Array.isArray(record.paymentLinks) ? record.paymentLinks : [],
    importedAt: record.importedAt || record.updatedAt || now,
    updatedAt: record.updatedAt || record.importedAt || now,
    rechargeToken,
    status,
    archivedAt: status === 'archived' ? record.archivedAt || record.updatedAt || now : undefined,
    statusBeforeArchive: status === 'archived' ? normalizeActiveStatus(record.statusBeforeArchive) : undefined,
    error: status === 'error'
      ? record.error || (record.credentials?.accessToken ? '历史缓存不完整，请重新获取' : '上次导入未完成，请重试')
      : undefined,
  }
}

function getRestoredStatus(record: AccountRecord): ActiveAccountStatus {
  const previous = normalizeActiveStatus(record.statusBeforeArchive)
  if (previous && previous !== 'importing') {
    return previous === 'ready' && isExpired(record.accountInfo?.expiresAt || record.rechargeToken?.expires || '')
      ? 'expired'
      : previous
  }
  if (record.credentials?.accessToken) {
    return isAccountComplete(record)
      ? (isExpired(record.accountInfo?.expiresAt || record.rechargeToken?.expires || '') ? 'expired' : 'ready')
      : 'error'
  }
  return 'idle'
}

function normalizeActiveStatus(status: unknown): ActiveAccountStatus | undefined {
  return status === 'idle' || status === 'importing' || status === 'ready' || status === 'expired' || status === 'error'
    ? status
    : undefined
}

function isAccountComplete(record: Partial<AccountRecord>) {
  return Boolean(
    record.credentials?.accessToken &&
    record.credentials?.refreshCookie &&
    record.accountInfo &&
    record.rechargeToken?.accessToken &&
    record.rechargeToken?.sessionToken
  )
}

function buildRechargeTokenFromRecord(record: AccountRecord): RechargeToken | undefined {
  const credentials = record.credentials
  const info = record.accountInfo
  if (!credentials?.accessToken || !info) return undefined
  const claims = parseJwtPayload(credentials.accessToken)
  const authProvider = String(claims.idp || 'auth0')
  return {
    user: {
      id: info.userId || '',
      name: info.name || '',
      email: info.email || credentials.email || record.email,
      image: null,
      picture: null,
      idp: authProvider,
      iat: typeof claims.iat === 'number' ? claims.iat : undefined,
      mfa: Boolean((info.meData as Record<string, unknown> | undefined)?.mfa),
    },
    expires: info.expiresAt || '',
    accessToken: credentials.accessToken,
    authProvider,
    sessionToken: credentials.refreshCookie || '',
    account: {
      id: info.accountId || '',
      planType: info.planType || 'free',
      structure: 'personal',
      workspaceType: 'personal',
    },
  }
}

function parseJwtPayload(token: string): Record<string, unknown> {
  try {
    const part = token.split('.')[1]
    if (!part) return {}
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return {}
  }
}

function isExpired(iso: string) {
  if (!iso) return false
  const timestamp = Date.parse(iso)
  return Number.isFinite(timestamp) && timestamp <= Date.now()
}

function epochToIso(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : ''
}

async function persistAccounts(accounts: AccountRecord[]) {
  saveQueue = saveQueue.then(async () => {
    if (window.electronAPI) {
      const result = await window.electronAPI.saveAccounts(accounts)
      if (!result.success) throw new Error(result.error || '保存失败')
    } else {
      localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(accounts))
    }
  }).catch((error) => {
    console.error('Failed to persist accounts', error)
  })
  await saveQueue
}

function scheduleCheckpoint() {
  if (checkpointTimer) return
  checkpointTimer = setTimeout(() => {
    checkpointTimer = null
    void persistAccounts(useAccountStore.getState().accounts)
  }, 500)
}

async function flushCheckpoint(accounts: AccountRecord[]) {
  if (checkpointTimer) clearTimeout(checkpointTimer)
  checkpointTimer = null
  await persistAccounts(accounts)
}

function readWebStorage(): AccountRecord[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(WEB_STORAGE_KEY) || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function migrateLegacyAccounts(): AccountRecord[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) || '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.map((item: any) => ({
      ...item,
      rechargeToken: item.rechargeToken || item.sessionToken,
      importedAt: item.importedAt || item.lastLoginAt || new Date().toISOString(),
      updatedAt: item.updatedAt || item.lastLoginAt || new Date().toISOString(),
      status: item.credentials?.accessToken ? 'ready' : item.status === 'error' ? 'error' : 'idle',
    }))
  } catch {
    return []
  }
}

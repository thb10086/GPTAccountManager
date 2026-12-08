import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import type { AccountCredentials, AccountImportProgressItem, AccountInfo, AccountMetadata, AccountRecord, AccountSnapshot, ActiveAccountStatus, ArchiveMetadata, CodexUsage, CredentialSessionResult, ImportProgress, LoginProviderConfig, PartnerRechargeJob, PaymentLinkOptions, PaymentLinkRecord, RechargeToken, SingleFetchExtra, TokenImportProgressItem } from '../types'
import { useSettingsStore } from './settings'
import { parseAccountTextAsync } from '../lib/account-parser-async'
import { parseProxyPool } from '../lib/proxy'
import { summarizeTokenImport } from '../lib/token-import'
import {
  DEFAULT_ACCESS_TOKEN_MIN_VALIDITY_MS,
  isAccessTokenFresh,
  parseJwtPayload,
  tokenExpiresAt,
} from '../lib/token-lifecycle'
import { completeOAuthWithoutBrowser } from '../lib/oauth-completion'

const LEGACY_STORAGE_KEY = 'gpt_accounts_v1'
const WEB_STORAGE_KEY = 'gpt_accounts_v2'

interface AccountStore {
  accounts: AccountRecord[]
  selectedAccountId: string | null
  hydrated: boolean
  importProgress: ImportProgress
  hydrate: () => Promise<void>
  importAccounts: (raw: string, group?: string, includeOAuth?: boolean) => Promise<ImportProgress>
  importCodexRefreshTokens: (raw: string, group?: string) => Promise<ImportProgress>
  importTokens: (raw: string, group?: string) => Promise<ImportProgress>
  cancelImport: () => Promise<void>
  saveSessionCredential: (session: CredentialSessionResult, group?: string) => Promise<string>
  completeOAuthCredentials: (id: string, taskId?: string) => Promise<boolean>
  prepareOAuthAfterRecharge: (id: string) => Promise<'ready' | 'pending' | 'unavailable'>
  ensureFreshAccessToken: (id: string, minValidityMs?: number, force?: boolean) => Promise<string>
  refreshAccount: (id: string) => Promise<boolean>
  refreshCodexUsage: (id: string) => Promise<boolean>
  consumeCodexResetCredit: (id: string, creditId?: string) => Promise<boolean>
  updateAccountMetadata: (id: string, metadata: AccountMetadata) => Promise<void>
  updateAccountGroup: (ids: string[], group: string) => Promise<number>
  createPaymentLink: (id: string, options?: PaymentLinkOptions) => Promise<PaymentLinkRecord>
  archiveAccount: (id: string, metadata?: ArchiveMetadata) => Promise<boolean>
  archiveAccounts: (ids: string[], metadata?: ArchiveMetadata) => Promise<number>
  restoreAccount: (id: string) => Promise<boolean>
  restoreAccounts: (ids: string[]) => Promise<number>
  archiveAllAccounts: (metadata?: ArchiveMetadata) => Promise<number>
  removeAccounts: (ids: string[]) => Promise<number>
  removeAccount: (id: string) => Promise<void>
  upsertRechargeJob: (id: string, job: PartnerRechargeJob) => Promise<void>
  updateAccountInfo: (id: string, info: AccountInfo, credentials?: AccountCredentials) => Promise<void>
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
const MAX_VISIBLE_IMPORT_ITEMS = 500
const LOCAL_ROLLING_JOB_CAPACITY = 10_000
const PENDING_IMPORT_CHECKPOINT_KEY = 'pending_account_import_v1'

type PendingImportCheckpoint = {
  raw: string
  group: string
  includeOAuth: boolean
  createdAt: string
}

type ImportedSnapshotUpdate = {
  id: string
  email: string
  password: string
  snapshot: AccountSnapshot
  profilePending?: boolean
}

type ImportedFailureUpdate = {
  id: string
  error: string
  registrationStatus?: AccountRecord['registrationStatus']
  failedStage?: string
  msRefreshToken?: string
  registeredPassword?: string
}

type ProfileEnrichmentTask = { id: string; accessToken: string; proxy: string }
type ProfileEnrichmentUpdate = { id: string; accessToken: string; info: AccountInfo }

const profileEnrichmentQueue = new Map<string, ProfileEnrichmentTask>()
const profileEnrichmentUpdates = new Map<string, ProfileEnrichmentUpdate>()
let profileEnrichmentActive = 0
let profileEnrichmentFlushTimer: ReturnType<typeof setTimeout> | null = null

const persistedAccountReferences = new Map<string, AccountRecord>()
const pendingSave = new Map<string, AccountRecord>()
let saveDrain: Promise<void> | null = null
let checkpointTimer: ReturnType<typeof setTimeout> | null = null
let persistenceRetryTimer: ReturnType<typeof setTimeout> | null = null
let persistenceRetryAttempt = 0
let importGeneration = 0
let activeImportTaskId: string | null = null
let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null
let hydrateRetryAttempt = 0
let importCheckpointChecked = false
const accessTokenRefreshFlights = new Map<string, Promise<string>>()
const oauthCredentialCompletionFlights = new Map<string, Promise<boolean>>()
const postRechargeOAuthFlights = new Map<string, Promise<'ready' | 'pending' | 'unavailable'>>()

export const useAccountStore = create<AccountStore>((set, get) => ({
  accounts: [],
  selectedAccountId: null,
  hydrated: false,
  importProgress: emptyProgress,

  hydrate: async () => {
    let accounts: AccountRecord[] = []
    if (window.electronAPI) {
      const result = await window.electronAPI.loadAccounts()
      if (!result.success || !Array.isArray(result.data)) {
        set({ hydrated: true })
        if (!hydrateRetryTimer) {
          const delayMs = Math.min(30_000, 2_000 * 2 ** Math.min(hydrateRetryAttempt, 4))
          hydrateRetryAttempt += 1
          hydrateRetryTimer = setTimeout(() => {
            hydrateRetryTimer = null
            void useAccountStore.getState().hydrate()
          }, delayMs)
        }
        return
      }
      accounts = result.data
      hydrateRetryAttempt = 0
      if (hydrateRetryTimer) clearTimeout(hydrateRetryTimer)
      hydrateRetryTimer = null
    } else {
      accounts = readWebStorage()
    }

    let migrated = false
    if (accounts.length === 0) {
      accounts = migrateLegacyAccounts()
      migrated = accounts.length > 0
    }
    const normalized = window.electronAPI ? accounts : accounts.map(normalizeRecord)
    const ordered = normalizeAccountOrder(normalized)
    // PostgreSQL rows already have stable ordering and schema normalization.
    // Serializing the full credential library twice here was a major startup
    // cost for large datasets. Keep the legacy comparison only for web storage.
    const changed = migrated || (!window.electronAPI && JSON.stringify(ordered) !== JSON.stringify(accounts))
    accounts = ordered
    persistedAccountReferences.clear()
    if (!changed) accounts.forEach((account) => persistedAccountReferences.set(account.id, account))
    const initialSelectedId = accounts.find((account) => account.status !== 'archived')?.id || null
    set({
      accounts,
      selectedAccountId: initialSelectedId,
      hydrated: true,
    })
    if (initialSelectedId) void hydrateAccountHistory(initialSelectedId, set)
    if (changed) void persistAccounts(accounts)
    enqueueProfileEnrichment(accounts.flatMap((account) => {
      const accessToken = account.credentials?.accessToken || ''
      const profilePending = account.accountInfo?.warnings?.some((warning) => warning.includes('后台补齐'))
        || account.accountInfo?.planType === 'unknown'
      if (!accessToken || !profilePending || account.status === 'archived') return []
      return [{
        id: account.id,
        accessToken,
        proxy: parseProxyPool(currentProviderConfig(account.loginProvider).proxy)[0] || '',
      }]
    }))
    schedulePendingImportResume()
  },

  importAccounts: async (raw, requestedGroup = '', includeOAuth = false) => {
    if (get().importProgress.running) return get().importProgress
    const generation = ++importGeneration
    const taskId = `account-import-${globalThis.crypto?.randomUUID?.() || Date.now()}`
    activeImportTaskId = taskId
    const settings = useSettingsStore.getState().importSettings
    let provider = currentProviderConfig()
    set({ importProgress: {
      ...emptyProgress,
      running: true,
      stage: 'parsing',
      concurrency: settings.concurrency,
      batchSize: settings.batchSize,
    } })
    let parsed
    try {
      parsed = await parseAccountTextAsync(raw)
    } catch (error) {
      if (generation === importGeneration) set({ importProgress: { ...emptyProgress, running: false } })
      if (activeImportTaskId === taskId) activeImportTaskId = null
      throw error
    }
    if (generation !== importGeneration) return get().importProgress
    const group = requestedGroup.trim()
    const parsedIds = new Set(parsed.map((entry) => entry.email.toLowerCase()))
    const existingById = new Map(get().accounts.map((account) => [account.id, account]))
    const skipped: typeof parsed = []
    const pending: typeof parsed = []
    for (const entry of parsed) {
      const existing = existingById.get(entry.email.toLowerCase())
      const oauthIncomplete = includeOAuth && (!existing?.credentials?.oauthRefreshToken || !existing?.credentials?.oauthIdToken)
      if (isAccountComplete(existing || {}) && !hasCredentialInputChanged(existing, entry) && !oauthIncomplete) skipped.push(entry)
      else pending.push(entry)
    }
    const hasMicrosoftOAuth = pending.some((entry) => Boolean(entry.msClientId && entry.msRefreshToken))
    const effectiveLoginMethod = hasMicrosoftOAuth ? 'local' : settings.loginMethod
    if (hasMicrosoftOAuth) provider = currentProviderConfig('local')
    const requestConcurrency = effectiveLoginMethod === 'local' ? 1 : settings.concurrency
    const concurrency = Math.min(requestConcurrency, Math.ceil(pending.length / settings.batchSize))
    const progress: ImportProgress = {
      ...emptyProgress,
      running: true,
      total: parsed.length,
      current: skipped.length,
      skipped: skipped.length,
      concurrency: effectiveLoginMethod === 'local' ? settings.concurrency : concurrency,
      batchSize: settings.batchSize,
      round: 1,
      totalRounds: settings.retryCount + 1,
      canceled: false,
      stage: 'login',
      oauthRequested: includeOAuth,
      oauthCurrent: 0,
      oauthTotal: 0,
      oauthSucceeded: 0,
      oauthFailed: 0,
      // Per-account execution state is diagnostic UI data, not the queue's
      // source of truth. Keep it bounded; aggregate counters still cover every
      // imported account and completed rows remain queryable in PostgreSQL.
      accountItems: pending.slice(0, MAX_VISIBLE_IMPORT_ITEMS).map((entry) => ({
        id: entry.email.toLowerCase(),
        email: entry.email,
        status: 'queued',
        stage: 'queued',
        elapsedMs: 0,
        attempt: 1,
      })),
    }
    set({ importProgress: progress })
    if (parsed.length === 0) {
      const finished = { ...progress, running: false }
      set({ importProgress: finished })
      await clearPendingImportCheckpoint()
      activeImportTaskId = null
      return finished
    }
    try {
      await savePendingImportCheckpoint({ raw, group, includeOAuth, createdAt: new Date().toISOString() })
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法保存导入任务'
      set({ importProgress: { ...progress, running: false, failed: pending.length } })
      activeImportTaskId = null
      throw new Error(message)
    }

    const now = new Date().toISOString()
    set((state) => {
      const nextSortOrder = state.accounts.reduce(
        (maximum, account) => Math.max(maximum, Number.isFinite(account.sortOrder) ? account.sortOrder! : -1),
        -1
      ) + 1
      let pendingOrder = 0
      const pendingById = new Map<string, AccountRecord>()
      for (const entry of pending) {
        const id = entry.email.toLowerCase()
        const existing = existingById.get(id)
        pendingById.set(id, {
          id,
          email: entry.email,
          password: entry.password,
          mailboxPassword: entry.mailboxPassword ?? existing?.mailboxPassword,
          openaiPassword: entry.openaiPassword ?? existing?.openaiPassword,
          totpSecret: entry.totpSecret ?? existing?.totpSecret,
          msClientId: entry.msClientId ?? existing?.msClientId,
          msRefreshToken: entry.msRefreshToken ?? existing?.msRefreshToken,
          sortOrder: existing?.sortOrder ?? nextSortOrder + pendingOrder++,
          group: group || existing?.group || '',
          importedAt: existing?.importedAt || now,
          updatedAt: now,
          status: 'importing',
        })
      }
      const existingIds = new Set<string>()
      const accounts = state.accounts.map((account) => {
        existingIds.add(account.id)
        const grouped = parsedIds.has(account.id) && group && isAccountComplete(account)
          ? { ...account, group }
          : account
        const replacement = pendingById.get(account.id)
        return replacement ? { ...grouped, ...replacement } : grouped
      })
      for (const entry of pending) {
        const id = entry.email.toLowerCase()
        const record = pendingById.get(id)
        if (!existingIds.has(id) && record) accounts.push(record)
      }
      return { accounts, selectedAccountId: parsed[0]?.email.toLowerCase() || state.selectedAccountId }
    })
    await persistAccounts(get().accounts)

    if (!window.electronAPI?.fetchAccountSnapshots) {
      applyImportResultsToStore([], pending.map((entry) => ({
        id: entry.email.toLowerCase(),
        error: '请在 Electron 桌面端中导入账户',
      })), set, provider.method)
      const finished = { ...get().importProgress, running: false, current: parsed.length, failed: pending.length }
      set({ importProgress: finished })
      await flushCheckpoint(get().accounts)
      await clearPendingImportCheckpoint()
      activeImportTaskId = null
      return finished
    }

    if (
      effectiveLoginMethod === 'local' &&
      window.electronAPI.startAccountFetchJob &&
      window.electronAPI.pollAccountFetchJob
    ) {
      set((state) => ({ importProgress: { ...state.importProgress, mode: 'batch' } }))
      let retryQueue = pending.map((entry) => ({ entry, error: '' }))
      try {
        for (let round = 1; round <= settings.retryCount + 1 && retryQueue.length; round += 1) {
          if (generation !== importGeneration) break
          set((state) => ({ importProgress: {
            ...state.importProgress,
            round,
            accountItems: patchAccountImportItems(state.importProgress.accountItems, new Map(
              retryQueue.slice(0, MAX_VISIBLE_IMPORT_ITEMS).map(({ entry }) => [entry.email.toLowerCase(), {
                status: 'queued' as const,
                stage: round > 1 ? 'retry_wait' : 'queued',
                detail: round > 1 ? `准备第 ${round} 次尝试` : '等待开始',
                error: undefined,
                attempt: round,
              }])
            )),
          } }))

          const nextRound: typeof retryQueue = []
          // One bounded Python job is already a rolling executor: it only
          // prefetches a small multiple of the worker count and refills a slot
          // as soon as any account completes. Sending the whole practical
          // import removes the old 200-account tail barrier.
          const localChunks = chunkItems(retryQueue, LOCAL_ROLLING_JOB_CAPACITY)
          for (const localChunk of localChunks) {
            if (generation !== importGeneration) break
          const response = await window.electronAPI.startAccountFetchJob(
            localChunk.map(({ entry }) => ({ ...entry, includeOAuth })),
            {
              taskId,
              infoConcurrency: Math.min(24, Math.max(2, settings.concurrency)),
              provider,
              includeOAuth,
            }
          )
          if (generation !== importGeneration) break
          if (!response.success || !response.data) {
            const error = response.error || '无法创建本地登录任务'
            const canRetry = round <= settings.retryCount && isRetryableImportError(error)
            if (canRetry) {
              const retryItems = localChunk.map((item) => ({ ...item, error }))
              nextRound.push(...retryItems)
              set((state) => ({ importProgress: {
                ...state.importProgress,
                accountItems: patchAccountImportItems(state.importProgress.accountItems, new Map(
                  retryItems.map(({ entry }) => [entry.email.toLowerCase(), {
                    status: 'queued' as const,
                    stage: 'retry_wait',
                    detail: error,
                    error,
                    attempt: round + 1,
                  }])
                )),
              } }))
              continue
            }
            const failures = localChunk.map(({ entry }) => ({ id: entry.email.toLowerCase(), error }))
            const changedAccounts = applyImportResultsToStore([], failures, set, provider.method)
            await persistAccounts(changedAccounts)
            set((state) => ({ importProgress: {
              ...state.importProgress,
              current: state.importProgress.current + failures.length,
              failed: state.importProgress.failed + failures.length,
              active: 0,
              accountItems: patchAccountImportItems(state.importProgress.accountItems, new Map(
                failures.map(({ id }) => [id, { status: 'failed' as const, stage: 'failed', detail: error, error }])
              )),
            } }))
            continue
          }

          const jobId = response.data.jobId
          const roundByEmail = new Map(localChunk.map((item) => [item.entry.email.toLowerCase(), item]))
          const handled = new Set<string>()
          let afterEventId = 0
          let consecutivePollFailures = 0
          while (generation === importGeneration) {
            const polled = await window.electronAPI.pollAccountFetchJob(jobId, afterEventId, {
              taskId,
              infoConcurrency: Math.min(24, Math.max(2, settings.concurrency)),
              provider,
            })
            if (generation !== importGeneration) break
            if (!polled.success || !polled.data) {
              consecutivePollFailures += 1
              if (consecutivePollFailures <= 4) {
                await waitWhileCurrent(250 * consecutivePollFailures, generation)
                continue
              }
              const error = polled.error || '本地登录任务状态读取失败'
              const terminalFailures: Array<{ id: string; error: string }> = []
              const failurePatches = new Map<string, Partial<AccountImportProgressItem>>()
              for (const [email, item] of roundByEmail) {
                if (handled.has(email)) continue
                handled.add(email)
                if (round <= settings.retryCount && isRetryableImportError(error)) nextRound.push({ ...item, error })
                else {
                  terminalFailures.push({ id: email, error })
                  failurePatches.set(email, { status: 'failed', stage: 'failed', detail: error, error })
                }
              }
              const changedAccounts = applyImportResultsToStore([], terminalFailures, set, provider.method)
              if (changedAccounts.length) await persistAccounts(changedAccounts)
              if (terminalFailures.length) {
                set((state) => ({ importProgress: {
                  ...state.importProgress,
                  current: state.importProgress.current + terminalFailures.length,
                  failed: state.importProgress.failed + terminalFailures.length,
                  accountItems: patchAccountImportItems(state.importProgress.accountItems, failurePatches),
                } }))
              }
              break
            }
            consecutivePollFailures = 0
            const itemPatches = new Map<string, Partial<AccountImportProgressItem>>()
            const snapshots: ImportedSnapshotUpdate[] = []
            const failures: ImportedFailureUpdate[] = []
            const rotatedCredentialUpdates: Array<{
              id: string
              msRefreshToken?: string
              registeredPassword?: string
              registrationStatus?: AccountRecord['registrationStatus']
              failedStage?: string
            }> = []
            for (const event of polled.data.events) {
              const email = String(event.email || '').trim().toLowerCase()
              if (!email || !roundByEmail.has(email)) continue
              if (event.type === 'stage') {
                itemPatches.set(email, {
                  status: 'running',
                  stage: event.stage || 'running',
                  detail: event.detail,
                  elapsedMs: event.elapsedMs,
                  attempt: round,
                  error: undefined,
                })
                continue
              }
              if (event.type !== 'result' || handled.has(email)) continue
              handled.add(email)
              const source = roundByEmail.get(email)!
              if (event.status === 'succeeded' && event.snapshot) {
                snapshots.push({ id: email, email: source.entry.email, password: source.entry.password, snapshot: event.snapshot, profilePending: event.profilePending })
                itemPatches.set(email, {
                  status: 'succeeded',
                  stage: 'completed',
                  detail: event.detail || '账户资料已保存',
                  elapsedMs: event.elapsedMs,
                  attempt: round,
                  error: undefined,
                })
                continue
              }
              const error = event.error || event.detail || '账户登录失败'
              // 即使本轮失败，只要微软已轮换 RT 或已创建 GPT 密码，就先更新到下轮输入与本地库，避免重跑丢失最新凭据
              if (event.msRefreshToken || event.registeredPassword || (event.registrationStatus && event.registrationStatus !== 'unknown')) {
                rotatedCredentialUpdates.push({
                  id: email,
                  msRefreshToken: event.msRefreshToken,
                  registeredPassword: event.registeredPassword,
                  registrationStatus: event.registrationStatus,
                  failedStage: event.failedStage,
                })
              }
              if (round <= settings.retryCount && isRetryableImportError(error)) {
                const updatedEntry = {
                  ...source.entry,
                  msRefreshToken: event.msRefreshToken || source.entry.msRefreshToken,
                  openaiPassword: event.registeredPassword || source.entry.openaiPassword,
                }
                nextRound.push({ ...source, entry: updatedEntry, error })
                itemPatches.set(email, {
                  status: 'queued',
                  stage: 'retry_wait',
                  detail: error,
                  elapsedMs: event.elapsedMs,
                  attempt: round + 1,
                  error,
                })
              } else {
                failures.push({
                  id: email,
                  error,
                  registrationStatus: event.registrationStatus,
                  failedStage: event.failedStage,
                  msRefreshToken: event.msRefreshToken,
                  registeredPassword: event.registeredPassword,
                })
                itemPatches.set(email, {
                  status: event.status === 'canceled' ? 'canceled' : 'failed',
                  stage: event.status === 'canceled' ? 'canceled' : 'failed',
                  detail: error,
                  elapsedMs: event.elapsedMs,
                  attempt: round,
                  error,
                })
              }
            }

            let changedAccounts = applyImportResultsToStore(snapshots, failures, set, provider.method)
            if (rotatedCredentialUpdates.length) {
              const failureIds = new Set(failures.map((item) => item.id))
              const retryOnlyUpdates = new Map(
                rotatedCredentialUpdates
                  .filter((item) => !failureIds.has(item.id))
                  .map((item) => [item.id, item])
              )
              if (retryOnlyUpdates.size) {
                const retryPersisted: AccountRecord[] = []
                set((state) => ({
                  accounts: state.accounts.map((item) => {
                    const patch = retryOnlyUpdates.get(item.id)
                    if (!patch) return item
                    const next: AccountRecord = {
                      ...item,
                      msRefreshToken: patch.msRefreshToken || item.msRefreshToken,
                      openaiPassword: patch.registeredPassword || item.openaiPassword,
                      registrationStatus: (patch.registrationStatus && patch.registrationStatus !== 'unknown')
                        ? patch.registrationStatus
                        : item.registrationStatus,
                      lastErrorStage: patch.failedStage || item.lastErrorStage,
                      updatedAt: new Date().toISOString(),
                    }
                    retryPersisted.push(next)
                    return next
                  }),
                }))
                changedAccounts = [...changedAccounts, ...retryPersisted]
              }
            }
            set((state) => ({ importProgress: {
              ...state.importProgress,
              current: state.importProgress.current + snapshots.length + failures.length,
              succeeded: state.importProgress.succeeded + snapshots.length,
              failed: state.importProgress.failed + failures.length,
              active: polled.data!.running,
              accountItems: patchAccountImportItems(state.importProgress.accountItems, itemPatches),
            } }))
            if (changedAccounts.length) {
              // Each poll only contains newly completed events. Persist that small
              // delta immediately instead of waiting for the slowest account/job.
              await persistAccounts(changedAccounts)
            }
            const primaryEnrichProxy = parseProxyPool(provider.proxy)[0] || ''
            enqueueProfileEnrichment(snapshots.filter((item) => item.profilePending).map((item) => ({
              id: item.id,
              accessToken: item.snapshot.credentials.accessToken,
              proxy: primaryEnrichProxy,
            })))
            afterEventId = Math.max(
              afterEventId,
              polled.data.lastEventId,
              ...polled.data.events.map((event) => event.id)
            )
            if (polled.data.complete) {
              // A completed job must have one result event per item. If an old
              // engine drops an event, retry/fail it explicitly instead of hanging.
              const missingFailures: Array<{ id: string; error: string }> = []
              for (const [email, item] of roundByEmail) {
                if (handled.has(email)) continue
                const error = '登录任务结束，但未返回该账户结果'
                if (round <= settings.retryCount) nextRound.push({ ...item, error })
                else missingFailures.push({ id: email, error })
              }
              if (missingFailures.length) {
                const changedAccounts = applyImportResultsToStore([], missingFailures, set, provider.method)
                set((state) => ({ importProgress: {
                  ...state.importProgress,
                  current: state.importProgress.current + missingFailures.length,
                  failed: state.importProgress.failed + missingFailures.length,
                  accountItems: patchAccountImportItems(state.importProgress.accountItems, new Map(
                    missingFailures.map(({ id, error }) => [id, {
                      status: 'failed' as const,
                      stage: 'failed',
                      detail: error,
                      error,
                    }])
                  )),
                } }))
                await persistAccounts(changedAccounts)
              }
              break
            }
            await waitWhileCurrent(350, generation)
          }
          }
          if (generation !== importGeneration) break
          retryQueue = nextRound
          if (retryQueue.length) {
            set((state) => ({ importProgress: {
              ...state.importProgress,
              active: 0,
              retried: state.importProgress.retried + retryQueue.length,
            } }))
            const cloudflareCooldown = retryQueue.some(({ error }) => /Cloudflare|浏览器验证|人机验证/i.test(error))
            await waitWhileCurrent(cloudflareCooldown ? (round === 1 ? 15_000 : 30_000) : (round === 1 ? 2_000 : 5_000), generation)
          }
        }

        if (generation !== importGeneration) return get().importProgress
        await flushCheckpoint(get().accounts)
        if (includeOAuth) updateOAuthImportSummary(pending, set, get)
        const finished = { ...get().importProgress, running: false, active: 0 }
        set({ importProgress: finished })
        await clearPendingImportCheckpoint()
        return finished
      } finally {
        await window.electronAPI.finishAccountFetchTask(taskId).catch(() => undefined)
        if (activeImportTaskId === taskId) activeImportTaskId = null
      }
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
                chunk.map(({ entry }) => ({ ...entry, includeOAuth })),
                {
                  taskId,
                  infoConcurrency: Math.min(24, Math.max(2, settings.concurrency * 2)),
                  provider,
                  includeOAuth,
                }
              )
            } catch (error) {
              response = { success: false, error: error instanceof Error ? error.message : '批量导入请求失败' }
            }
            if (generation !== importGeneration) return

            const resultByEmail = new Map(
              (response.success && response.data ? response.data.results : [])
                .map((result) => [result.email.toLowerCase(), result] as const)
            )
            const snapshots: ImportedSnapshotUpdate[] = []
            const failures: Array<{ id: string; error: string }> = []
            for (const item of chunk) {
              const id = item.entry.email.toLowerCase()
              const result = resultByEmail.get(id)
              if (result?.success && result.snapshot) {
                snapshots.push({ id, email: item.entry.email, password: item.entry.password, snapshot: result.snapshot, profilePending: result.profilePending })
                continue
              }

              const error = result?.error || response.error || '批量接口未返回该账户结果'
              if (round <= settings.retryCount && isRetryableImportError(error)) {
                nextRound.push({ entry: item.entry, error })
              } else {
                failures.push({ id, error })
              }
            }
            const changedAccounts = applyImportResultsToStore(snapshots, failures, set, provider.method)
            set((state) => ({
              importProgress: {
                ...state.importProgress,
                current: state.importProgress.current + snapshots.length + failures.length,
                succeeded: state.importProgress.succeeded + snapshots.length,
                failed: state.importProgress.failed + failures.length,
                active: Math.max(0, state.importProgress.active - chunk.length),
              },
            }))
            if (changedAccounts.length) await persistAccounts(changedAccounts)
            enqueueProfileEnrichment(snapshots.filter((item) => item.profilePending).map((item) => ({
              id: item.id,
              accessToken: item.snapshot.credentials.accessToken,
              proxy: parseProxyPool(provider.proxy)[0] || '',
            })))
          }
        }

        await Promise.all(Array.from({ length: Math.min(requestConcurrency, chunks.length) }, () => worker()))
        if (generation !== importGeneration) break
        retryQueue = nextRound
        if (retryQueue.length) {
          set((state) => ({
            importProgress: {
              ...state.importProgress,
              retried: state.importProgress.retried + retryQueue.length,
            },
          }))
          const cloudflareCooldown = retryQueue.some(({ error }) => /Cloudflare|浏览器验证/i.test(error))
          await waitWhileCurrent(
            cloudflareCooldown ? (round === 1 ? 30_000 : 90_000) : (round === 1 ? 2_000 : 5_000),
            generation
          )
        }
      }

      if (generation !== importGeneration) return get().importProgress
      await flushCheckpoint(get().accounts)

      if (includeOAuth && generation === importGeneration) {
        const importedIds = new Set(pending.map(({ email }) => email.toLowerCase()))
        const oauthCandidates = get().accounts
          .filter((account) => importedIds.has(account.id) && account.status === 'ready' && account.credentials?.accessToken)
        const alreadyReady = oauthCandidates.filter(
          (account) => account.credentials?.oauthRefreshToken && account.credentials?.oauthIdToken
        ).length
        const needsInteraction = oauthCandidates.length - alreadyReady
        set((state) => ({ importProgress: {
          ...state.importProgress,
          stage: 'oauth',
          // The protocol service has already attempted OAuth for every account as part
          // of the login request. Never open authorization windows from a batch job:
          // one phone/consent challenge would otherwise block the whole queue and a
          // large import could create thousands of modal windows.
          active: 0,
          oauthTotal: oauthCandidates.length,
          oauthCurrent: oauthCandidates.length,
          oauthSucceeded: alreadyReady,
          oauthFailed: needsInteraction,
        } }))
      }
      const finished = { ...get().importProgress, running: false, active: 0 }
      set({ importProgress: finished })
      await clearPendingImportCheckpoint()
      return finished
    } finally {
      await window.electronAPI.finishAccountFetchTask(taskId).catch(() => undefined)
      if (activeImportTaskId === taskId) activeImportTaskId = null
    }
  },

  importCodexRefreshTokens: async (raw, requestedGroup = '') => {
    if (get().importProgress.running) return get().importProgress
    const generation = ++importGeneration
    const taskId = `codex-rt-import-${globalThis.crypto?.randomUUID?.() || Date.now()}`
    activeImportTaskId = taskId
    const settings = useSettingsStore.getState().importSettings
    const parsed = await parseAccountTextAsync(raw)
    const entries = parsed.filter((entry) => Boolean(entry.oauthRefreshToken))
    const tokenItems: TokenImportProgressItem[] = entries.map((entry, index) => ({
      id: `codex-rt-${index}`,
      label: entry.email,
      kind: 'unknown',
      status: 'queued',
    }))
    const progress: ImportProgress = {
      ...emptyProgress,
      running: entries.length > 0,
      total: entries.length,
      concurrency: Math.min(Math.max(1, settings.concurrency), Math.max(1, entries.length)),
      round: 1,
      totalRounds: settings.retryCount + 1,
      canceled: false,
      mode: 'codex_rt',
      tokenItems,
    }
    set({ importProgress: progress })
    if (!entries.length) {
      activeImportTaskId = null
      return { ...progress, running: false }
    }
    if (!window.electronAPI?.refreshOAuthCredentials) {
      const failedItems = tokenItems.map((item) => ({ ...item, status: 'failed' as const, error: '请在 Electron 桌面客户端中导入 Codex RT' }))
      const finished = { ...progress, running: false, current: failedItems.length, failed: failedItems.length, tokenItems: failedItems }
      set({ importProgress: finished })
      activeImportTaskId = null
      return finished
    }

    const group = requestedGroup.trim()
    const proxy = currentProviderConfig('local').proxy || ''
    let cursor = 0
    const updateItem = (id: string, patch: Partial<TokenImportProgressItem>) => {
      set((state) => ({ importProgress: { ...state.importProgress, tokenItems: state.importProgress.tokenItems?.map((item) => item.id === id ? { ...item, ...patch } : item) } }))
    }
    const worker = async () => {
      while (generation === importGeneration) {
        const index = cursor++
        const entry = entries[index]
        const progressItem = tokenItems[index]
        if (!entry || !progressItem) return
        updateItem(progressItem.id, { status: 'resolving' })
        set((state) => ({ importProgress: { ...state.importProgress, active: state.importProgress.active + 1 } }))
        let imported = false
        let lastError = 'Codex RT 刷新失败'
        for (let attempt = 0; attempt <= settings.retryCount && generation === importGeneration; attempt += 1) {
          if (attempt > 0) {
            set((state) => ({ importProgress: { ...state.importProgress, retried: state.importProgress.retried + 1, round: Math.max(state.importProgress.round || 1, attempt + 1) } }))
            await waitWhileCurrent(attempt === 1 ? 1_500 : 4_000, generation)
          }
          if (generation !== importGeneration) break
          try {
            // 快路径：导入行自带预置 session JSON，直接构建就绪账号，跳过 RT 刷新
            if (attempt === 0 && entry.sessionData) {
              const sessionJson = JSON.parse(entry.sessionData) as CredentialSessionResult
              // 将 RT 注入 session 以便后续续签
              sessionJson.oauthRefreshToken = sessionJson.oauthRefreshToken || entry.oauthRefreshToken
              const email = String(sessionJson.user?.email || entry.email).trim().toLowerCase()
              const id = email || String(sessionJson.account?.id || '')
              const existing = get().accounts.find((account) => account.id === id || account.email.toLowerCase() === email)
              const nextSortOrder = get().accounts.reduce((maximum, account) => Math.max(maximum, account.sortOrder ?? -1), -1) + 1
              const record = buildSessionRecord(sessionJson, existing, id, nextSortOrder, group)
              record.password = entry.password || existing?.password || ''
              record.mailboxPassword = entry.mailboxPassword || existing?.mailboxPassword
              record.openaiPassword = entry.openaiPassword || existing?.openaiPassword
              record.totpSecret = entry.totpSecret || existing?.totpSecret
              record.msClientId = entry.msClientId || existing?.msClientId
              record.msRefreshToken = entry.msRefreshToken || existing?.msRefreshToken
              record.loginProvider = 'local'
              set((state) => ({ accounts: upsertRecord(state.accounts, record), selectedAccountId: record.id }))
              await persistAccounts(get().accounts)
              void get().refreshCodexUsage(record.id)
              updateItem(progressItem.id, { status: 'succeeded', email, kind: 'unknown', error: undefined })
              set((state) => ({ importProgress: { ...state.importProgress, current: state.importProgress.current + 1, succeeded: state.importProgress.succeeded + 1 } }))
              imported = true
              break
            }
            const response = await window.electronAPI?.refreshOAuthCredentials(entry.oauthRefreshToken!, proxy)
            if (!response || !response.success || !response.data?.accessToken) throw new Error(response?.error || '当前客户端不支持 Codex RT 刷新')
            const snapshot = buildOAuthRefreshSnapshot(entry.email, entry, response.data)
            const existing = get().accounts.find((account) => account.id === snapshot.accountInfo.email || account.email.toLowerCase() === snapshot.accountInfo.email)
            const nextSortOrder = get().accounts.reduce((maximum, account) => Math.max(maximum, account.sortOrder ?? -1), -1) + 1
            const record = buildTokenImportRecord(snapshot, existing, nextSortOrder, group)
            record.password = entry.password || existing?.password || ''
            record.mailboxPassword = entry.mailboxPassword || existing?.mailboxPassword
            record.openaiPassword = entry.openaiPassword || existing?.openaiPassword
            record.totpSecret = entry.totpSecret || existing?.totpSecret
            record.msClientId = entry.msClientId || existing?.msClientId
            record.msRefreshToken = entry.msRefreshToken || existing?.msRefreshToken
            record.loginProvider = 'local'
            set((state) => ({ accounts: upsertRecord(state.accounts, record), selectedAccountId: record.id }))
            await persistAccounts(get().accounts)
            // Usage is a separate Codex endpoint. Fetch it after the RT result
            // is persisted so a slow/temporarily unavailable quota call never
            // blocks the import queue.
            void get().refreshCodexUsage(record.id)
            updateItem(progressItem.id, { status: 'succeeded', email: snapshot.accountInfo.email, kind: 'unknown', error: undefined })
            set((state) => ({ importProgress: { ...state.importProgress, current: state.importProgress.current + 1, succeeded: state.importProgress.succeeded + 1 } }))
            imported = true
            break
          } catch (error) {
            lastError = error instanceof Error ? error.message : 'Codex RT 刷新失败'
            if (!isRetryableImportError(lastError)) break
          }
        }
        if (!imported && generation === importGeneration) {
          updateItem(progressItem.id, { status: 'failed', error: lastError })
          set((state) => ({ importProgress: { ...state.importProgress, current: state.importProgress.current + 1, failed: state.importProgress.failed + 1 } }))
        }
        set((state) => ({ importProgress: { ...state.importProgress, active: Math.max(0, state.importProgress.active - 1) } }))
      }
    }
    try {
      await Promise.all(Array.from({ length: progress.concurrency }, () => worker()))
      if (generation !== importGeneration) return get().importProgress
      const finished = { ...get().importProgress, running: false, active: 0 }
      set({ importProgress: finished })
      return finished
    } finally {
      if (activeImportTaskId === taskId) activeImportTaskId = null
    }
  },

  importTokens: async (raw, requestedGroup = '') => {
    if (get().importProgress.running) return get().importProgress
    const parsed = summarizeTokenImport(raw)
    const generation = ++importGeneration
    const taskId = `token-import-${globalThis.crypto?.randomUUID?.() || Date.now()}`
    activeImportTaskId = taskId
    const settings = useSettingsStore.getState().importSettings
    const concurrency = Math.min(Math.max(1, settings.concurrency), Math.max(1, parsed.items.length))
    const tokenItems: TokenImportProgressItem[] = parsed.items.map((item, index) => ({
      id: `token-${index}`,
      label: item.label,
      kind: item.kind,
      status: 'queued',
    }))
    const progress: ImportProgress = {
      ...emptyProgress,
      running: parsed.items.length > 0,
      total: parsed.items.length,
      concurrency,
      round: 1,
      totalRounds: settings.retryCount + 1,
      canceled: false,
      mode: 'single',
      tokenItems,
    }
    set({ importProgress: progress })
    if (!parsed.items.length) {
      activeImportTaskId = null
      return progress
    }
    if (!window.electronAPI?.resolveImportedToken) {
      const failed = tokenItems.map((item) => ({ ...item, status: 'failed' as const, error: '请在 Electron 桌面端中导入 Token' }))
      const finished = { ...progress, running: false, current: failed.length, failed: failed.length, tokenItems: failed }
      set({ importProgress: finished })
      activeImportTaskId = null
      return finished
    }

    const group = requestedGroup.trim()
    const proxy = settings.proxy
    let cursor = 0
    const updateTokenItem = (id: string, patch: Partial<TokenImportProgressItem>) => {
      set((state) => ({
        importProgress: {
          ...state.importProgress,
          tokenItems: state.importProgress.tokenItems?.map((item) => item.id === id ? { ...item, ...patch } : item),
        },
      }))
    }
    const worker = async () => {
      while (generation === importGeneration) {
        const index = cursor++
        const item = parsed.items[index]
        const progressItem = tokenItems[index]
        if (!item || !progressItem) return
        updateTokenItem(progressItem.id, { status: 'resolving' })
        set((state) => ({ importProgress: { ...state.importProgress, active: state.importProgress.active + 1 } }))
        let resolved = false
        let lastError = 'Token 导入失败'
        for (let attempt = 0; attempt <= settings.retryCount && generation === importGeneration; attempt += 1) {
          if (attempt > 0) {
            set((state) => ({ importProgress: { ...state.importProgress, retried: state.importProgress.retried + 1, round: Math.max(state.importProgress.round || 1, attempt + 1) } }))
            await waitWhileCurrent(attempt === 1 ? 1_500 : 4_000, generation)
          }
          if (generation !== importGeneration) break
          let response: Awaited<ReturnType<NonNullable<typeof window.electronAPI>['resolveImportedToken']>>
          try {
            response = await window.electronAPI!.resolveImportedToken(item.token, taskId, proxy)
          } catch (error) {
            response = { success: false, error: error instanceof Error ? error.message : 'Token 导入通信失败' }
          }
          if (generation !== importGeneration) break
          if (response.success && response.data?.snapshot) {
            const email = response.data.snapshot.accountInfo.email.trim().toLowerCase()
            if (!email) {
              lastError = 'Token 有效，但未获取到邮箱'
              break
            }
            const existing = get().accounts.find((account) => account.id === email || account.email.toLowerCase() === email)
            const duplicate = existing?.credentials?.accessToken === response.data.snapshot.credentials.accessToken
            const nextSortOrder = get().accounts.reduce((maximum, account) => Math.max(maximum, account.sortOrder ?? -1), -1) + 1
            const record = buildTokenImportRecord(response.data.snapshot, existing, nextSortOrder, group)
            set((state) => ({ accounts: upsertRecord(state.accounts, record), selectedAccountId: record.id }))
            updateTokenItem(progressItem.id, { status: duplicate ? 'skipped' : 'succeeded', email, kind: response.data.kind, error: undefined })
            set((state) => ({ importProgress: {
              ...state.importProgress,
              current: state.importProgress.current + 1,
              succeeded: state.importProgress.succeeded + (duplicate ? 0 : 1),
              skipped: state.importProgress.skipped + (duplicate ? 1 : 0),
            } }))
            scheduleCheckpoint()
            resolved = true
            break
          }
          lastError = response.error || 'Token 验证失败'
          if (!isRetryableImportError(lastError)) break
        }
        if (!resolved && generation === importGeneration) {
          updateTokenItem(progressItem.id, { status: 'failed', error: lastError })
          set((state) => ({ importProgress: { ...state.importProgress, current: state.importProgress.current + 1, failed: state.importProgress.failed + 1 } }))
        }
        set((state) => ({ importProgress: { ...state.importProgress, active: Math.max(0, state.importProgress.active - 1) } }))
      }
    }

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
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
      importProgress: {
        ...state.importProgress,
        running: false,
        active: 0,
        canceled: true,
        tokenItems: state.importProgress.tokenItems?.map((item) =>
          item.status === 'queued' || item.status === 'resolving'
            ? { ...item, status: 'cancelled' as const, error: '导入已取消' }
            : item
        ),
        accountItems: state.importProgress.accountItems?.map((item) =>
          item.status === 'queued' || item.status === 'running'
            ? { ...item, status: 'canceled' as const, stage: 'canceled', detail: '导入已取消', error: '导入已取消' }
            : item
        ),
      },
    }))
    if (taskId && window.electronAPI) {
      await window.electronAPI.cancelAccountFetchTask(taskId).catch(() => undefined)
    }
    await flushCheckpoint(get().accounts)
    await clearPendingImportCheckpoint()
  },

  saveSessionCredential: async (session, requestedGroup = '') => {
    const email = String(session.user.email || '').trim().toLowerCase()
    const accountId = String(session.account.id || '')
    const id = email || accountId || `session-${Date.now()}`
    const existing = get().accounts.find((account) => account.id === id)
    const nextSortOrder = get().accounts.reduce((maximum, account) => Math.max(maximum, account.sortOrder ?? -1), -1) + 1
    const record = buildSessionRecord(session, existing, id, nextSortOrder, requestedGroup)
    const accounts = upsertRecord(get().accounts, record)
    set({ accounts, selectedAccountId: id })
    await persistAccounts(accounts)
    return id
  },

  completeOAuthCredentials: async (id, taskId) => {
    const existingFlight = oauthCredentialCompletionFlights.get(id)
    if (existingFlight) return await existingFlight

    const flight = (async () => {
      const account = get().accounts.find((item) => item.id === id)
      if (!account || account.status === 'archived') return false
      const provider = { ...currentProviderConfig('local'), method: 'local' as const }
      const proxy = parseProxyPool(provider.proxy)[0] || ''

      const outcome = await completeOAuthWithoutBrowser({
        refreshToken: account.credentials?.oauthRefreshToken,
        refresh: window.electronAPI?.refreshOAuthCredentials
          ? (refreshToken) => window.electronAPI!.refreshOAuthCredentials(refreshToken, proxy)
          : undefined,
        protocol: async () => {
          if (!window.electronAPI?.fetchAccountSnapshot) {
            return { success: false, error: '请在桌面客户端中补全 OAuth 凭证' }
          }
          const hasMsOAuth = Boolean(account.msClientId && account.msRefreshToken)
          if (!account.password && !hasMsOAuth) {
            return { success: false, error: '账户缺少登录密码或微软邮箱令牌，请先在编辑账户中补充' }
          }
          const mailboxPassword = account.mailboxPassword || account.password
          return await window.electronAPI.fetchAccountSnapshot(account.email, account.password, taskId, {
            mailboxPassword,
            openaiPassword: account.openaiPassword,
            totpSecret: account.totpSecret,
            msClientId: account.msClientId,
            msRefreshToken: account.msRefreshToken,
            provider,
            includeOAuth: true,
          })
        },
      })

      if (outcome.success && outcome.source === 'refresh') {
        const now = new Date().toISOString()
        set((state) => ({ accounts: state.accounts.map((item) => item.id === id && item.credentials ? {
          ...item,
          credentials: {
            ...item.credentials,
            oauthAccessToken: outcome.credentials.accessToken,
            oauthRefreshToken: outcome.credentials.refreshToken,
            oauthIdToken: outcome.credentials.idToken,
            oauthExpiresAt: outcome.credentials.expiresAt,
            oauthLastRefreshedAt: now,
            oauthError: '',
          },
          updatedAt: now,
        } : item) }))
        await persistAccounts(get().accounts)
        return true
      }

      if (outcome.success && outcome.source === 'protocol') {
        const snapshot = {
          ...outcome.snapshot,
          credentials: { ...account.credentials, ...outcome.snapshot.credentials, oauthError: '' },
        }
        applySnapshotToStore(id, account.email, account.password, snapshot, set, 'local')
        await persistAccounts(get().accounts)
        return true
      }

      if (outcome.snapshot) {
        const snapshot = {
          ...outcome.snapshot,
          credentials: {
            ...account.credentials,
            ...outcome.snapshot.credentials,
            oauthAccessToken: outcome.snapshot.credentials.oauthAccessToken || account.credentials?.oauthAccessToken,
            oauthRefreshToken: outcome.snapshot.credentials.oauthRefreshToken || account.credentials?.oauthRefreshToken,
            oauthIdToken: outcome.snapshot.credentials.oauthIdToken || account.credentials?.oauthIdToken,
            oauthError: outcome.error,
          },
        }
        applySnapshotToStore(id, account.email, account.password, snapshot, set, 'local')
      } else {
        const now = new Date().toISOString()
        set((state) => ({ accounts: state.accounts.map((item) => item.id === id ? {
          ...item,
          credentials: item.credentials ? { ...item.credentials, oauthError: outcome.error } : item.credentials,
          error: item.credentials ? item.error : outcome.error,
          updatedAt: now,
        } : item) }))
      }
      await persistAccounts(get().accounts)
      return false
    })()

    oauthCredentialCompletionFlights.set(id, flight)
    try {
      return await flight
    } finally {
      if (oauthCredentialCompletionFlights.get(id) === flight) oauthCredentialCompletionFlights.delete(id)
    }
  },

  prepareOAuthAfterRecharge: async (id) => {
    const existingFlight = postRechargeOAuthFlights.get(id)
    if (existingFlight) return await existingFlight
    const flight = (async (): Promise<'ready' | 'pending' | 'unavailable'> => {
      const account = get().accounts.find((item) => item.id === id)
      if (!account || account.status === 'archived') return 'unavailable'
      if (account.credentials?.oauthRefreshToken && account.credentials?.oauthIdToken) return 'ready'
      if (!window.electronAPI?.fetchAccountSnapshot) return 'unavailable'

      const mailboxPassword = account.mailboxPassword || account.password
      const hasMsOAuth = Boolean(account.msClientId && account.msRefreshToken)
      if (!mailboxPassword && !hasMsOAuth) {
        const message = '充值已完成；缺少邮箱密码或微软邮箱令牌，无法自动读取 OTP 获取 Codex OAuth 凭证'
        set((state) => ({ accounts: state.accounts.map((item) => item.id === id && item.credentials
          ? { ...item, credentials: { ...item.credentials, oauthError: message }, updatedAt: new Date().toISOString() }
          : item) }))
        await persistAccounts(get().accounts)
        return 'unavailable'
      }

      try {
        // Recharge and the initial Web login are independent from Codex OAuth.
        // After a Pro upgrade, retry the official PKCE flow using a fresh,
        // automatically received mailbox OTP. This path is protocol-only and
        // must never open a BrowserWindow from a batch worker.
        const result = await window.electronAPI.fetchAccountSnapshot(account.email, account.password, undefined, {
          mailboxPassword,
          openaiPassword: account.openaiPassword,
          totpSecret: account.totpSecret,
          msClientId: account.msClientId,
          msRefreshToken: account.msRefreshToken,
          provider: { ...currentProviderConfig('local'), method: 'local' },
          includeOAuth: true,
        })
        if (!result.success || !result.data) throw new Error(result.error || '充值后 OAuth 自动补全失败')
        // Partner completion is authoritative while OpenAI profile propagation can
        // lag for a short time. Never downgrade a locally confirmed Pro account to
        // Free just because the immediate post-login profile response is stale.
        if (/^pro(?:\b|_|-)/i.test(String(account.accountInfo?.planType || '')) && !/^pro(?:\b|_|-)/i.test(String(result.data.accountInfo.planType || ''))) {
          result.data.accountInfo.planType = account.accountInfo!.planType
          result.data.rechargeToken.account.planType = account.accountInfo!.planType
        }
        applySnapshotToStore(id, account.email, account.password, result.data, set, 'local')
        await persistAccounts(get().accounts)
        const updated = get().accounts.find((item) => item.id === id)
        return updated?.credentials?.oauthRefreshToken && updated.credentials.oauthIdToken ? 'ready' : 'pending'
      } catch (error) {
        const message = error instanceof Error ? error.message : '充值后 OAuth 自动补全失败'
        set((state) => ({ accounts: state.accounts.map((item) => item.id === id && item.credentials
          ? { ...item, credentials: { ...item.credentials, oauthError: message }, updatedAt: new Date().toISOString() }
          : item) }))
        await persistAccounts(get().accounts)
        return 'pending'
      }
    })()
    postRechargeOAuthFlights.set(id, flight)
    try {
      return await flight
    } finally {
      if (postRechargeOAuthFlights.get(id) === flight) postRechargeOAuthFlights.delete(id)
    }
  },

  ensureFreshAccessToken: async (id, minValidityMs = DEFAULT_ACCESS_TOKEN_MIN_VALIDITY_MS, force = false) => {
    const current = get().accounts.find((account) => account.id === id)
    if (!current || current.status === 'archived') throw new Error('当前账户不可用')
    const currentToken = current.credentials?.accessToken || ''
    if (!force && isAccessTokenFresh(currentToken, minValidityMs)) return currentToken

    const existingFlight = accessTokenRefreshFlights.get(id)
    if (existingFlight) return existingFlight

    const flight = (async () => {
      const latest = get().accounts.find((account) => account.id === id)
      if (!latest || latest.status === 'archived') throw new Error('当前账户不可用')
      const refreshCookie = latest.credentials?.refreshCookie
      if (!refreshCookie || !window.electronAPI?.resolveSessionToken) {
        throw new Error((latest.password || (latest.msClientId && latest.msRefreshToken))
          ? 'Web Session 已失效或缺失，请点击“更新资料”重新登录'
          : 'Access Token 已过期且没有 Web Session，请重新导入 Token')
      }
      const proxy = parseProxyPool(currentProviderConfig(latest.loginProvider).proxy)[0] || ''
      const result = await window.electronAPI.resolveSessionToken(refreshCookie, proxy)
      if (!result.success || !result.data) throw new Error(result.error || 'Web Session 续签失败')

      // Always persist a possibly rotated Session Cookie together with the new
      // AT before the caller starts another business request.
      const nextSortOrder = get().accounts.reduce(
        (maximum, account) => Math.max(maximum, account.sortOrder ?? -1),
        -1
      ) + 1
      const record = buildSessionRecord(result.data, latest, latest.id, nextSortOrder, latest.group || '')
      set((state) => ({ accounts: upsertRecord(state.accounts, record) }))
      await persistAccounts(get().accounts)
      return record.credentials?.accessToken || result.data.accessToken
    })()
    accessTokenRefreshFlights.set(id, flight)
    try {
      return await flight
    } finally {
      if (accessTokenRefreshFlights.get(id) === flight) accessTokenRefreshFlights.delete(id)
    }
  },

  refreshAccount: async (id): Promise<boolean> => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account || account.status === 'archived') return false
    set((state) => ({
      accounts: state.accounts.map((item) =>
        item.id === id ? { ...item, status: 'importing', error: undefined } : item
      ),
    }))

    // AT-only imports can refresh profile data while their Access Token remains
    // valid. Session-backed accounts additionally rotate/renew the Access Token.
    if (!account.credentials?.refreshCookie && isAccessTokenFresh(account.credentials?.accessToken || '', 0)) {
      try {
        const proxy = parseProxyPool(currentProviderConfig(account.loginProvider).proxy)[0] || ''
        const response = await window.electronAPI?.refreshAccountInfo(account.credentials!.accessToken, proxy)
        if (!response?.success || !response.data) throw new Error(response?.error || '账户资料刷新失败')
        await get().updateAccountInfo(id, response.data)
        return true
      } catch (error) {
        const message = error instanceof Error ? error.message : '账户资料刷新失败'
        set((state) => ({ accounts: state.accounts.map((item) => item.id === id
          ? { ...item, status: isExpired(item.accountInfo?.expiresAt || '') ? 'expired' : 'ready', error: message }
          : item) }))
        await persistAccounts(get().accounts)
        return false
      }
    }

    // Session-backed fast path uses the Token Manager single-flight so profile,
    // payment and recharge actions cannot renew the same session repeatedly.
    try {
      await get().ensureFreshAccessToken(id, 0, true)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : '会话刷新失败'
      if (!isInvalidSessionError(message)) {
        set((state) => ({
          accounts: state.accounts.map((item) => item.id === id
            ? {
                ...item,
                status: isExpired(item.accountInfo?.expiresAt || '')
                  ? 'expired'
                  : normalizeActiveStatus(account.status) || 'ready',
                error: `${message}；为避免重复发送 OTP，本次未执行完整重登`,
              }
            : item),
        }))
        await persistAccounts(get().accounts)
        return false
      }
    }

    // 慢路径：完整重登（第三方聚合服务，或本地协议登录——本地会再走一次邮箱 OTP）
    const hasMsOAuth = Boolean(account.msClientId && account.msRefreshToken)
    if (!account.password && !hasMsOAuth) {
      markImportFailure(account.email, account.credentials?.refreshCookie
        ? 'Web Session 已失效且没有账号密码，请重新导入 Token'
        : 'Access Token 已过期且没有 Web Session，请重新导入 Token', set)
      await persistAccounts(get().accounts)
      return false
    }
    return fetchAndStoreSnapshot(id, account.email, account.password, set, get, true, {
      mailboxPassword: account.mailboxPassword,
      openaiPassword: account.openaiPassword,
      totpSecret: account.totpSecret,
      msClientId: account.msClientId,
      msRefreshToken: account.msRefreshToken,
      provider: currentProviderConfig(hasMsOAuth ? 'local' : account.loginProvider),
    })
  },

  refreshCodexUsage: async (id): Promise<boolean> => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account || account.status === 'archived') return false
    const codexAccessToken = account.credentials?.oauthAccessToken
    const markError = async (message: string) => {
      set((state) => ({ accounts: state.accounts.map((item) => item.id === id
        ? { ...item, codexUsage: { ...(item.codexUsage || {}), fetchedAt: new Date().toISOString(), error: message } }
        : item) }))
      await persistAccounts(get().accounts)
    }
    if (!codexAccessToken) {
      await markError('该账户尚未取得 Codex OAuth Access Token，请先补全 OAuth')
      return false
    }
    if (!window.electronAPI?.getCodexUsage) {
      await markError('当前客户端不支持查询 Codex 额度，请更新到最新版本')
      return false
    }
    try {
      const proxy = parseProxyPool(currentProviderConfig(account.loginProvider).proxy)[0] || ''
      const result = await window.electronAPI.getCodexUsage(
        codexAccessToken,
        account.accountInfo?.accountId,
        proxy
      )
      if (!result.success || !result.data) throw new Error(result.error || 'Codex 额度查询失败')
      const usage: CodexUsage = { ...result.data, error: undefined, fetchedAt: result.data.fetchedAt || new Date().toISOString() }
      set((state) => ({ accounts: state.accounts.map((item) => item.id === id
        ? { ...item, codexUsage: usage, updatedAt: new Date().toISOString() }
        : item) }))
      await persistAccounts(get().accounts)
      return true
    } catch (error) {
      await markError(error instanceof Error ? error.message : 'Codex 额度查询失败')
      return false
    }
  },

  consumeCodexResetCredit: async (id, creditId): Promise<boolean> => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account || account.status === 'archived') return false
    const codexAccessToken = account.credentials?.oauthAccessToken
    if (!codexAccessToken) {
      set((state) => ({ accounts: state.accounts.map((item) => item.id === id
        ? { ...item, codexUsage: { ...(item.codexUsage || {}), fetchedAt: new Date().toISOString(), error: '该账户尚未取得 Codex OAuth Access Token，请先补全 OAuth' } }
        : item) }))
      await persistAccounts(get().accounts)
      return false
    }
    if (!window.electronAPI?.consumeCodexResetCredit || !window.electronAPI.getCodexUsage) return false
    try {
      const proxy = parseProxyPool(currentProviderConfig(account.loginProvider).proxy)[0] || ''
      const consumed = await window.electronAPI.consumeCodexResetCredit(
        codexAccessToken,
        account.accountInfo?.accountId,
        creditId,
        proxy,
      )
      if (!consumed.success) throw new Error(consumed.error || '使用 Codex 重置次数失败')
      // The reset endpoint mutates quota state. Always fetch a fresh snapshot so
      // the list reflects the post-reset windows and remaining reset count.
      const refreshed = await window.electronAPI.getCodexUsage(
        codexAccessToken,
        account.accountInfo?.accountId,
        proxy,
      )
      if (!refreshed.success || !refreshed.data) throw new Error(refreshed.error || '重置已提交，但额度刷新失败，请稍后重试')
      const usage: CodexUsage = { ...refreshed.data, error: undefined, fetchedAt: refreshed.data.fetchedAt || new Date().toISOString() }
      set((state) => ({ accounts: state.accounts.map((item) => item.id === id
        ? { ...item, codexUsage: usage, updatedAt: new Date().toISOString() }
        : item) }))
      await persistAccounts(get().accounts)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : '使用 Codex 重置次数失败'
      set((state) => ({ accounts: state.accounts.map((item) => item.id === id
        ? { ...item, codexUsage: { ...(item.codexUsage || {}), fetchedAt: new Date().toISOString(), error: message } }
        : item) }))
      await persistAccounts(get().accounts)
      return false
    }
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
              mailboxPassword: metadata.mailboxPassword?.trim() || account.mailboxPassword,
              openaiPassword: metadata.openaiPassword?.trim() || account.openaiPassword,
              msClientId: metadata.msClientId?.trim() || account.msClientId,
              msRefreshToken: metadata.msRefreshToken?.trim() || account.msRefreshToken,
              updatedAt: new Date().toISOString(),
            }
          : account
      ),
    }))
    await persistAccounts(get().accounts)
  },

  updateAccountGroup: async (ids, group) => {
    const targetIds = new Set(ids.filter(Boolean))
    if (!targetIds.size) return 0
    const normalizedGroup = group.trim()
    const now = new Date().toISOString()
    let changed = 0
    const accounts = get().accounts.map((account) => {
      if (!targetIds.has(account.id) || account.group === normalizedGroup) return account
      changed += 1
      return { ...account, group: normalizedGroup, updatedAt: now }
    })
    if (!changed) return 0
    set({ accounts })
    await persistAccounts(accounts)
    return changed
  },

  createPaymentLink: async (id, options = { plan: 'plus', region: 'PH' }) => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account) throw new Error('未找到当前账户')
    if (account.status === 'archived') throw new Error('请先恢复归档账户，再生成支付链接')
    if (!window.electronAPI) throw new Error('请在 Electron 桌面端中生成支付链接')
    const proxy = parseProxyPool(currentProviderConfig(account.loginProvider).proxy)[0] || ''
    let accessToken = await get().ensureFreshAccessToken(id)
    let result = await window.electronAPI.createPhilippinesPaymentLink(accessToken, proxy, options)
    // A token can be revoked before its JWT exp. Renew once on a definitive
    // authentication error, but never loop or trigger OTP from this action.
    if (!result.success && isInvalidSessionError(result.error || '')) {
      accessToken = await get().ensureFreshAccessToken(id, 0, true)
      result = await window.electronAPI.createPhilippinesPaymentLink(accessToken, proxy, options)
    }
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

  archiveAccount: async (id, metadata) => {
    const account = get().accounts.find((item) => item.id === id)
    if (!account || account.status === 'archived' || account.status === 'importing') return false
    const now = new Date().toISOString()
    const accounts = get().accounts.map((item) => item.id === id
      ? {
          ...item,
          status: 'archived' as const,
          statusBeforeArchive: normalizeActiveStatus(item.status) || 'idle',
          archivedAt: now,
          group: metadata?.group?.trim() || item.group || '',
          note: metadata?.note === undefined ? item.note : metadata.note.trim(),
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

  archiveAccounts: async (ids, metadata) => {
    const targetIds = new Set(ids.filter(Boolean))
    if (!targetIds.size) return 0
    const now = new Date().toISOString()
    const archiveGroup = metadata?.group?.trim() || ''
    const archiveNote = metadata?.note?.trim() || ''
    let changed = 0
    const accounts = get().accounts.map((item) => {
      if (!targetIds.has(item.id) || item.status === 'archived' || item.status === 'importing') return item
      changed += 1
      return {
        ...item,
        status: 'archived' as const,
        statusBeforeArchive: normalizeActiveStatus(item.status) || 'idle',
        archivedAt: now,
        group: archiveGroup || item.group || '',
        note: archiveNote
          ? [item.note?.trim(), `归档备注：${archiveNote}`].filter(Boolean).join('\n')
          : item.note,
        updatedAt: now,
      }
    })
    if (!changed) return 0
    const selected = get().selectedAccountId
    set({ accounts, selectedAccountId: selected && accounts.find((item) => item.id === selected && item.status !== 'archived') ? selected : accounts.find((item) => item.status !== 'archived')?.id || null })
    await persistAccounts(accounts)
    return changed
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

  restoreAccounts: async (ids) => {
    const targetIds = new Set(ids.filter(Boolean))
    const restorable = get().accounts.filter((account) => targetIds.has(account.id) && account.status === 'archived')
    if (!restorable.length) return 0
    const restorableIds = new Set(restorable.map((account) => account.id))
    const now = new Date().toISOString()
    const accounts = get().accounts.map((account) => restorableIds.has(account.id)
      ? {
          ...account,
          status: getRestoredStatus(account),
          statusBeforeArchive: undefined,
          archivedAt: undefined,
          updatedAt: now,
        }
      : account)
    set({ accounts, selectedAccountId: restorable[0].id })
    await persistAccounts(accounts)
    return restorable.length
  },

  archiveAllAccounts: async (metadata) => {
    const now = new Date().toISOString()
    const archivable = get().accounts.filter((item) => item.status !== 'archived' && item.status !== 'importing')
    if (!archivable.length) return 0
    const ids = new Set(archivable.map((item) => item.id))
    const archiveGroup = metadata?.group?.trim() || ''
    const archiveNote = metadata?.note?.trim() || ''
    const accounts = get().accounts.map((item) => ids.has(item.id)
      ? {
          ...item,
          status: 'archived' as const,
          statusBeforeArchive: normalizeActiveStatus(item.status) || 'idle',
          archivedAt: now,
          group: archiveGroup || item.group || '',
          note: archiveNote
            ? [item.note?.trim(), `归档备注：${archiveNote}`].filter(Boolean).join('\n')
            : item.note,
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
    if (window.electronAPI?.deleteAccounts) {
      const result = await window.electronAPI.deleteAccounts(existingIds)
      if (!result.success) throw new Error(result.error || '永久删除账户失败')
    }
    existingIds.forEach((id) => {
      persistedAccountReferences.delete(id)
      pendingSave.delete(id)
    })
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
    if (!window.electronAPI) await persistAccounts(remaining)
    if (window.electronAPI) {
      await Promise.allSettled(existingIds.map((id) => window.electronAPI!.clearBrowserProfile(id)))
    }
    return existingIds.length
  },

  removeAccount: async (id) => {
    await get().removeAccounts([id])
  },

  upsertRechargeJob: async (id, job) => {
    const now = new Date().toISOString()
    set((state) => ({
      accounts: state.accounts.map((account) => {
        if (account.id !== id) return account
        const history = Array.isArray(account.rechargeJobs) ? account.rechargeJobs : []
        const existing = history.find((item) => item.job_id === job.job_id)
        const mergedJob = existing
          ? { ...existing, ...job, logs: mergeRechargeLogs(existing.logs, job.logs) }
          : job
        const rechargeJobs = existing
          ? history.map((item) => item.job_id === job.job_id ? mergedJob : item)
          : [mergedJob, ...history].slice(0, 100)
        if (mergedJob.status !== 'succeeded') return { ...account, rechargeJobs, updatedAt: now }
        const normalizedPlan = mergedJob.plan.startsWith('pro') ? 'pro' : mergedJob.plan
        return {
          ...account,
          rechargeJobs,
          accountInfo: account.accountInfo ? { ...account.accountInfo, planType: normalizedPlan, fetchedAt: now } : account.accountInfo,
          rechargeToken: account.rechargeToken
            ? { ...account.rechargeToken, account: { ...account.rechargeToken.account, planType: normalizedPlan } }
            : account.rechargeToken,
          updatedAt: now,
        }
      }),
    }))
    await persistAccounts(get().accounts)
  },

  updateAccountInfo: async (id, info, credentials) => {
    set((state) => ({
      accounts: state.accounts.map((account) => account.id === id
        ? {
            ...account,
            accountInfo: info,
            credentials: credentials ? { ...account.credentials, ...credentials } : account.credentials,
            rechargeToken: account.rechargeToken
              ? { ...account.rechargeToken, accessToken: credentials?.accessToken || account.rechargeToken.accessToken,
                  sessionToken: credentials?.refreshCookie || account.rechargeToken.sessionToken,
                  account: { ...account.rechargeToken.account, planType: info.planType } }
              : account.rechargeToken,
            updatedAt: new Date().toISOString(),
          }
        : account),
    }))
    await persistAccounts(get().accounts)
  },

  selectAccount: (id) => {
    set({ selectedAccountId: id })
    if (id) void hydrateAccountHistory(id, set)
  },
}))

function chunkItems<T>(items: T[], size: number) {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

async function hydrateAccountHistory(id: string, set: StoreApi<AccountStore>['setState']) {
  const result = await window.electronAPI?.getAccount?.(id).catch(() => undefined)
  if (!result?.success || !result.data) return
  const detail = result.data
  set((state) => ({
    accounts: state.accounts.map((account) => account.id === id
      ? {
          ...account,
          paymentLinks: detail.paymentLinks || [],
          rechargeJobs: detail.rechargeJobs || [],
        }
      : account),
  }))
}

function markImportFailure(
  id: string,
  error: string,
  set: StoreApi<AccountStore>['setState']
) {
  markImportFailures([{ id, error }], set)
}

function markImportFailures(
  failures: Array<{ id: string; error: string }>,
  set: StoreApi<AccountStore>['setState']
) {
  applyImportResultsToStore([], failures, set)
}

function patchAccountImportItems(
  items: AccountImportProgressItem[] | undefined,
  patches: Map<string, Partial<AccountImportProgressItem>>,
  runningTickMs = 0
) {
  if (!items?.length || (!patches.size && !runningTickMs)) return items
  return items.map((item) => {
    const patch = patches.get(item.id)
    if (patch) return { ...item, ...patch }
    return runningTickMs && item.status === 'running'
      ? { ...item, elapsedMs: item.elapsedMs + runningTickMs }
      : item
  })
}

function enqueueProfileEnrichment(items: ProfileEnrichmentTask[]) {
  for (const item of items) {
    if (item.id && item.accessToken) profileEnrichmentQueue.set(item.id, item)
  }
  drainProfileEnrichmentQueue()
}

function drainProfileEnrichmentQueue() {
  if (!window.electronAPI?.refreshAccountInfo) return
  const configured = useSettingsStore.getState().importSettings.concurrency
  // Profile endpoints are ordinary authenticated reads and do not consume the
  // sensitive OpenAI login/OTP-send gate. They can safely run wider than login.
  const limit = Math.min(24, Math.max(4, configured * 2))
  while (profileEnrichmentActive < limit && profileEnrichmentQueue.size) {
    const entry = profileEnrichmentQueue.entries().next().value as [string, ProfileEnrichmentTask] | undefined
    if (!entry) return
    const [id, item] = entry
    profileEnrichmentQueue.delete(id)
    profileEnrichmentActive += 1
    void enrichAccountProfile(item).finally(() => {
      profileEnrichmentActive = Math.max(0, profileEnrichmentActive - 1)
      drainProfileEnrichmentQueue()
    })
  }
}

async function enrichAccountProfile(item: ProfileEnrichmentTask) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await window.electronAPI!.refreshAccountInfo(item.accessToken, item.proxy).catch((error) => ({
      success: false,
      data: undefined,
      error: error instanceof Error ? error.message : '账户资料获取失败',
    }))
    if (response.success && response.data) {
      queueProfileEnrichmentUpdate({ id: item.id, accessToken: item.accessToken, info: response.data })
      return
    }
    if (attempt < 2) await wait(attempt === 0 ? 1_500 : 4_000)
  }
}

function queueProfileEnrichmentUpdate(update: ProfileEnrichmentUpdate) {
  profileEnrichmentUpdates.set(update.id, update)
  if (profileEnrichmentFlushTimer) return
  profileEnrichmentFlushTimer = setTimeout(() => {
    profileEnrichmentFlushTimer = null
    void flushProfileEnrichmentUpdates()
  }, 100)
}

async function flushProfileEnrichmentUpdates() {
  if (!profileEnrichmentUpdates.size) return
  const updates = new Map(profileEnrichmentUpdates)
  profileEnrichmentUpdates.clear()
  const changed: AccountRecord[] = []
  useAccountStore.setState((state) => ({
    accounts: state.accounts.map((account) => {
      const update = updates.get(account.id)
      if (!update || account.credentials?.accessToken !== update.accessToken) return account
      const next: AccountRecord = {
        ...account,
        accountInfo: update.info,
        rechargeToken: account.rechargeToken
          ? { ...account.rechargeToken, account: { ...account.rechargeToken.account, planType: update.info.planType } }
          : account.rechargeToken,
        updatedAt: new Date().toISOString(),
      }
      changed.push(next)
      return next
    }),
  }))
  if (changed.length) await persistAccounts(changed)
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
  persist = true,
  extra?: SingleFetchExtra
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
    const result = await window.electronAPI.fetchAccountSnapshot(email, password, undefined, extra)
    if (!result.success || !result.data) throw new Error(result.error || '接口未返回账户数据')
    applySnapshotToStore(id, email, password, result.data, set, extra?.provider?.method)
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
  set: StoreApi<AccountStore>['setState'],
  provider?: LoginProviderConfig['method']
) {
  applySnapshotsToStore([{ id, email, password, snapshot: value }], set, provider)
}

function applySnapshotsToStore(
  updates: ImportedSnapshotUpdate[],
  set: StoreApi<AccountStore>['setState'],
  provider?: LoginProviderConfig['method']
) {
  applyImportResultsToStore(updates, [], set, provider)
}

function applyImportResultsToStore(
  updates: ImportedSnapshotUpdate[],
  failures: ImportedFailureUpdate[],
  set: StoreApi<AccountStore>['setState'],
  provider?: LoginProviderConfig['method']
): AccountRecord[] {
  if (!updates.length && !failures.length) return []
  const now = new Date().toISOString()
  const byId = new Map(updates.map((update) => [update.id.toLowerCase(), {
    ...update,
    snapshot: normalizeSnapshot(update.snapshot, update.email),
  }]))
  const failuresById = new Map(failures.map((item) => [item.id.toLowerCase(), item]))
  const changed: AccountRecord[] = []
  set((state) => ({
    accounts: state.accounts.map((item) => {
      const update = byId.get(item.id)
      if (update) {
        const rotatedMsRefreshToken = update.snapshot.credentials.msRefreshToken
        const registeredPassword = update.snapshot.credentials.registeredPassword
        const newlyRegistered = Boolean(
          update.snapshot.credentials.newlyRegistered
          || update.snapshot.credentials.registrationStatus === 'newly_registered'
        )
        const resolvedRegStatus = newlyRegistered
          ? 'newly_registered'
          : (update.snapshot.credentials.registrationStatus && update.snapshot.credentials.registrationStatus !== 'unknown'
            ? update.snapshot.credentials.registrationStatus
            : (item.registrationStatus || (provider === 'local' ? 'existing' : undefined)))
        const next: AccountRecord = {
            ...item,
            email: update.snapshot.accountInfo.email || update.email,
            password: update.password || item.password || registeredPassword || '',
            openaiPassword: registeredPassword || item.openaiPassword,
            msRefreshToken: rotatedMsRefreshToken || item.msRefreshToken,
            registrationStatus: resolvedRegStatus,
            registeredAt: newlyRegistered ? (item.registeredAt || now) : item.registeredAt,
            lastErrorStage: undefined,
            loginProvider: provider || item.loginProvider,
            credentials: update.snapshot.credentials,
            accountInfo: update.snapshot.accountInfo,
            rechargeToken: update.snapshot.rechargeToken,
            updatedAt: now,
            status: item.status === 'archived'
              ? 'archived'
              : (isExpired(update.snapshot.accountInfo.expiresAt) ? 'expired' : 'ready'),
            error: undefined,
          }
        changed.push(next)
        return next
      }
      const failure = failuresById.get(item.id)
      if (!failure) return item
      const next: AccountRecord = {
        ...item,
        status: 'error',
        error: failure.error,
        msRefreshToken: failure.msRefreshToken || item.msRefreshToken,
        openaiPassword: failure.registeredPassword || item.openaiPassword,
        registrationStatus: (failure.registrationStatus && failure.registrationStatus !== 'unknown')
          ? failure.registrationStatus
          : item.registrationStatus,
        lastErrorStage: failure.failedStage || item.lastErrorStage,
        updatedAt: now,
      }
      changed.push(next)
      return next
    }),
  }))
  return changed
}

function updateOAuthImportSummary(
  imported: Array<{ email: string }>,
  set: StoreApi<AccountStore>['setState'],
  get: StoreApi<AccountStore>['getState']
) {
  const importedIds = new Set(imported.map(({ email }) => email.toLowerCase()))
  const candidates = get().accounts
    .filter((account) => importedIds.has(account.id) && account.status === 'ready' && account.credentials?.accessToken)
  const ready = candidates.filter(
    (account) => account.credentials?.oauthRefreshToken && account.credentials?.oauthIdToken
  ).length
  set((state) => ({ importProgress: {
    ...state.importProgress,
    stage: 'oauth',
    active: 0,
    oauthTotal: candidates.length,
    oauthCurrent: candidates.length,
    oauthSucceeded: ready,
    oauthFailed: candidates.length - ready,
  } }))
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
  // 确定性错误直接快速失败，避免白白占用重试轮次与并发槽位
  if (/Refresh Token\s*(?:已失效|无效)|client_id\s*无效|要求绑定手机号|人机验证|不支持\s*OpenAI|限制注册|停用或封禁|要求\s*GPT\s*密码|只提供邮箱密码|邮箱或密码错误|未开启自动注册|任务已取消/i.test(message)) {
    return false
  }
  return /超时|内部错误|网络|暂时|繁忙|限流|风控|连接失败|连接被远端中断|ERR_CONNECTION_|ECONNRESET|未返回\s*Access Token|HTTP\s*(?:429|5\d\d)|AADSTS50196|AADSTS90033|fetch|Cloudflare|浏览器验证|验证码无效或已过期|会话已过期|curl\s*\d+|TLS/i.test(message)
}

function wait(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

function normalizeSnapshot(snapshot: AccountSnapshot, fallbackEmail: string): AccountSnapshot {
  const email = snapshot.accountInfo.email || snapshot.credentials.email || fallbackEmail
  const now = new Date().toISOString()
  return {
    ...snapshot,
    credentials: {
      ...snapshot.credentials,
      email,
      accessTokenExpiresAt: snapshot.credentials.accessTokenExpiresAt || tokenExpiresAt(snapshot.credentials.accessToken),
      lastRefreshedAt: snapshot.credentials.lastRefreshedAt || now,
    },
    accountInfo: { ...snapshot.accountInfo, email },
    rechargeToken: {
      ...snapshot.rechargeToken,
      user: { ...snapshot.rechargeToken.user, email },
    },
  }
}

/**
 * 由「会话令牌换取结果」构建账号记录。
 * saveSessionCredential 与 refreshAccount 快路径共用，避免两处重复映射逻辑。
 * 纯函数：不触碰 store；`...existing` 保留邮箱密码 / GPT 密码等既有字段。
 */
function buildSessionRecord(
  session: CredentialSessionResult,
  existing: AccountRecord | undefined,
  id: string,
  nextSortOrder: number,
  requestedGroup = ''
): AccountRecord {
  const claims = parseJwtPayload(session.accessToken)
  const email = String(session.user.email || '').trim().toLowerCase()
  const accountId = String(session.account.id || '')
  const now = new Date().toISOString()
  const expires = session.accessTokenExpiresAt || epochToIso(claims.exp) || session.expires || ''
  const accountInfo = {
    ...existing?.accountInfo,
    email,
    name: session.user.name || '',
    userId: session.user.id || String(claims.sub || ''),
    accountId,
    planType: session.account.planType || 'free',
    planTypeSource: session.account.planTypeSource || 'unknown',
    emailVerified: true,
    sessionId: String(claims.session_id || ''),
    issuedAt: epochToIso(claims.iat),
    expiresAt: expires,
    fetchedAt: now,
    warnings: session.warnings || [],
  }
  return {
    ...existing,
    id,
    email: email || existing?.email || accountId,
    password: existing?.password || '',
    sortOrder: existing?.sortOrder ?? nextSortOrder,
    group: requestedGroup.trim() || existing?.group || '',
    importedAt: existing?.importedAt || now,
    updatedAt: now,
    credentials: {
      ...existing?.credentials,
      email,
      accessToken: session.accessToken,
      refreshCookie: session.sessionToken,
      oauthAccessToken: session.oauthAccessToken || existing?.credentials?.oauthAccessToken,
      oauthRefreshToken: session.oauthRefreshToken || existing?.credentials?.oauthRefreshToken,
      oauthIdToken: session.oauthIdToken || existing?.credentials?.oauthIdToken,
      oauthExpiresAt: session.oauthExpiresAt || existing?.credentials?.oauthExpiresAt,
      oauthLastRefreshedAt: session.oauthAccessToken ? now : existing?.credentials?.oauthLastRefreshedAt,
      oauthError: session.oauthError || '',
      accessTokenExpiresAt: expires,
      sessionExpiresAt: session.sessionExpiresAt || existing?.credentials?.sessionExpiresAt,
      lastRefreshedAt: now,
      apiKey: existing?.credentials?.apiKey || '',
    },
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
}

function buildTokenImportRecord(
  snapshotValue: AccountSnapshot,
  existing: AccountRecord | undefined,
  nextSortOrder: number,
  requestedGroup = ''
): AccountRecord {
  const snapshot = normalizeSnapshot(snapshotValue, snapshotValue.accountInfo.email)
  const email = snapshot.accountInfo.email.trim().toLowerCase()
  const now = new Date().toISOString()
  const refreshCookie = snapshot.credentials.refreshCookie || existing?.credentials?.refreshCookie || ''
  const credentials = { ...existing?.credentials, ...snapshot.credentials, email, refreshCookie }
  const rechargeToken = {
    ...snapshot.rechargeToken,
    sessionToken: snapshot.rechargeToken.sessionToken || refreshCookie,
    user: { ...snapshot.rechargeToken.user, email },
  }
  const oauthOnly = Boolean(credentials.oauthRefreshToken && !credentials.accessToken)
  return {
    ...existing,
    id: existing?.id || email,
    email,
    password: existing?.password || '',
    sortOrder: existing?.sortOrder ?? nextSortOrder,
    group: requestedGroup || existing?.group || '',
    importedAt: existing?.importedAt || now,
    updatedAt: now,
    credentials,
    accountInfo: snapshot.accountInfo,
    rechargeToken,
    // A Codex RT can rotate a short-lived OAuth AT, so its OAuth expiry must
    // not make the account disappear from the active list.
    status: existing?.status === 'archived' ? 'archived' : (oauthOnly || !isExpired(snapshot.accountInfo.expiresAt) ? 'ready' : 'expired'),
    error: undefined,
  }
}

/** Build a durable account snapshot from a Codex OAuth RT refresh response.
 *
 * OAuth access tokens are deliberately stored in oauthAccessToken only. They
 * are not interchangeable with ChatGPT Web access tokens used for checkout
 * and profile endpoints, so this path never overwrites credentials.accessToken.
 */
function buildOAuthRefreshSnapshot(
  fallbackEmail: string,
  entry: { email: string; oauthRefreshToken?: string },
  response: { accessToken: string; refreshToken: string; idToken: string; expiresAt?: string }
): AccountSnapshot {
  const claims = parseJwtPayload(response.idToken || response.accessToken)
  const profile = asRecordValue(claims['https://api.openai.com/profile'])
  const auth = asRecordValue(claims['https://api.openai.com/auth'])
  const email = String(profile.email || claims.email || entry.email || fallbackEmail).trim().toLowerCase()
  const accountId = String(auth.chatgpt_account_id || claims.chatgpt_account_id || '')
  const userId = String(auth.chatgpt_user_id || claims.sub || '')
  const planType = String(auth.chatgpt_plan_type || claims.chatgpt_plan_type || 'unknown')
  const now = new Date().toISOString()
  const expiresAt = response.expiresAt || epochToIso(claims.exp)
  const credentials: AccountCredentials = {
    email,
    // Keep Web accessToken empty: an OAuth/Codex AT must not be sent to the
    // ChatGPT Web endpoints or used to create a recharge payment token.
    accessToken: '',
    accessTokenExpiresAt: '',
    sessionExpiresAt: '',
    lastRefreshedAt: now,
    refreshCookie: '',
    oauthAccessToken: response.accessToken,
    oauthRefreshToken: response.refreshToken || entry.oauthRefreshToken || '',
    oauthIdToken: response.idToken || '',
    oauthExpiresAt: expiresAt,
    oauthLastRefreshedAt: now,
    oauthError: '',
    apiKey: '',
  }
  const accountInfo: AccountInfo = {
    email,
    name: String(profile.name || email.split('@')[0] || ''),
    userId,
    accountId,
    planType,
    planTypeSource: planType === 'unknown' ? 'unknown' : 'token',
    emailVerified: Boolean(profile.email_verified),
    sessionId: String(claims.session_id || ''),
    issuedAt: epochToIso(claims.iat),
    expiresAt,
    fetchedAt: now,
    warnings: ['已通过 Codex OAuth Refresh Token 获取凭证；Web 登录会话尚未建立。'],
  }
  return {
    credentials,
    accountInfo,
    rechargeToken: {
      user: { id: userId, name: accountInfo.name, email, image: null, picture: null, idp: 'auth0', iat: typeof claims.iat === 'number' ? claims.iat : undefined, mfa: false },
      expires: expiresAt,
      accessToken: '',
      authProvider: 'auth0',
      sessionToken: '',
      account: { id: accountId, planType, structure: 'personal', workspaceType: 'personal' },
    },
  }
}

function asRecordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function currentProviderConfig(preferredMethod?: LoginProviderConfig['method']): LoginProviderConfig {
  const settings = useSettingsStore.getState().importSettings
  return {
    method: preferredMethod || settings.loginMethod,
    proxy: settings.proxy,
    localServiceUrl: settings.localServiceUrl,
    concurrency: settings.concurrency,
    openaiConcurrency: settings.openaiConcurrency,
  }
}

function hasCredentialInputChanged(
  existing: AccountRecord | undefined,
  entry: { password: string; mailboxPassword?: string; openaiPassword?: string; msClientId?: string; msRefreshToken?: string }
) {
  if (!existing) return true
  return existing.password !== entry.password ||
    Boolean(entry.mailboxPassword && entry.mailboxPassword !== existing.mailboxPassword) ||
    Boolean(entry.openaiPassword && entry.openaiPassword !== existing.openaiPassword) ||
    Boolean(entry.msClientId && entry.msClientId !== existing.msClientId) ||
    Boolean(entry.msRefreshToken && entry.msRefreshToken !== existing.msRefreshToken)
}

function isInvalidSessionError(message: string) {
  return /(?:HTTP\s*)?(?:401|403)|失效|缺失|无权|unauthori[sz]ed|forbidden|invalid\s*session/i.test(message)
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
  const accessTokenExpiresAt = record.credentials?.accessToken
    ? tokenExpiresAt(record.credentials.accessToken) || record.credentials.accessTokenExpiresAt || record.accountInfo?.expiresAt || ''
    : record.credentials?.accessTokenExpiresAt || record.accountInfo?.expiresAt || ''
  const credentials = record.credentials
    ? {
        ...record.credentials,
        accessTokenExpiresAt,
      }
    : record.credentials
  const accountInfo = record.accountInfo
    ? { ...record.accountInfo, expiresAt: accessTokenExpiresAt || record.accountInfo.expiresAt }
    : record.accountInfo
  const expiresAt = accessTokenExpiresAt || record.rechargeToken?.expires || ''
  const rechargeToken = credentials?.accessToken && accountInfo &&
    (
      !record.rechargeToken?.accessToken ||
      !record.rechargeToken?.sessionToken ||
      record.rechargeToken.accessToken !== credentials.accessToken ||
      record.rechargeToken.expires !== accessTokenExpiresAt
    )
    ? buildRechargeTokenFromRecord({ ...record, credentials, accountInfo })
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
    credentials,
    accountInfo,
    id: record.id || record.email.toLowerCase(),
    displayName: record.displayName || '',
    group: record.group || '',
    note: record.note || '',
    ...(Array.isArray(record.paymentLinks) ? { paymentLinks: record.paymentLinks } : {}),
    ...(Array.isArray(record.rechargeJobs) ? { rechargeJobs: record.rechargeJobs } : {}),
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
    record.accountInfo &&
    record.rechargeToken?.accessToken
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

function isExpired(iso: string) {
  if (!iso) return false
  const timestamp = Date.parse(iso)
  return Number.isFinite(timestamp) && timestamp <= Date.now()
}

function mergeRechargeLogs(
  current: PartnerRechargeJob['logs'],
  incoming: PartnerRechargeJob['logs']
) {
  if (!incoming?.length) return current
  const byId = new Map((current || []).map((log) => [log.id, log]))
  incoming.forEach((log) => byId.set(log.id, log))
  return [...byId.values()].sort((left, right) => left.id - right.id)
}

function epochToIso(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : ''
}

async function persistAccounts(accounts: AccountRecord[]) {
  if (!window.electronAPI) {
    localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(accounts))
    return
  }
  // Zustand preserves object identity for untouched rows. Only queue records
  // whose object changed, so a single refresh does not serialize and send the
  // complete account library to PostgreSQL.
  for (const account of accounts) {
    if (persistedAccountReferences.get(account.id) !== account) pendingSave.set(account.id, account)
  }
  if (!pendingSave.size) return
  if (!saveDrain) {
    let failed = false
    saveDrain = (async () => {
      while (pendingSave.size) {
        const snapshot = [...pendingSave.values()].slice(0, 500)
        snapshot.forEach((account) => pendingSave.delete(account.id))
        const result = await window.electronAPI!.saveAccounts(snapshot)
        if (!result.success) {
          snapshot.forEach((account) => {
            if (!pendingSave.has(account.id)) pendingSave.set(account.id, account)
          })
          throw new Error(result.error || '保存失败')
        }
        snapshot.forEach((account) => persistedAccountReferences.set(account.id, account))
        persistenceRetryAttempt = 0
        // Give rendering and input a chance between large database batches.
        if (pendingSave.size) await wait(0)
      }
    })().catch((error) => {
      failed = true
      console.error('Failed to persist accounts', error)
      if (!persistenceRetryTimer) {
        const delayMs = Math.min(30_000, 2_000 * 2 ** Math.min(persistenceRetryAttempt, 4))
        persistenceRetryAttempt += 1
        persistenceRetryTimer = setTimeout(() => {
          persistenceRetryTimer = null
          void persistAccounts(useAccountStore.getState().accounts)
        }, delayMs)
      }
    }).finally(() => {
      saveDrain = null
      if (!failed && pendingSave.size) void persistAccounts(useAccountStore.getState().accounts)
    })
  }
  await saveDrain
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

async function savePendingImportCheckpoint(checkpoint: PendingImportCheckpoint) {
  if (!window.electronAPI?.saveSetting) return
  const result = await window.electronAPI.saveSetting(PENDING_IMPORT_CHECKPOINT_KEY, checkpoint)
  if (!result.success) throw new Error(result.error || '无法保存导入恢复点，请检查账户数据库')
}

async function clearPendingImportCheckpoint() {
  if (!window.electronAPI?.saveSetting) return
  const result = await window.electronAPI.saveSetting(PENDING_IMPORT_CHECKPOINT_KEY, null)
  if (!result.success) console.error('Failed to clear pending import checkpoint', result.error)
}

function schedulePendingImportResume() {
  if (importCheckpointChecked || !window.electronAPI?.getSetting) return
  importCheckpointChecked = true
  setTimeout(() => {
    void (async () => {
      const result = await window.electronAPI!.getSetting<PendingImportCheckpoint>(PENDING_IMPORT_CHECKPOINT_KEY)
      const checkpoint = result.success ? result.data : undefined
      if (
        !checkpoint ||
        typeof checkpoint.raw !== 'string' ||
        !checkpoint.raw.trim() ||
        useAccountStore.getState().importProgress.running
      ) return
      try {
        await useAccountStore.getState().importAccounts(
          checkpoint.raw,
          typeof checkpoint.group === 'string' ? checkpoint.group : '',
          Boolean(checkpoint.includeOAuth)
        )
      } catch (error) {
        console.error('Failed to resume pending account import', error)
      }
    })()
  }, 1_000)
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

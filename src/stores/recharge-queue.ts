import { create } from 'zustand'
import type { AccountRecord, PartnerPlan, PartnerRechargeJob, RechargeBatch, RechargeChargeStrategy, RechargeQueueItem } from '../types'
import type { AutoRefundPolicy } from '../types/refund'
import { useAccountStore } from './account'
import { useSettingsStore } from './settings'
import {
  allRechargeItemsTerminal,
  classifyRechargeFailure,
  isRechargeBatchTerminal,
  type RechargeQueueFailure,
  rechargeBatchStats,
  rechargeQueueWorkerKey,
  selectDispatchableRechargeBatch,
  selectRunnableRechargeItems,
} from '../lib/recharge-queue-policy'

const WEB_STORAGE_KEY = 'gpt_account_manager_recharge_queue_v1'
const TERMINAL_ITEM_STATUSES = new Set(['succeeded', 'failed', 'needs_attention', 'cancelled'])
const WAITING_ITEM_STATUSES = new Set(['queued', 'waiting_capacity', 'waiting_server_slot'])

interface RechargeQueueStore {
  batches: RechargeBatch[]
  selectedBatchId: string | null
  hydrated: boolean
  hydrate: () => Promise<void>
  enqueue: (accounts: AccountRecord[], plan: PartnerPlan, concurrency: number, chargeStrategy?: RechargeChargeStrategy, autoRefund?: AutoRefundPolicy) => Promise<string>
  selectBatch: (id: string) => void
  pauseBatch: (id: string) => void
  resumeBatch: (id: string) => void
  updateBatchConcurrency: (id: string, concurrency: number) => void
  cancelWaiting: (id: string) => void
  retryFailed: (id: string) => void
  clearFinished: () => Promise<number>
}

const activeWorkers = new Set<string>()
const POST_RECHARGE_OAUTH_CONCURRENCY = 2
const activePostRechargeOAuth = new Set<string>()
const queuedPostRechargeOAuth = new Map<string, { batchId: string; itemId: string; accountId: string }>()
let postRechargeOAuthPumpScheduled = false
const pendingPersist = new Map<string, RechargeBatch>()
let persistTimer: ReturnType<typeof setTimeout> | null = null
let persistFlight: Promise<void> | null = null
let persistRetryTimer: ReturnType<typeof setTimeout> | null = null
let pumpScheduled = false
let retryWakeTimer: ReturnType<typeof setTimeout> | null = null

export const useRechargeQueueStore = create<RechargeQueueStore>((set, get) => ({
  batches: [],
  selectedBatchId: null,
  hydrated: false,

  hydrate: async () => {
    if (get().hydrated) return
    let batches: RechargeBatch[] = []
    if (window.electronAPI?.loadRechargeBatches) {
      const result = await window.electronAPI.loadRechargeBatches()
      if (result.success && Array.isArray(result.data)) batches = result.data
    } else {
      batches = readWebQueue()
    }
    const interruptedIds = new Set(batches.filter((batch) => batch.items.some((item) =>
      item.status === 'preparing' || item.status === 'submitting' || (item.status === 'running' && !item.jobId)
    )).map((batch) => batch.id))
    const recovered = batches.map(recoverBatch).sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    const selected = recovered.find((batch) => !isRechargeBatchTerminal(batch)) || recovered[0]
    set({ batches: recovered, selectedBatchId: selected?.id || null, hydrated: true })
    recovered.filter((batch) => interruptedIds.has(batch.id)).forEach(queuePersist)
    recovered.forEach((batch) => batch.items
      .filter((item) => item.oauthStatus === 'queued' || item.oauthStatus === 'running')
      .forEach((item) => schedulePostRechargeOAuth(batch.id, item.id, item.accountId)))
    schedulePump()
  },

  enqueue: async (accounts, plan, concurrency, chargeStrategy = 'oaics', autoRefund) => {
    const refundPolicy = normalizeAutoRefundPolicy(autoRefund)
    const now = new Date().toISOString()
    const batchId = `recharge-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`
    const batchStamp = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`
    const batch: RechargeBatch = {
      id: batchId,
      ...(refundPolicy ? { autoRefund: refundPolicy } : {}),
      plan: plan.plan,
      planLabel: plan.plan_label,
      region: plan.region,
      chargeStrategy,
      currency: plan.currency,
      estimatedAmountMinor: plan.estimated_amount_minor,
      concurrency: clampConcurrency(concurrency),
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      items: accounts.map((account, index) => ({
        id: `${batchId}-${index + 1}`,
        batchId,
        accountId: account.id,
        email: account.email,
        sortOrder: index,
        status: 'queued',
        stage: '等待开始',
        progressPercent: 0,
        externalOrderId: `gptam-${batchStamp}-${index + 1}`,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      })),
    }
    set((state) => ({ batches: [batch, ...state.batches], selectedBatchId: batch.id }))
    try {
      await persistBatchNow(batch)
    } catch (error) {
      // A batch must never begin dispatching before its durable intent is saved.
      // Roll back the optimistic in-memory insertion when persistence fails.
      set((state) => {
        const batches = state.batches.filter((value) => value.id !== batch.id)
        return { batches, selectedBatchId: state.selectedBatchId === batch.id ? (batches[0]?.id || null) : state.selectedBatchId }
      })
      throw error
    }
    schedulePump()
    return batch.id
  },

  selectBatch: (id) => set({ selectedBatchId: id }),

  pauseBatch: (id) => mutateBatch(id, (batch) => ({
    ...batch,
    status: 'paused',
    updatedAt: new Date().toISOString(),
  })),

  resumeBatch: (id) => {
    mutateBatch(id, (batch) => ({
      ...batch,
      status: batch.items.every((item) => TERMINAL_ITEM_STATUSES.has(item.status)) ? 'completed' : 'running',
      pauseReason: undefined,
      nextDispatchAt: undefined,
      updatedAt: new Date().toISOString(),
    }))
    schedulePump()
  },

  updateBatchConcurrency: (id, concurrency) => {
    mutateBatch(id, (batch) => ({ ...batch, concurrency: clampConcurrency(concurrency), updatedAt: new Date().toISOString() }))
    schedulePump()
  },

  cancelWaiting: (id) => mutateBatch(id, (batch) => {
    const now = new Date().toISOString()
    const items = batch.items.map((item) => WAITING_ITEM_STATUSES.has(item.status)
      ? { ...item, status: 'cancelled' as const, stage: '已取消等待', finishedAt: now, updatedAt: now }
      : item)
    return finalizeBatch({ ...batch, items, updatedAt: now })
  }),

  retryFailed: (id) => {
    mutateBatch(id, (batch) => {
      const now = new Date().toISOString()
      const items = batch.items.map((item) => item.status === 'failed' && item.retryable === true
        ? { ...item, status: 'queued' as const, stage: '等待重试', progressPercent: 0, error: undefined, errorCode: undefined, httpStatus: undefined, suggestion: undefined, retryable: undefined, attempts: 0, nextAttemptAt: undefined, startedAt: undefined, finishedAt: undefined, updatedAt: now }
        : item)
      return { ...batch, items, status: 'running', pauseReason: undefined, updatedAt: now }
    })
    schedulePump()
  },

  clearFinished: async () => {
    const finished = get().batches.filter((batch) => isRechargeBatchTerminal(batch) && !batch.items.some(
      (item) => item.oauthStatus === 'queued' || item.oauthStatus === 'running'
    ))
    if (!finished.length) return 0
    finished.forEach((batch) => pendingPersist.delete(batch.id))
    if (persistFlight) await persistFlight
    if (window.electronAPI?.deleteRechargeBatches) {
      const result = await window.electronAPI.deleteRechargeBatches(finished.map((batch) => batch.id))
      if (!result.success) throw new Error(result.error || '清理已完成批次失败')
    }
    const ids = new Set(finished.map((batch) => batch.id))
    set((state) => {
      const batches = state.batches.filter((batch) => !ids.has(batch.id))
      return { batches, selectedBatchId: batches[0]?.id || null }
    })
    if (!window.electronAPI) writeWebQueue(get().batches)
    return finished.length
  },
}))

function schedulePump(delay = 0) {
  if (delay > 0) {
    if (retryWakeTimer) clearTimeout(retryWakeTimer)
    retryWakeTimer = setTimeout(() => {
      retryWakeTimer = null
      schedulePump()
    }, delay)
    return
  }
  if (pumpScheduled) return
  pumpScheduled = true
  queueMicrotask(() => {
    pumpScheduled = false
    void pumpQueue()
  })
}

async function pumpQueue() {
  const state = useRechargeQueueStore.getState()
  if (!state.hydrated) return
  const batches = [...state.batches].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
  const now = Date.now()
  const batch = selectDispatchableRechargeBatch(batches, activeWorkers, now)
  if (!batch) {
    scheduleNextQueueWake(batches, now)
    return
  }
  if (batch.status === 'queued') {
    mutateBatch(batch.id, (value) => ({ ...value, status: 'running', updatedAt: new Date().toISOString() }))
  }
  const current = useRechargeQueueStore.getState().batches.find((value) => value.id === batch.id)
  if (!current) return
  const candidates = selectRunnableRechargeItems(current, activeWorkers, now)
  candidates.forEach((item) => {
    const key = rechargeQueueWorkerKey(current.id, item.id)
    activeWorkers.add(key)
    void runItem(current.id, item.id).finally(() => {
      activeWorkers.delete(key)
      recomputeBatch(current.id)
      schedulePump()
    })
  })
  scheduleNextQueueWake(useRechargeQueueStore.getState().batches, now)
}

function scheduleNextQueueWake(batches: RechargeBatch[], now: number) {
  const wakeTimes = batches
    .filter((batch) => !isRechargeBatchTerminal(batch) && batch.status !== 'paused')
    .flatMap((batch) => [
      batch.nextDispatchAt ? Date.parse(batch.nextDispatchAt) : 0,
      ...batch.items
        .filter((item) => WAITING_ITEM_STATUSES.has(item.status) && item.nextAttemptAt)
        .map((item) => Date.parse(item.nextAttemptAt!)),
    ])
    .filter((timestamp) => Number.isFinite(timestamp) && timestamp > now)
    .sort((left, right) => left - right)
  if (wakeTimes[0]) schedulePump(Math.max(100, wakeTimes[0] - now))
}

async function runItem(batchId: string, itemId: string) {
  let snapshot = getItem(batchId, itemId)
  if (!snapshot) return
  if (snapshot.item.jobId) {
    updateItem(batchId, itemId, { status: 'running', stage: '正在恢复任务进度' })
    await monitorPartnerJob(batchId, itemId, snapshot.item.jobId)
    return
  }
  const startedAt = new Date().toISOString()
  updateItem(batchId, itemId, {
    status: 'preparing', stage: '正在准备账户资料', progressPercent: 3,
    attempts: snapshot.item.attempts + 1, startedAt, error: undefined, errorCode: undefined,
    httpStatus: undefined, suggestion: undefined, retryable: undefined, nextAttemptAt: undefined,
  })
  try {
    const accountStore = useAccountStore.getState()
    await accountStore.ensureFreshAccessToken(snapshot.item.accountId)
    snapshot = getItem(batchId, itemId)
    if (!snapshot) return
    const account = useAccountStore.getState().accounts.find((value) => value.id === snapshot!.item.accountId)
    if (!account?.rechargeToken) throw new Error('账户缺少可用的充值资料')
    updateItem(batchId, itemId, { status: 'submitting', stage: '正在创建充值任务', progressPercent: 8 })
    const result = await window.electronAPI?.createRechargeJobs([{
      accountId: account.id,
      email: account.email,
      chatgptToken: JSON.stringify(account.rechargeToken),
      plan: snapshot.batch.plan,
      region: snapshot.batch.region,
      externalOrderId: snapshot.item.externalOrderId,
      chargeStrategy: snapshot.batch.chargeStrategy || 'oaics',
      ...(snapshot.batch.autoRefund ? { autoRefund: { ...snapshot.batch.autoRefund } } : {}),
    }], 1)
    const created = result?.success ? result.data?.[0] : undefined
    if (!created?.success || !created.job) {
      handleItemFailure(batchId, itemId, {
        message: created?.error || result?.error || '创建充值任务失败',
        code: created?.errorCode,
        httpStatus: created?.httpStatus,
        suggestion: created?.suggestion,
        retryAfterSeconds: created?.retryAfterSeconds,
      })
      return
    }
    await useAccountStore.getState().upsertRechargeJob(account.id, created.job)
    updateItem(batchId, itemId, {
      status: 'running', stage: created.job.stage || '充值处理中',
      progressPercent: Math.max(10, created.job.progress_percent), jobId: created.job.job_id,
    })
    await monitorPartnerJob(batchId, itemId, created.job.job_id)
  } catch (error) {
    handleItemFailure(batchId, itemId, {
      message: error instanceof Error ? error.message : '充值任务执行失败',
    })
  }
}

async function monitorPartnerJob(batchId: string, itemId: string, jobId: string) {
  let networkFailures = 0
  while (true) {
    const snapshot = getItem(batchId, itemId)
    if (!snapshot) return
    try {
      const result = await window.electronAPI?.getRechargeJob(jobId)
      if (!result?.success || !result.data) throw new Error(result?.error || '读取充值进度失败')
      networkFailures = 0
      const job = result.data
      await useAccountStore.getState().upsertRechargeJob(snapshot.item.accountId, job)
      if (job.status === 'succeeded') {
        const needsOAuth = isProPlan(job.plan)
        updateItem(batchId, itemId, {
          status: 'succeeded',
          stage: needsOAuth ? '充值完成，导出凭证等待后台准备' : '充值完成',
          progressPercent: 100,
          oauthStatus: needsOAuth ? 'queued' : undefined,
          finishedAt: new Date().toISOString(),
        })
        window.dispatchEvent(new Event('recharge-queue:overview-changed'))
        if (needsOAuth) schedulePostRechargeOAuth(batchId, itemId, snapshot.item.accountId)
        else void synchronizeAccountPlan(snapshot.item.accountId)
        return
      }
      if (job.status === 'failed' || job.status === 'cancelled') {
        updateItem(batchId, itemId, {
          status: 'failed', stage: '充值未完成', progressPercent: job.progress_percent,
          error: job.fail_reason || '充值任务失败', errorCode: job.fail_code || undefined,
          suggestion: rechargeJobFailureSuggestion(job.fail_code), retryable: false,
          finishedAt: new Date().toISOString(),
        })
        return
      }
      updateItem(batchId, itemId, { status: 'running', stage: job.stage || '充值处理中', progressPercent: Math.max(10, job.progress_percent) })
      await delay(4_000)
    } catch (error) {
      networkFailures += 1
      updateItem(batchId, itemId, { stage: `网络波动，正在自动重连（${networkFailures}）` })
      await delay(Math.min(20_000, 3_000 + networkFailures * 2_000))
    }
  }
}

async function synchronizeAccountPlan(accountId: string) {
  try {
    const accessToken = await useAccountStore.getState().ensureFreshAccessToken(accountId)
    const proxy = useSettingsStore.getState().importSettings.proxy
    const result = await window.electronAPI?.refreshAccountInfo(accessToken, proxy)
    if (result?.success && result.data) {
      await useAccountStore.getState().updateAccountInfo(accountId, result.data)
      return result.data.planType
    }
  } catch {
    // Recharge completion is authoritative; profile synchronization can retry later.
  }
  return useAccountStore.getState().accounts.find((account) => account.id === accountId)?.accountInfo?.planType || ''
}

function isProPlan(value: string | undefined) {
  return /^pro(?:\b|_|-)/i.test(String(value || ''))
}

function schedulePostRechargeOAuth(batchId: string, itemId: string, accountId: string) {
  const key = rechargeQueueWorkerKey(batchId, itemId)
  if (!activePostRechargeOAuth.has(key)) queuedPostRechargeOAuth.set(key, { batchId, itemId, accountId })
  if (postRechargeOAuthPumpScheduled) return
  postRechargeOAuthPumpScheduled = true
  queueMicrotask(() => {
    postRechargeOAuthPumpScheduled = false
    pumpPostRechargeOAuth()
  })
}

function pumpPostRechargeOAuth() {
  while (activePostRechargeOAuth.size < POST_RECHARGE_OAUTH_CONCURRENCY) {
    const next = queuedPostRechargeOAuth.entries().next().value as [string, { batchId: string; itemId: string; accountId: string }] | undefined
    if (!next) return
    const [key, task] = next
    queuedPostRechargeOAuth.delete(key)
    if (activePostRechargeOAuth.has(key)) continue
    activePostRechargeOAuth.add(key)
    updateItem(task.batchId, task.itemId, { oauthStatus: 'running', stage: '充值完成，正在自动准备导出凭证' })
    void runPostRechargeOAuth(task).finally(() => {
      activePostRechargeOAuth.delete(key)
      pumpPostRechargeOAuth()
    })
  }
}

async function runPostRechargeOAuth(task: { batchId: string; itemId: string; accountId: string }) {
  await synchronizeAccountPlan(task.accountId)
  const oauth = await useAccountStore.getState().prepareOAuthAfterRecharge(task.accountId)
  updateItem(task.batchId, task.itemId, {
    oauthStatus: oauth,
    stage: oauth === 'ready'
      ? '充值完成，Codex OAuth 凭证已就绪'
      : oauth === 'unavailable'
        ? '充值完成，缺少自动补全凭证条件'
        : '充值完成，OAuth 已记录待处理原因',
  })
}

function handleItemFailure(batchId: string, itemId: string, failure: RechargeQueueFailure) {
  const snapshot = getItem(batchId, itemId)
  if (!snapshot) return
  const now = new Date()
  const decision = classifyRechargeFailure(failure, snapshot.item.attempts)
  const common = {
    error: failure.message,
    errorCode: failure.code,
    httpStatus: failure.httpStatus,
    suggestion: failure.suggestion,
  }
  if (decision.action === 'retry' || decision.action === 'wait_capacity' || decision.action === 'wait_server_slot') {
    const nextAttemptAt = new Date(now.getTime() + decision.delayMs).toISOString()
    const status = decision.action === 'wait_capacity'
      ? 'waiting_capacity' as const
      : decision.action === 'wait_server_slot'
        ? 'waiting_server_slot' as const
        : 'queued' as const
    const stage = decision.action === 'wait_capacity'
      ? '等待卡池恢复'
      : decision.action === 'wait_server_slot'
        ? '等待服务端并发名额'
        : `网络或服务波动，等待第 ${snapshot.item.attempts + 1} 次尝试`
    mutateBatch(batchId, (batch) => {
      const items = batch.items.map((item) => item.id === itemId ? {
        ...item, ...common, status, stage, progressPercent: 8, retryable: true,
        nextAttemptAt, updatedAt: now.toISOString(),
      } : item)
      return {
        ...batch,
        items,
        nextDispatchAt: decision.action === 'retry' ? batch.nextDispatchAt : nextAttemptAt,
        updatedAt: now.toISOString(),
      }
    })
    schedulePump(Math.max(100, Date.parse(nextAttemptAt) - Date.now()))
    return
  }
  if (decision.action === 'pause_batch') {
    mutateBatch(batchId, (batch) => {
      const items = batch.items.map((item) => item.id === itemId ? {
        ...item, ...common, status: 'needs_attention' as const, stage: '需要处理后继续',
        retryable: false, finishedAt: now.toISOString(), updatedAt: now.toISOString(),
      } : item)
      return {
        ...batch, items, status: 'paused',
        pauseReason: `${failure.message}${failure.suggestion ? `；${failure.suggestion}` : ''}`,
        updatedAt: now.toISOString(),
      }
    })
    return
  }
  updateItem(batchId, itemId, {
    ...common,
    status: decision.action === 'needs_attention' ? 'needs_attention' : 'failed',
    stage: decision.action === 'needs_attention' ? '需要人工处理' : '自动重试后仍未完成',
    retryable: decision.action === 'fail',
    finishedAt: now.toISOString(),
  })
}

function rechargeJobFailureSuggestion(code: string | null) {
  if (code === 'token_invalid_or_expired') return '请更新账户 Token 后创建一笔新的充值任务。'
  if (code === 'already_subscribed') return '账号已满足目标套餐，无需重复充值。'
  if (code === 'account_plan_mismatch') return '请核对账号当前套餐与目标套餐。'
  if (code === 'payment_unconfirmed' || code === 'payment_timeout') return '支付结果尚未确认，请先联系充值站点对账，不要立即重提。'
  if (code === 'no_available_card' || code === 'card_declined_no_alternative') return '请等待卡池资源恢复后再创建新任务。'
  if (code?.includes('captcha')) return '支付验证未完成，请稍后再试或联系充值站点。'
  if (code === 'network_timeout' || code === 'worker_timeout') return '请先确认原任务终态，再决定是否创建新任务。'
  return '请查看任务详情和日志；如需再次充值，应使用新的业务订单。'
}

function updateItem(batchId: string, itemId: string, patch: Partial<RechargeQueueItem>) {
  mutateBatch(batchId, (batch) => {
    const now = new Date().toISOString()
    const items = batch.items.map((item) => item.id === itemId ? { ...item, ...patch, updatedAt: now } : item)
    return finalizeBatch({ ...batch, items, updatedAt: now })
  })
}

function mutateBatch(id: string, transform: (batch: RechargeBatch) => RechargeBatch) {
  let changed: RechargeBatch | undefined
  useRechargeQueueStore.setState((state) => ({
    batches: state.batches.map((batch) => {
      if (batch.id !== id) return batch
      changed = transform(batch)
      return changed
    }),
  }))
  if (changed) queuePersist(changed)
}

function recomputeBatch(id: string) {
  mutateBatch(id, finalizeBatch)
}

function finalizeBatch(batch: RechargeBatch): RechargeBatch {
  const terminal = allRechargeItemsTerminal(batch)
  if (!terminal) return batch
  const cancelled = batch.items.every((item) => item.status === 'cancelled')
  return { ...batch, status: cancelled ? 'cancelled' : 'completed', updatedAt: new Date().toISOString() }
}

function recoverBatch(batch: RechargeBatch): RechargeBatch {
  const now = new Date().toISOString()
  const items = (batch.items || []).map((item) => {
    if (item.status === 'preparing' || item.status === 'submitting' || (item.status === 'running' && !item.jobId)) {
      return { ...item, status: 'queued' as const, stage: '应用重启，等待自动恢复', updatedAt: now }
    }
    if (item.status === 'failed' && !item.errorCode && /^HTTP 409$/i.test(item.error || '')) {
      return {
        ...item,
        status: 'needs_attention' as const,
        stage: '旧版冲突记录需要核对',
        suggestion: '旧版本没有保存服务端具体原因。请先到充值站点核对原订单，不要直接批量重试。',
        retryable: false,
        updatedAt: now,
      }
    }
    return item
  })
  const chargeStrategy = batch.chargeStrategy === 'protocol' || batch.chargeStrategy === 'automation' || batch.chargeStrategy === 'oaics'
    ? batch.chargeStrategy
    : 'oaics'
  const recovered = {
    ...batch,
    // Keep the persisted policy across restarts, but clone it to avoid sharing
    // mutable references with UI state.
    autoRefund: batch.autoRefund ? { ...batch.autoRefund } : undefined,
    chargeStrategy,
    concurrency: clampConcurrency(batch.concurrency),
    items,
  }
  return finalizeBatch(recovered)
}

function getItem(batchId: string, itemId: string) {
  const batch = useRechargeQueueStore.getState().batches.find((value) => value.id === batchId)
  const item = batch?.items.find((value) => value.id === itemId)
  return batch && item ? { batch, item } : undefined
}

function queuePersist(batch: RechargeBatch) {
  pendingPersist.set(batch.id, batch)
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    runPersistDrain()
  }, 800)
}

function runPersistDrain() {
  if (persistFlight || persistRetryTimer) return
  persistFlight = drainPersist()
    .then((failed) => {
      if (!failed) return
      persistRetryTimer = setTimeout(() => {
        persistRetryTimer = null
        runPersistDrain()
      }, 2_000)
    })
    .finally(() => {
      persistFlight = null
      if (pendingPersist.size && !persistRetryTimer) runPersistDrain()
    })
}

async function drainPersist(): Promise<boolean> {
  while (pendingPersist.size) {
    const batches = [...pendingPersist.values()]
    pendingPersist.clear()
    if (window.electronAPI?.saveRechargeBatch) {
      const results = await Promise.all(batches.map((batch) => window.electronAPI!.saveRechargeBatch(batch)))
      let failed = false
      results.forEach((result, index) => {
        if (!result.success) pendingPersist.set(batches[index].id, batches[index])
        if (!result.success) failed = true
      })
      if (failed) return true
    } else {
      writeWebQueue(useRechargeQueueStore.getState().batches)
    }
  }
  return false
}

async function persistBatchNow(batch: RechargeBatch) {
  if (window.electronAPI?.saveRechargeBatch) {
    const result = await window.electronAPI.saveRechargeBatch(batch)
    if (!result.success) throw new Error(result.error || '保存充值批次失败')
  } else {
    writeWebQueue(useRechargeQueueStore.getState().batches)
  }
}

function readWebQueue(): RechargeBatch[] {
  try {
    const value = JSON.parse(localStorage.getItem(WEB_STORAGE_KEY) || '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function writeWebQueue(batches: RechargeBatch[]) {
  localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(batches))
}

function clampConcurrency(value: unknown) {
  const parsed = Math.round(Number(value))
  return Number.isFinite(parsed) ? Math.min(20, Math.max(1, parsed)) : 3
}

function normalizeAutoRefundPolicy(value: AutoRefundPolicy | undefined): AutoRefundPolicy | undefined {
  if (!value) return undefined
  const delayHours = Number(value.delayHours)
  if (!Number.isFinite(delayHours) || delayHours < 0.25 || delayHours > 720) {
    throw new Error('自动退款时间需设置为 0.25–720 小时')
  }
  if (value.acknowledgeMigration !== true || value.acknowledgeWebSubscription !== true) {
    throw new Error('启用自动退款前，请确认迁移限制和订阅退款风险')
  }
  // Snapshot the policy so later UI edits cannot mutate a persisted/running batch.
  return {
    delayHours,
    acknowledgeMigration: true,
    acknowledgeWebSubscription: true,
  }
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function rechargeQueueManagedJobIds() {
  return new Set(useRechargeQueueStore.getState().batches.flatMap((batch) => batch.items.map((item) => item.jobId).filter(Boolean) as string[]))
}

export { rechargeBatchStats }

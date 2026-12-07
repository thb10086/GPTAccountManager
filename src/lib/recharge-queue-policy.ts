import type { RechargeBatch } from '../types'

const ACTIVE_ITEM_STATUSES = new Set(['preparing', 'submitting', 'running'])
const TERMINAL_ITEM_STATUSES = new Set(['succeeded', 'failed', 'needs_attention', 'cancelled'])
const WAITING_ITEM_STATUSES = new Set(['queued', 'waiting_capacity', 'waiting_server_slot'])

export interface RechargeQueueFailure {
  message: string
  code?: string
  httpStatus?: number
  suggestion?: string
  retryAfterSeconds?: number
}

export type RechargeFailureAction =
  | 'retry'
  | 'wait_capacity'
  | 'wait_server_slot'
  | 'pause_batch'
  | 'needs_attention'
  | 'fail'

export function classifyRechargeFailure(failure: RechargeQueueFailure, attempts: number) {
  const status = failure.httpStatus || 0
  const code = failure.code || ''
  if (code === 'no_available_card') {
    return attempts < 2
      ? { action: 'wait_capacity' as const, delayMs: Math.max(30, failure.retryAfterSeconds || 60) * 1_000 }
      : { action: 'needs_attention' as const, delayMs: 0 }
  }
  if (code === 'api_concurrency_limit_exceeded') {
    return { action: 'wait_server_slot' as const, delayMs: Math.max(15, failure.retryAfterSeconds || 20) * 1_000 }
  }
  if (code === 'api_daily_limit_exceeded' || code === 'api_daily_amount_limit_exceeded') {
    return { action: 'pause_batch' as const, delayMs: 0 }
  }
  if (status === 401 || status === 403) return { action: 'pause_batch' as const, delayMs: 0 }
  if (code === 'rate_limited' || status === 429) {
    return attempts < 3
      ? { action: 'retry' as const, delayMs: Math.max(5, failure.retryAfterSeconds || attempts * 10) * 1_000 }
      : { action: 'fail' as const, delayMs: 0 }
  }
  if (status >= 500 || status === 0) {
    return attempts < 3
      ? { action: 'retry' as const, delayMs: Math.min(30_000, attempts * 5_000) }
      : { action: 'fail' as const, delayMs: 0 }
  }
  return { action: 'needs_attention' as const, delayMs: 0 }
}

export function rechargeQueueWorkerKey(batchId: string, itemId: string) {
  return `${batchId}:${itemId}`
}

export function selectRunnableRechargeItems(batch: RechargeBatch, activeWorkerKeys: Set<string>, now = Date.now()) {
  if (batch.nextDispatchAt && Date.parse(batch.nextDispatchAt) > now) return []
  const activeForBatch = [...activeWorkerKeys].filter((id) => id.startsWith(`${batch.id}:`)).length
  const available = Math.max(0, batch.concurrency - activeForBatch)
  if (!available || batch.status === 'paused' || isRechargeBatchTerminal(batch)) return []
  return batch.items.filter((item) =>
    !activeWorkerKeys.has(rechargeQueueWorkerKey(batch.id, item.id)) &&
    ((WAITING_ITEM_STATUSES.has(item.status) && (!item.nextAttemptAt || Date.parse(item.nextAttemptAt) <= now)) ||
      (item.status === 'running' && Boolean(item.jobId)))
  ).slice(0, available)
}

/**
 * Pick the next batch that can make progress.
 *
 * An older paused/backoff batch must not starve every newer batch. When a batch
 * already owns workers we keep filling only that batch, preserving its configured
 * concurrency and avoiding cross-batch bursts.
 */
export function selectDispatchableRechargeBatch(
  batches: RechargeBatch[],
  activeWorkerKeys: Set<string>,
  now = Date.now()
) {
  const activeBatch = batches.find((batch) =>
    !isRechargeBatchTerminal(batch) &&
    [...activeWorkerKeys].some((key) => key.startsWith(`${batch.id}:`))
  )
  if (activeBatch) {
    return selectRunnableRechargeItems(activeBatch, activeWorkerKeys, now).length ? activeBatch : undefined
  }
  return batches.find((batch) =>
    batch.status !== 'paused' &&
    !isRechargeBatchTerminal(batch) &&
    selectRunnableRechargeItems(batch, activeWorkerKeys, now).length > 0
  )
}

export function isRechargeBatchTerminal(batch: RechargeBatch) {
  return batch.status === 'completed' || batch.status === 'cancelled'
}

export function rechargeBatchStats(batch: RechargeBatch) {
  const counts = { queued: 0, active: 0, succeeded: 0, failed: 0, cancelled: 0 }
  batch.items.forEach((item) => {
    if (WAITING_ITEM_STATUSES.has(item.status)) counts.queued += 1
    else if (ACTIVE_ITEM_STATUSES.has(item.status)) counts.active += 1
    else if (item.status === 'succeeded') counts.succeeded += 1
    else if (item.status === 'failed' || item.status === 'needs_attention') counts.failed += 1
    else if (item.status === 'cancelled') counts.cancelled += 1
  })
  const completed = counts.succeeded + counts.failed + counts.cancelled
  const progress = batch.items.length ? Math.round((completed / batch.items.length) * 100) : 0
  return { ...counts, completed, total: batch.items.length, progress }
}

export function allRechargeItemsTerminal(batch: RechargeBatch) {
  return batch.items.every((item) => TERMINAL_ITEM_STATUSES.has(item.status))
}

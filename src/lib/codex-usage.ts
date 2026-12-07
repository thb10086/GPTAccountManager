export interface NormalizedCodexResetCredit {
  id?: string
  resetType?: string
  status?: string
  grantedAt?: string
  expiresAt?: string
  title?: string
  description?: string
}

export interface NormalizedCodexResetCredits {
  availableCount: number
  totalEarnedCount?: number
  credits?: NormalizedCodexResetCredit[]
}

export function buildCodexResetConsumePayload(redeemRequestId: string, creditId?: string) {
  return {
    redeem_request_id: redeemRequestId,
    ...(creditId ? { credit_id: creditId } : {}),
  }
}

export function normalizeCodexResetConsumeResponse(value: unknown) {
  const record = asRecord(value)
  const windowsReset = numericValue(record.windows_reset ?? record.windowsReset)
  return windowsReset === undefined ? {} : { windowsReset: Math.max(0, Math.round(windowsReset)) }
}

/** Normalize the evolving WHAM reset-credit shape without leaking raw values into the UI. */
export function normalizeCodexResetCredits(value: unknown): NormalizedCodexResetCredits | undefined {
  const record = asRecord(value)
  if (!Object.keys(record).length) return undefined
  const availableCount = numericValue(record.available_count ?? record.availableCount)
  if (availableCount === undefined) return undefined
  const totalEarnedCount = numericValue(record.total_earned_count ?? record.totalEarnedCount)
  const rawCredits = Array.isArray(record.credits) ? record.credits : []
  const credits = rawCredits.map((item) => {
    const credit = asRecord(item)
    return {
      id: stringValue(credit.id),
      resetType: stringValue(credit.reset_type ?? credit.resetType),
      status: stringValue(credit.status),
      grantedAt: normalizeTimestamp(credit.granted_at ?? credit.grantedAt),
      expiresAt: normalizeTimestamp(credit.expires_at ?? credit.expiresAt),
      title: stringValue(credit.title),
      description: stringValue(credit.description),
    }
  })
  return {
    availableCount: Math.max(0, Math.round(availableCount)),
    ...(totalEarnedCount === undefined ? {} : { totalEarnedCount: Math.max(0, Math.round(totalEarnedCount)) }),
    ...(rawCredits.length ? { credits } : {}),
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function numericValue(value: unknown) {
  if (value === null || value === undefined || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function stringValue(value: unknown) {
  const string = String(value ?? '').trim()
  return string || undefined
}

function normalizeTimestamp(value: unknown) {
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

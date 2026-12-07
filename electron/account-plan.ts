export type PlanTypeSource = 'accounts' | 'token' | 'unknown'

export interface ResolvedAccountPlan {
  accountId: string
  planType: string
  source: PlanTypeSource
}

const FREE_PLAN = 'free'

export function normalizePlanType(value: unknown): string {
  const raw = String(value || '').trim().toLowerCase()
  if (!raw) return ''
  const compact = raw.replace(/[^a-z0-9]+/g, '')
  if (compact.includes('enterprise')) return 'enterprise'
  if (compact.includes('business') || compact.includes('team')) return 'business'
  if (compact.includes('pro') && !compact.includes('profile')) return 'pro'
  if (compact.includes('plus')) return 'plus'
  if (compact.includes('free')) return FREE_PLAN
  return raw
}

export function resolveAccountPlan(
  accountsData: Record<string, unknown>,
  preferredId: string,
  tokenPlan?: unknown,
): ResolvedAccountPlan {
  const accountContainers = asRecord(accountsData.accounts)
  const ordering = Array.isArray(accountsData.account_ordering)
    ? accountsData.account_ordering.map((value) => String(value || '')).filter(Boolean)
    : []
  const ids = [...new Set([preferredId, ...ordering, ...Object.keys(accountContainers)].filter(Boolean))]
  const resolved = ids.map((id) => resolveContainerPlan(id, asRecord(accountContainers[id])))
  const preferred = resolved.find((item) => item.accountId === preferredId && item.planType)
  if (preferred) return { ...preferred, source: 'accounts' }
  const paid = resolved.find((item) => item.planType && item.planType !== FREE_PLAN)
  if (paid) return { ...paid, source: 'accounts' }
  const available = resolved.find((item) => item.planType)
  if (available) return { ...available, source: 'accounts' }

  const fallback = findRecursivePlan(accountsData, preferredId)
  if (fallback.planType) return { ...fallback, source: 'accounts' }

  const normalizedTokenPlan = normalizePlanType(tokenPlan)
  return {
    accountId: preferredId,
    planType: normalizedTokenPlan || 'unknown',
    source: normalizedTokenPlan ? 'token' : 'unknown',
  }
}

export function preferFreshPlan(
  freshPlan: unknown,
  freshSource: PlanTypeSource | undefined,
  ...fallbackPlans: unknown[]
) {
  const normalizedFresh = normalizePlanType(freshPlan)
  if (freshSource === 'accounts' && normalizedFresh) return normalizedFresh
  const normalizedFallbacks = fallbackPlans.map(normalizePlanType).filter(Boolean)
  return normalizedFallbacks.find((plan) => plan !== FREE_PLAN && plan !== 'unknown') ||
    normalizedFresh ||
    normalizedFallbacks[0] ||
    'unknown'
}

function resolveContainerPlan(fallbackId: string, container: Record<string, unknown>) {
  const account = asRecord(container.account)
  const entitlement = asRecord(container.entitlement)
  const accountId = String(account.account_id || account.id || container.account_id || container.id || fallbackId)
  const accountPlan = firstPlan(account.plan_type, account.planType, container.plan_type, container.planType)
  const subscriptionPlan = normalizePlanType(
    entitlement.subscription_plan || entitlement.subscriptionPlan || container.subscription_plan
  )
  const hasActiveSubscription = entitlement.has_active_subscription ?? entitlement.hasActiveSubscription
  const planType = hasActiveSubscription === true && subscriptionPlan && subscriptionPlan !== FREE_PLAN
    ? subscriptionPlan
    : accountPlan || subscriptionPlan
  return { accountId, planType }
}

function findRecursivePlan(value: unknown, preferredId: string) {
  const candidates: Array<{ accountId: string; planType: string }> = []
  const visit = (current: unknown, inheritedId = '', key = '') => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return
    const record = current as Record<string, unknown>
    const accountId = String(record.account_id || record.id || inheritedId || key)
    const planType = firstPlan(record.plan_type, record.planType, record.subscription_plan, record.subscriptionPlan)
    if (planType) candidates.push({ accountId, planType })
    for (const [childKey, child] of Object.entries(record)) visit(child, accountId, childKey)
  }
  visit(value)
  return candidates.find((item) => item.accountId === preferredId) ||
    candidates.find((item) => item.planType !== FREE_PLAN) ||
    candidates[0] ||
    { accountId: preferredId, planType: '' }
}

function firstPlan(...values: unknown[]) {
  for (const value of values) {
    const normalized = normalizePlanType(value)
    if (normalized) return normalized
  }
  return ''
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : {}
}

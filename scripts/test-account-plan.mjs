import assert from 'node:assert/strict'
import { normalizePlanType, preferFreshPlan, resolveAccountPlan } from '../electron/account-plan.ts'

const plus = resolveAccountPlan({
  accounts: {
    'account-plus': {
      account: { account_id: 'account-plus', plan_type: 'free' },
      entitlement: { has_active_subscription: true, subscription_plan: 'chatgptplusplan' },
    },
  },
}, 'account-plus', 'free')
assert.deepEqual(plus, { accountId: 'account-plus', planType: 'plus', source: 'accounts' })

const free = resolveAccountPlan({
  accounts: {
    'account-free': {
      account: { account_id: 'account-free', plan_type: 'free' },
      entitlement: { has_active_subscription: false, subscription_plan: 'chatgptfreeplan' },
    },
  },
}, 'account-free', 'plus')
assert.deepEqual(free, { accountId: 'account-free', planType: 'free', source: 'accounts' })

const tokenFallback = resolveAccountPlan({}, 'account-token', 'chatgptproplan')
assert.deepEqual(tokenFallback, { accountId: 'account-token', planType: 'pro', source: 'token' })

assert.equal(normalizePlanType('chatgptteamplan'), 'business')
assert.equal(preferFreshPlan('free', 'accounts', 'plus'), 'free')
assert.equal(preferFreshPlan('free', 'token', 'plus'), 'plus')

process.stdout.write('account plan tests passed\n')

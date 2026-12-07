import assert from 'node:assert/strict'
import {
  buildCodexResetConsumePayload,
  normalizeCodexResetConsumeResponse,
  normalizeCodexResetCredits,
} from '../src/lib/codex-usage.ts'

const normalized = normalizeCodexResetCredits({
  available_count: 2,
  total_earned_count: 4,
  credits: [{
    id: 'credit-1',
    reset_type: 'codex_rate_limits',
    status: 'available',
    granted_at: 1781654400,
    expires_at: '2026-09-30T00:00:00Z',
    title: 'Full reset',
  }],
})
assert.deepEqual(normalized, {
  availableCount: 2,
  totalEarnedCount: 4,
  credits: [{
    id: 'credit-1',
    resetType: 'codex_rate_limits',
    status: 'available',
    grantedAt: '2026-06-17T00:00:00.000Z',
    expiresAt: '2026-09-30T00:00:00.000Z',
    title: 'Full reset',
    description: undefined,
  }],
})
assert.deepEqual(normalizeCodexResetCredits({ availableCount: '0' }), { availableCount: 0 })
assert.deepEqual(normalizeCodexResetCredits({ available_count: 1, credits: [{ id: 'x', granted_at: 'invalid' }] }), {
  availableCount: 1,
  credits: [{ id: 'x', resetType: undefined, status: undefined, grantedAt: undefined, expiresAt: undefined, title: undefined, description: undefined }],
})
assert.equal(normalizeCodexResetCredits({ credits: [] }), undefined)
assert.deepEqual(buildCodexResetConsumePayload('redeem-123'), { redeem_request_id: 'redeem-123' })
assert.deepEqual(buildCodexResetConsumePayload('redeem-456', 'credit-1'), { redeem_request_id: 'redeem-456', credit_id: 'credit-1' })
assert.deepEqual(normalizeCodexResetConsumeResponse({ code: 'reset', windows_reset: 2 }), { windowsReset: 2 })
assert.deepEqual(normalizeCodexResetConsumeResponse({ code: 'reset' }), {})
process.stdout.write('codex usage/reset normalization tests passed\n')

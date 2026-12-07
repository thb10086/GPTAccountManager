import assert from 'node:assert/strict'
import {
  isAccessTokenFresh,
  parseJwtPayload,
  tokenExpiresAt,
} from '../src/lib/token-lifecycle.ts'

function token(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`
}

const now = Date.parse('2026-08-10T00:00:00.000Z')
const fresh = token({ sub: 'user-1', exp: Math.floor((now + 30 * 60_000) / 1000) })
const nearExpiry = token({ sub: 'user-1', exp: Math.floor((now + 2 * 60_000) / 1000) })
const expired = token({ sub: 'user-1', exp: Math.floor((now - 1_000) / 1000) })

assert.equal(parseJwtPayload(fresh).sub, 'user-1')
assert.equal(tokenExpiresAt(fresh), '2026-08-10T00:30:00.000Z')
assert.equal(isAccessTokenFresh(fresh, 5 * 60_000, now), true)
assert.equal(isAccessTokenFresh(nearExpiry, 5 * 60_000, now), false)
assert.equal(isAccessTokenFresh(expired, 0, now), false)
assert.equal(isAccessTokenFresh('', 0, now), false)

process.stdout.write('token lifecycle tests passed\n')

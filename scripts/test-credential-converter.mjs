import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

const source = fs.readFileSync(new URL('../src/lib/credential-converter.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const module = { exports: {} }
new Function('exports', 'module', js)(module.exports, module)
const converter = module.exports

globalThis.atob ??= (value) => Buffer.from(value, 'base64').toString('binary')
globalThis.btoa ??= (value) => Buffer.from(value, 'binary').toString('base64')

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', kid: 'openai-test-key', typ: 'JWT' })}.${encode(payload)}.signature`
}

function jwtWithoutKeyId(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

function unsignedJwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`
}

const access = jwt({
  sub: 'user-1',
  exp: Math.floor(Date.now() / 1000) + 3600,
  aud: ['https://api.openai.com/v1'],
  'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1', chatgpt_user_id: 'user-1', chatgpt_plan_type: 'pro' },
  'https://api.openai.com/profile': { email: 'user@example.com' },
})

const incomplete = converter.convertFromAccountRecord({ credentials: { accessToken: access } })
assert.equal(incomplete.readiness.sub2api.status, 'blocked')
assert.equal(incomplete.readiness.cpa.status, 'blocked')
assert.equal(incomplete.normalized.idToken, '')
assert.equal(JSON.parse(incomplete.sub2api).accounts[0].credentials.id_token, '')
assert.equal(JSON.parse(incomplete.cpa).refresh_token, '')

const legacySynthetic = converter.convertFromAccountRecord({ credentials: {
  oauthAccessToken: access,
  oauthRefreshToken: 'rt.real',
  oauthIdToken: unsignedJwt({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600, iss: 'https://auth.openai.com' }),
} })
assert.equal(legacySynthetic.readiness.sub2api.status, 'blocked')
assert.equal(legacySynthetic.readiness.cpa.status, 'blocked')
assert.equal(legacySynthetic.normalized.idToken, '')

const fabricatedSignedShape = converter.convertFromAccountRecord({ credentials: {
  oauthAccessToken: access,
  oauthRefreshToken: 'rt.real',
  oauthIdToken: jwtWithoutKeyId({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600, iss: 'https://auth.openai.com' }),
} })
assert.equal(fabricatedSignedShape.readiness.cpa.status, 'blocked')
assert.equal(fabricatedSignedShape.normalized.idToken, '')

const complete = converter.convertFromAccountRecord({ credentials: {
  accessToken: 'web-token',
  oauthAccessToken: access,
  oauthRefreshToken: 'rt.real',
  oauthIdToken: jwt({ sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 3600, iss: 'https://auth.openai.com' }),
  oauthExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
} })
assert.equal(complete.readiness.sub2api.status, 'ready')
assert.equal(complete.readiness.cpa.status, 'ready')
const account = JSON.parse(complete.sub2api).accounts[0]
assert.equal(account.credentials.refresh_token, 'rt.real')
assert.equal(account.credentials.client_id, 'app_EMoamEEZ73f0CkXaXp7hrann')
assert.equal(account.credentials.chatgpt_account_id, 'acc-1')
assert.equal(account.extra.email, 'user@example.com')
const cpa = JSON.parse(complete.cpa)
assert.equal(cpa.refresh_token, 'rt.real')
assert.equal(cpa.id_token, complete.normalized.idToken)
assert.equal('session_token' in cpa, false)
assert.equal('id_token_synthetic' in cpa, false)

const cpaRoundTrip = converter.autoConvert(complete.cpa)
assert.equal(cpaRoundTrip.normalized.refreshToken, 'rt.real')
assert.equal(cpaRoundTrip.readiness.cpa.status, 'ready')

console.log('credential converter tests passed')

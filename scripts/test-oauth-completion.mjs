import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

const source = fs.readFileSync(new URL('../src/lib/oauth-completion.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const module = { exports: {} }
new Function('exports', 'module', js)(module.exports, module)
const { completeOAuthWithoutBrowser } = module.exports

const storeSource = fs.readFileSync(new URL('../src/stores/account.ts', import.meta.url), 'utf8')
const completionStart = storeSource.indexOf('completeOAuthCredentials: async')
const completionEnd = storeSource.indexOf('prepareOAuthAfterRecharge: async', completionStart)
assert.ok(completionStart >= 0 && completionEnd > completionStart, 'account store OAuth completion method must exist')
const completionSource = storeSource.slice(completionStart, completionEnd)
assert.doesNotMatch(completionSource, /authorizeOAuthCredentials/, 'converter completion must never open an authorization window')
assert.match(completionSource, /fetchAccountSnapshot\(account\.email, account\.password, taskId,/, 'task id must reach the protocol login request')
assert.match(completionSource, /includeOAuth:\s*true/, 'protocol login must request the OAuth credential set')

const bundle = { accessToken: 'at', refreshToken: 'rt.next', idToken: 'id', expiresAt: '2099-01-01T00:00:00Z' }
const snapshot = { credentials: { oauthAccessToken: 'at.protocol', oauthRefreshToken: 'rt.protocol', oauthIdToken: 'id.protocol' } }

{
  const calls = []
  const result = await completeOAuthWithoutBrowser({
    refreshToken: 'rt.current',
    refresh: async () => { calls.push('refresh'); return { success: true, data: bundle } },
    protocol: async () => { calls.push('protocol'); return { success: true, data: snapshot } },
  })
  assert.deepEqual(calls, ['refresh'])
  assert.equal(result.success, true)
  assert.equal(result.source, 'refresh')
}

{
  const calls = []
  const result = await completeOAuthWithoutBrowser({
    refreshToken: 'rt.expired',
    refresh: async () => { calls.push('refresh'); return { success: false, error: 'RT 已失效' } },
    protocol: async () => { calls.push('protocol'); return { success: true, data: snapshot } },
  })
  assert.deepEqual(calls, ['refresh', 'protocol'])
  assert.equal(result.success, true)
  assert.equal(result.source, 'protocol')
}

{
  const calls = []
  const result = await completeOAuthWithoutBrowser({
    protocol: async () => { calls.push('protocol'); return { success: true, data: snapshot } },
  })
  assert.deepEqual(calls, ['protocol'])
  assert.equal(result.success, true)
  assert.equal(result.source, 'protocol')
}

{
  const result = await completeOAuthWithoutBrowser({
    refreshToken: 'rt.current',
    refresh: async () => ({ success: true, data: { ...bundle, idToken: '' } }),
    protocol: async () => ({ success: true, data: { credentials: { oauthAccessToken: 'at.only', oauthError: '邮箱 OTP 等待超时' } } }),
  })
  assert.equal(result.success, false)
  assert.match(result.error, /刷新响应不完整/)
  assert.match(result.error, /Refresh Token、ID Token/)
  assert.match(result.error, /邮箱 OTP 等待超时/)
  assert.ok(result.snapshot)
}

console.log('oauth completion tests passed')

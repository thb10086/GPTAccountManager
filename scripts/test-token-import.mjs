import assert from 'node:assert/strict'
import { detectImportedTokenKind, normalizeImportedToken, summarizeTokenImport } from '../src/lib/token-import.ts'

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const access = `${base64url({ alg: 'RS256' })}.${base64url({ aud: ['https://api.openai.com/v1'], 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } })}.signature-value-long-enough`
const session = 'opaque-session-token-value-that-is-long-enough-123456789'

assert.equal(detectImportedTokenKind(access), 'access')
assert.equal(detectImportedTokenKind(session), 'session')
assert.equal(normalizeImportedToken(`__Secure-next-auth.session-token=${session}; Path=/`), session)

const text = summarizeTokenImport(`${access}\n${session}\n${access}\nshort`)
assert.equal(text.valid, 2)
assert.equal(text.duplicates, 1)
assert.equal(text.invalid, 1)

const csv = summarizeTokenImport(`email,access_token,note\na@example.com,"${access}",first\nb@example.com,"${session}",second`)
assert.equal(csv.valid, 2)
assert.equal(csv.items[0].kind, 'access')
assert.equal(csv.items[1].token, session)

const singleColumn = summarizeTokenImport(`token\n${access}\n${session}`)
assert.equal(singleColumn.valid, 2)

console.log('token import parser passed (TXT, CSV, cookie, dedupe and token detection)')

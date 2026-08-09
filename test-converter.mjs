/**
 * 凭证转换独立测试脚本
 * 用法: node test-converter.mjs [token文件路径]
 * 示例: node test-converter.mjs test_token0806.txt
 *
 * 也可以直接把 token 粘贴到下面的 TEST_TOKEN 变量中运行
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'

// ─── 内联的转换逻辑（与 credential-converter.ts 一致） ───────────────────────

function parseJwtPayload(token) {
  try {
    const part = token.split('.')[1]
    if (!part) return {}
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const binary = Buffer.from(padded, 'base64').toString('utf-8')
    return JSON.parse(binary)
  } catch {
    return {}
  }
}

function base64UrlEncode(data) {
  return Buffer.from(data, 'utf-8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function buildSyntheticIdToken({ email, accountId, userId, planType, exp }) {
  const header = { alg: 'none', typ: 'JWT' }
  const payload = {
    sub: userId,
    email,
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      user_id: userId,
      chatgpt_plan_type: planType,
    },
    'https://api.openai.com/profile': { email },
    exp,
    iat: Math.floor(Date.now() / 1000),
    cpa_synthetic: true,
  }
  return `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}.`
}

function normalizeFromToken(accessToken, sessionToken = '') {
  const claims = parseJwtPayload(accessToken)
  const authClaim = claims['https://api.openai.com/auth'] || {}
  const profileClaim = claims['https://api.openai.com/profile'] || {}

  const email = profileClaim.email || claims.email || ''
  const accountId = authClaim.chatgpt_account_id || ''
  const userId = authClaim.user_id || claims.sub || ''
  const planType = authClaim.chatgpt_plan_type || 'free'
  const expiresAt = claims.exp || 0

  const idToken = buildSyntheticIdToken({ email, accountId, userId, planType, exp: expiresAt })

  return { accessToken, sessionToken, email, accountId, userId, planType, expiresAt, idToken, refreshToken: '' }
}

function toCpaJson(cred) {
  return {
    type: 'codex',
    account_id: cred.accountId,
    email: cred.email,
    plan_type: cred.planType,
    id_token: cred.idToken,
    id_token_synthetic: true,
    access_token: cred.accessToken,
    session_token: cred.sessionToken,
    last_refresh: new Date().toISOString(),
    expired: cred.expiresAt ? new Date(cred.expiresAt * 1000).toISOString() : '',
  }
}

function toSub2apiPayload(cred) {
  return {
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    proxies: [],
    accounts: [{
      name: cred.email || cred.accountId || 'unknown',
      platform: 'openai',
      type: 'oauth',
      credentials: {
        access_token: cred.accessToken,
        refresh_token: cred.refreshToken,
        id_token: cred.idToken,
      },
      concurrency: 0,
      priority: 0,
      expires_at: cred.expiresAt || null,
      auto_pause_on_expired: true,
    }],
    type: 'sub2api-data',
    version: 1,
  }
}

function toCodexAuthJson(cred) {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: cred.idToken,
      access_token: cred.accessToken,
      refresh_token: cred.refreshToken,
      account_id: cred.accountId,
    },
    last_refresh: new Date().toISOString(),
  }
}

// ─── 主逻辑 ──────────────────────────────────────────────────────────────────

let input = ''

// 从命令行参数读取文件
const filePath = process.argv[2]
if (filePath) {
  try {
    input = readFileSync(resolve(filePath), 'utf-8').trim()
    console.log(`✓ 已从 ${filePath} 读取 token (${input.length} chars)\n`)
  } catch (err) {
    console.error(`✗ 无法读取文件: ${err.message}`)
    process.exit(1)
  }
} else {
  console.log('用法: node test-converter.mjs <token文件路径>')
  console.log('示例: node test-converter.mjs test_token0806.txt\n')
  process.exit(0)
}

// 判断输入类型
let accessToken = ''
let sessionToken = ''

if (input.startsWith('{')) {
  // JSON 格式
  try {
    const parsed = JSON.parse(input)
    if (parsed.accessToken) {
      accessToken = parsed.accessToken
      sessionToken = parsed.sessionToken || ''
      console.log('→ 检测到 ChatGPT Web Session JSON 格式')
    } else if (parsed.access_token) {
      accessToken = parsed.access_token
      sessionToken = parsed.session_token || ''
      console.log('→ 检测到 CPA JSON 格式')
    } else if (parsed.tokens?.access_token) {
      accessToken = parsed.tokens.access_token
      console.log('→ 检测到 Codex auth.json 格式')
    }
  } catch {
    console.error('✗ JSON 解析失败')
    process.exit(1)
  }
} else {
  // 裸 token
  accessToken = input.split('\n')[0].trim()
  console.log('→ 检测到裸 JWT Access Token')
}

if (!accessToken) {
  console.error('✗ 未找到有效的 access_token')
  process.exit(1)
}

// 解析 JWT claims
const claims = parseJwtPayload(accessToken)
console.log('\n═══ JWT Claims 摘要 ═══')
console.log(`  sub:         ${claims.sub || '(空)'}`)
console.log(`  email:       ${claims['https://api.openai.com/profile']?.email || claims.email || '(空)'}`)
console.log(`  account_id:  ${claims['https://api.openai.com/auth']?.chatgpt_account_id || '(空)'}`)
console.log(`  plan_type:   ${claims['https://api.openai.com/auth']?.chatgpt_plan_type || '(空)'}`)
console.log(`  exp:         ${claims.exp ? new Date(claims.exp * 1000).toISOString() : '(空)'}`)
console.log(`  iat:         ${claims.iat ? new Date(claims.iat * 1000).toISOString() : '(空)'}`)

// 转换
const cred = normalizeFromToken(accessToken, sessionToken)

console.log('\n═══ CPA JSON ═══')
console.log(JSON.stringify(toCpaJson(cred), null, 2))

console.log('\n═══ sub2api JSON ═══')
console.log(JSON.stringify(toSub2apiPayload(cred), null, 2))

console.log('\n═══ Codex auth.json ═══')
console.log(JSON.stringify(toCodexAuthJson(cred), null, 2))

console.log('\n✓ 转换完成！以上三种格式均可复制使用。')

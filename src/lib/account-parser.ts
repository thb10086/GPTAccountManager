import type { ParsedAccount } from '../types'

/**
 * 账号导入文本解析（单一事实源）。
 *
 * 支持账号密码、微软邮箱 OAuth2 四段式和 Codex RT 三类以 `----`（或制表符）分隔的格式：
 * - `email----密码`                            单密码，既作邮箱密码也作第三方主密码
 * - `email----密码----client_id----refresh_token` 微软邮箱 OAuth2 四段式（Graph / IMAP XOAUTH2 取码，未注册 GPT 自动注册）
 * - `email----GPT密码----邮箱密码`             含 OpenAI/GPT 密码 + 邮箱密码
 * - `email----GPT密码----邮箱密码----TOTP`     含 TOTP 2FA 密钥
 * - `email----GPT密码----邮箱密码----TOTP----Codex RT` 完整五字段（含 RT 直刷）
 * - `email----GPT密码----邮箱密码----TOTP----Codex RT----session` 六字段（含预置 session）
 * - `email----密码----Codex RT`                 两字段 RT 格式
 *
 * 字段映射（兼顾本地与第三方两条链路）：
 * - `password`        第三方主密码（向后兼容）：3+ 字段取 GPT 密码，2 字段/微软四段式取邮箱密码
 * - `mailboxPassword` 邮箱密码（本地读 OTP）
 * - `openaiPassword`  OpenAI/GPT 密码
 * - `totpSecret`      TOTP 2FA 密钥（GMX 等开启两步验证的邮箱）
 * - `msClientId`      微软邮箱 OAuth2 Client ID（UUID）
 * - `msRefreshToken`  微软邮箱 OAuth2 Refresh Token
 */

const EMAIL_RE = /^\S+@\S+\.\S+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MS_REFRESH_TOKEN_PREFIX_RE = /^(?:M\.[A-Za-z0-9_.-]{16,}|[01]\.[A-Za-z0-9_.-]{20,})$/
const PROXY_LIKE_RE = /^(?:https?|socks[45]?h?|sk5):\/\//i

/** Codex OAuth refresh token 通常以 rt. 开头；兼容带前缀的导出字段。 */
function isCodexRefreshToken(value: string) {
  const token = value.trim()
  return /^codex[_ -]?rt\s*[:=]\s*/i.test(token) || /^rt\.[A-Za-z0-9._-]{20,}$/.test(token)
}

function normalizeCodexRefreshToken(value: string) {
  return value.trim().replace(/^codex[_ -]?rt\s*[:=]\s*/i, '').trim()
}

function isMicrosoftClientId(value: string) {
  return UUID_RE.test(value.trim())
}

function isMicrosoftRefreshToken(value: string) {
  const token = value.trim()
  if (!token || /\s/.test(token)) return false
  if (token.startsWith('{') || isCodexRefreshToken(token) || PROXY_LIKE_RE.test(token)) return false
  return MS_REFRESH_TOKEN_PREFIX_RE.test(token) || token.length >= 40
}

function parseOptionalSessionJson(value: string): string | undefined {
  if (!value.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(value)
    if (parsed.accessToken && parsed.sessionToken) return value
  } catch { /* 非合法 JSON，忽略 */ }
  return undefined
}

/** 探测分隔符：优先 `----`，回退制表符；都没有则返回 null。 */
function detectDelimiter(line: string): string | null {
  if (line.includes('----')) return '----'
  if (line.includes('\t')) return '\t'
  return null
}

/** 解析单行账号；邮箱非法或缺密码时返回 null。 */
export function parseAccountLine(rawLine: string): ParsedAccount | null {
  const line = rawLine.trim()
  if (!line) return null
  const delimiter = detectDelimiter(line)
  if (!delimiter) return null

  const parts = line.split(delimiter).map((part) => part.trim())
  const email = (parts[0] || '').toLowerCase()
  if (!EMAIL_RE.test(email)) return null

  // 字段顺序：
  // 1) 微软邮箱四段式：email----password----client_id(UUID)----refresh_token[----可选GPT密码/Codex RT/session]
  // 2) 常规格式：email----GPT密码----邮箱密码----TOTP----RT
  const field1 = parts[1] || ''
  const field2 = parts[2] || ''

  if (parts.length >= 4 && isMicrosoftClientId(field2) && isMicrosoftRefreshToken(parts[3] || '')) {
    const msClientId = field2
    const msRefreshToken = parts[3]
    const extra1 = parts[4] || ''
    const extra2 = parts[5] || ''
    let openaiPassword: string | undefined
    let oauthRefreshToken: string | undefined
    let sessionData: string | undefined

    if (extra1) {
      if (isCodexRefreshToken(extra1)) {
        oauthRefreshToken = normalizeCodexRefreshToken(extra1) || undefined
        sessionData = parseOptionalSessionJson(extra2)
      } else if (extra1.startsWith('{')) {
        sessionData = parseOptionalSessionJson(extra1)
      } else if (!PROXY_LIKE_RE.test(extra1)) {
        openaiPassword = extra1
        if (extra2 && isCodexRefreshToken(extra2)) {
          oauthRefreshToken = normalizeCodexRefreshToken(extra2) || undefined
        } else if (extra2) {
          sessionData = parseOptionalSessionJson(extra2)
        }
      }
    }

    return {
      email,
      password: field1,
      mailboxPassword: field1 || undefined,
      openaiPassword,
      msClientId,
      msRefreshToken,
      oauthRefreshToken,
      sessionData,
    }
  }

  const rtIndex = parts.findIndex((part, index) => index > 0 && isCodexRefreshToken(part))

  // RT imports are intentionally recognized before the legacy password mapping.
  // This prevents the refresh token from being mistaken for an OpenAI password.
  if (rtIndex >= 0) {
    const refreshToken = normalizeCodexRefreshToken(parts[rtIndex])
    if (!refreshToken) return null
    // 3+ fields before RT: field1=GPT密码, field2=邮箱密码
    const openai = rtIndex >= 3 ? field1 : ''
    const mailbox = rtIndex >= 3 ? field2 : field1
    const totp = rtIndex >= 4 ? parts[3] || '' : ''
    // RT 之后的字段若以 { 开头，尝试解析为预置 session JSON
    const sessionField = parts[rtIndex + 1] || ''
    let sessionData: string | undefined
    if (sessionField.startsWith('{')) {
      try {
        const parsed = JSON.parse(sessionField)
        if (parsed.accessToken && parsed.sessionToken) sessionData = sessionField
      } catch { /* 非合法 JSON，忽略 */ }
    }
    return {
      email,
      password: openai || mailbox,
      mailboxPassword: mailbox || undefined,
      openaiPassword: openai || undefined,
      oauthRefreshToken: refreshToken,
      totpSecret: totp || undefined,
      sessionData,
    }
  }

  if (!field1) return null

  if (!field2) {
    // 2 字段：单一密码既作邮箱密码（本地读 OTP），也作第三方主密码
    return { email, password: field1, mailboxPassword: field1 }
  }
  // 3+ 字段：field1=GPT密码, field2=邮箱密码
  // 第 4 字段（如有）为 TOTP 密钥（GMX / mail.com 等供应商导出格式）
  const totp = parts[3] || ''
  return {
    email,
    password: field1,
    mailboxPassword: field2,
    openaiPassword: field1,
    totpSecret: totp || undefined,
  }
}

/** 解析整段导入文本，按 email 去重（后出现的覆盖先出现的）。 */
export function parseAccountText(raw: string): ParsedAccount[] {
  const unique = new Map<string, ParsedAccount>()
  for (const line of raw.split(/\r?\n/)) {
    const parsed = parseAccountLine(line)
    if (parsed) unique.set(parsed.email, parsed)
  }
  return [...unique.values()]
}

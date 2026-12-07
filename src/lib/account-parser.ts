import type { ParsedAccount } from '../types'

/**
 * 账号导入文本解析（单一事实源）。
 *
 * 支持账号密码和 Codex RT 两类以 `----`（或制表符）分隔的格式：
 * - `email----密码`                            单密码，既作邮箱密码也作第三方主密码
 * - `email----GPT密码----邮箱密码`             含 OpenAI/GPT 密码 + 邮箱密码
 * - `email----GPT密码----邮箱密码----TOTP`     含 TOTP 2FA 密钥
 * - `email----GPT密码----邮箱密码----TOTP----Codex RT` 完整五字段（含 RT 直刷）
 * - `email----GPT密码----邮箱密码----TOTP----Codex RT----session` 六字段（含预置 session）
 * - `email----密码----Codex RT`                 两字段 RT 格式
 *
 * 字段映射（兼顾本地与第三方两条链路）：
 * - `password`        第三方主密码（向后兼容）：3+ 字段取 GPT 密码，2 字段取单密码
 * - `mailboxPassword` 邮箱密码（本地读 OTP）
 * - `openaiPassword`  OpenAI/GPT 密码
 * - `totpSecret`      TOTP 2FA 密钥（GMX 等开启两步验证的邮箱）
 */

const EMAIL_RE = /^\S+@\S+\.\S+$/

/** Codex OAuth refresh token 通常以 rt. 开头；兼容带前缀的导出字段。 */
function isCodexRefreshToken(value: string) {
  const token = value.trim()
  return /^codex[_ -]?rt\s*[:=]\s*/i.test(token) || /^rt\.[A-Za-z0-9._-]{20,}$/.test(token)
}

function normalizeCodexRefreshToken(value: string) {
  return value.trim().replace(/^codex[_ -]?rt\s*[:=]\s*/i, '').trim()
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

  // 字段顺序：email----GPT密码----邮箱密码----TOTP----RT
  // 2 字段时 parts[1] 既作 GPT 密码也作邮箱密码
  const field1 = parts[1] || ''
  const field2 = parts[2] || ''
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

/** ChatGPT 凭证识别、校验与格式转换。所有转换均在渲染进程内完成。 */

export type ExportFormat = 'cpa' | 'sub2api' | 'codex'
export type CredentialSource = 'account' | 'session-json' | 'access-token' | 'cpa' | 'sub2api' | 'codex'
export type ReadinessStatus = 'ready' | 'partial' | 'blocked'

export interface CpaAuthJson {
  type: 'codex'
  account_id: string
  email: string
  plan_type: string
  id_token: string
  access_token: string
  refresh_token: string
  last_refresh: string
  expired: string
}

export interface Sub2apiAccount {
  name: string
  platform: 'openai'
  type: 'oauth'
  credentials: {
    access_token: string
    refresh_token: string
    id_token: string
    client_id: string
    email: string
    chatgpt_account_id: string
    chatgpt_user_id: string
    plan_type: string
    expires_at: number | null
  }
  extra: { email: string }
  concurrency: number
  priority: number
  expires_at: number | null
  auto_pause_on_expired: boolean
}

export interface Sub2apiPayload {
  exported_at: string
  proxies: unknown[]
  accounts: Sub2apiAccount[]
  type: 'sub2api-data'
  version: 1
}

export interface CodexAuthJson {
  auth_mode: 'chatgpt'
  OPENAI_API_KEY: null
  tokens: { id_token: string; access_token: string; refresh_token: string; account_id: string }
  last_refresh: string
}

export interface ChatGptSessionInput {
  accessToken: string
  sessionToken?: string
  idToken?: string
  refreshToken?: string
  user?: { id?: string; email?: string; name?: string }
  account?: { id?: string; planType?: string }
  expires?: string
}

interface JwtClaims {
  aud?: string | string[]
  exp?: number
  iat?: number
  iss?: string
  sub?: string
  email?: string
  scp?: string[]
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: string
    chatgpt_user_id?: string
    user_id?: string
    chatgpt_plan_type?: string
  }
  'https://api.openai.com/profile'?: { email?: string; name?: string }
}

interface JwtHeader {
  alg?: string
  kid?: string
  typ?: string
}

export interface NormalizedCredential {
  accessToken: string
  sessionToken: string
  email: string
  accountId: string
  userId: string
  planType: string
  expiresAt: number
  idToken: string
  idTokenSynthetic: boolean
  refreshToken: string
  source: CredentialSource
}

export interface FormatReadiness {
  status: ReadinessStatus
  messages: string[]
}

export interface ConversionResult {
  cpa: string
  sub2api: string
  codex: string
  normalized: NormalizedCredential
  readiness: Record<ExportFormat, FormatReadiness>
  meta: {
    source: CredentialSource
    email: string
    accountId: string
    planType: string
    expiresAt: string
    expired: boolean
    idTokenSynthetic: boolean
  }
}

export interface BatchConversionItem {
  id: string
  label: string
  result: ConversionResult | null
  error?: string
}

export interface CredentialExportFile {
  name: string
  content: string
}

export function parseJwtPayload(token: string): JwtClaims {
  return parseJwtPart(token, 1)
}

function parseJwtHeader(token: string): JwtHeader {
  return parseJwtPart(token, 0)
}

function parseJwtPart<T extends Record<string, unknown>>(token: string, index: number): T {
  try {
    const parts = token.trim().split('.')
    if (parts.length !== 3 || !parts[index]) return {} as T
    const base64 = parts[index].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' ? parsed as T : {} as T
  } catch {
    return {} as T
  }
}

function isSignedOpenAiIdToken(token: string) {
  const parts = token.trim().split('.')
  if (parts.length !== 3 || !parts[2]) return false
  const header = parseJwtHeader(token)
  const claims = parseJwtPayload(token)
  return Boolean(
    header.alg && /^(?:RS|PS|ES)\d+$/i.test(header.alg) &&
    header.kid &&
    claims.sub &&
    claims.exp &&
    claims.iss && /^https:\/\/auth\.openai\.com\/?$/i.test(claims.iss)
  )
}

export function isLikelyOpenAiAccessToken(token: string) {
  const trimmed = token.trim()
  if (trimmed.split('.').length !== 3) return false
  const claims = parseJwtPayload(trimmed)
  if (!claims.sub || (!claims.exp && !claims.iat)) return false
  const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : []
  return Boolean(
    claims['https://api.openai.com/auth'] ||
    claims['https://api.openai.com/profile'] ||
    audiences.some((value) => /api\.openai\.com/i.test(value)) ||
    claims.scp?.some((value) => /model\.(?:read|request)|openid/i.test(value))
  )
}

function normalizeFromParts(input: ChatGptSessionInput, source: CredentialSource): NormalizedCredential | null {
  const accessToken = String(input.accessToken || '').trim()
  const claims = parseJwtPayload(accessToken)
  if (!accessToken || !claims.sub) return null
  const auth = claims['https://api.openai.com/auth']
  const profile = claims['https://api.openai.com/profile']
  const email = input.user?.email || profile?.email || claims.email || ''
  const accountId = input.account?.id || auth?.chatgpt_account_id || ''
  const userId = input.user?.id || auth?.chatgpt_user_id || auth?.user_id || claims.sub || ''
  const planType = (input.account?.planType || auth?.chatgpt_plan_type || 'free').toLowerCase()
  const expiresAt = claims.exp || (input.expires ? Math.floor(Date.parse(input.expires) / 1000) : 0) || 0
  const suppliedIdToken = String(input.idToken || '').trim()
  const idToken = isSignedOpenAiIdToken(suppliedIdToken) ? suppliedIdToken : ''
  return {
    accessToken,
    sessionToken: String(input.sessionToken || '').trim(),
    email,
    accountId,
    userId,
    planType,
    expiresAt,
    // 缺失就保持为空。伪造 alg=none 的 JWT 会让预览看似完整，但不能通过上游签名校验。
    idToken,
    idTokenSynthetic: !idToken,
    refreshToken: String(input.refreshToken || '').trim(),
    source,
  }
}

export function normalizeFromSession(input: ChatGptSessionInput) {
  return normalizeFromParts(input, 'session-json')
}

export function normalizeFromAccountRecord(record: {
  credentials?: {
    accessToken?: string
    refreshCookie?: string
    oauthAccessToken?: string
    oauthRefreshToken?: string
    oauthIdToken?: string
    oauthExpiresAt?: string
  }
  accountInfo?: { email?: string; accountId?: string; userId?: string; planType?: string; expiresAt?: string }
  rechargeToken?: { accessToken?: string; sessionToken?: string; user?: { email?: string; id?: string }; account?: { id?: string; planType?: string }; expires?: string }
  email?: string
}): NormalizedCredential | null {
  const accessToken = record.credentials?.oauthAccessToken || record.credentials?.accessToken || record.rechargeToken?.accessToken || ''
  return normalizeFromParts({
    accessToken,
    sessionToken: record.credentials?.refreshCookie || record.rechargeToken?.sessionToken,
    refreshToken: record.credentials?.oauthRefreshToken,
    idToken: record.credentials?.oauthIdToken,
    user: {
      email: record.accountInfo?.email || record.rechargeToken?.user?.email || record.email,
      id: record.accountInfo?.userId || record.rechargeToken?.user?.id,
    },
    account: {
      id: record.accountInfo?.accountId || record.rechargeToken?.account?.id,
      planType: record.accountInfo?.planType || record.rechargeToken?.account?.planType,
    },
    expires: record.credentials?.oauthExpiresAt || record.accountInfo?.expiresAt || record.rechargeToken?.expires,
  }, 'account')
}

export function normalizeFromRawToken(token: string) {
  if (!isLikelyOpenAiAccessToken(token)) return null
  return normalizeFromParts({ accessToken: token.trim() }, 'access-token')
}

export function toCpaJson(credential: NormalizedCredential): CpaAuthJson {
  return {
    type: 'codex',
    account_id: credential.accountId,
    email: credential.email,
    plan_type: credential.planType,
    id_token: credential.idToken,
    access_token: credential.accessToken,
    refresh_token: credential.refreshToken,
    last_refresh: new Date().toISOString(),
    expired: credential.expiresAt ? new Date(credential.expiresAt * 1000).toISOString() : '',
  }
}

export function toSub2apiAccount(credential: NormalizedCredential): Sub2apiAccount {
  return {
    name: credential.email || credential.accountId || 'unknown',
    platform: 'openai',
    type: 'oauth',
    credentials: {
      access_token: credential.accessToken,
      refresh_token: credential.refreshToken,
      id_token: credential.idToken,
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      email: credential.email,
      chatgpt_account_id: credential.accountId,
      chatgpt_user_id: credential.userId,
      plan_type: credential.planType,
      expires_at: credential.expiresAt || null,
    },
    extra: { email: credential.email },
    concurrency: 0,
    priority: 0,
    expires_at: credential.expiresAt || null,
    auto_pause_on_expired: true,
  }
}

export function toSub2apiPayload(accounts: Sub2apiAccount[]): Sub2apiPayload {
  return {
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    proxies: [],
    accounts,
    type: 'sub2api-data',
    version: 1,
  }
}

export function toCodexAuthJson(credential: NormalizedCredential): CodexAuthJson {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: credential.idToken,
      access_token: credential.accessToken,
      refresh_token: credential.refreshToken,
      account_id: credential.accountId,
    },
    last_refresh: new Date().toISOString(),
  }
}

function getReadiness(credential: NormalizedCredential): Record<ExportFormat, FormatReadiness> {
  const expired = Boolean(credential.expiresAt && credential.expiresAt * 1000 <= Date.now())
  const common = expired ? ['Access Token 已过期，请先重新获取'] : []
  const oauthMessages = (formatName: 'CPA' | 'sub2api') => [
    ...common,
    ...(!credential.refreshToken ? [`缺少 OAuth Refresh Token：Access Token 到期后 ${formatName} 无法自动续期；请点击“补全 OAuth”完成 Codex 授权`] : []),
    ...(credential.idTokenSynthetic ? ['缺少 OpenAI 签名的 ID Token：系统不会再生成无效占位 Token'] : []),
  ]
  const cpaMessages = oauthMessages('CPA')
  const cpa: FormatReadiness = {
    status: expired || !credential.refreshToken || credential.idTokenSynthetic ? 'blocked' : 'ready',
    messages: cpaMessages,
  }
  // sub2api 的 OpenAI OAuth 账号必须可轮换；缺少 RT 的账号在 AT 到期后会被停用，不能标成可导出。
  const sub2apiMessages = oauthMessages('sub2api')
  const sub2api: FormatReadiness = {
    status: expired || !credential.refreshToken || credential.idTokenSynthetic ? 'blocked' : 'ready',
    messages: sub2apiMessages,
  }
  const codexMessages = [...oauthMessages('sub2api'), ...(!credential.accountId ? ['缺少 Account ID'] : [])]
  const codex: FormatReadiness = {
    status: expired || !credential.accountId ? 'blocked' : codexMessages.length ? 'partial' : 'ready',
    messages: codexMessages,
  }
  return { cpa, sub2api, codex }
}

function buildResult(credential: NormalizedCredential): ConversionResult {
  const expired = Boolean(credential.expiresAt && credential.expiresAt * 1000 <= Date.now())
  return {
    cpa: JSON.stringify(toCpaJson(credential), null, 2),
    sub2api: JSON.stringify(toSub2apiPayload([toSub2apiAccount(credential)]), null, 2),
    codex: JSON.stringify(toCodexAuthJson(credential), null, 2),
    normalized: credential,
    readiness: getReadiness(credential),
    meta: {
      source: credential.source,
      email: credential.email,
      accountId: credential.accountId,
      planType: credential.planType,
      expiresAt: credential.expiresAt ? new Date(credential.expiresAt * 1000).toISOString() : '',
      expired,
      idTokenSynthetic: credential.idTokenSynthetic,
    },
  }
}

export function convertFromSession(input: ChatGptSessionInput) {
  const credential = normalizeFromSession(input)
  return credential ? buildResult(credential) : null
}

export function convertFromAccountRecord(record: Parameters<typeof normalizeFromAccountRecord>[0]) {
  const credential = normalizeFromAccountRecord(record)
  return credential ? buildResult(credential) : null
}

export function convertFromRawToken(token: string) {
  const credential = normalizeFromRawToken(token)
  return credential ? buildResult(credential) : null
}

function convertParsedObject(value: unknown): ConversionResult[] {
  if (!value || typeof value !== 'object') return []
  if (Array.isArray(value)) return value.flatMap(convertParsedObject)
  const parsed = value as Record<string, any>
  if (Array.isArray(parsed.accounts)) {
    return parsed.accounts.flatMap((account: any) => {
      const credentials = account?.credentials
      if (!credentials?.access_token) return []
      const normalized = normalizeFromParts({
        accessToken: credentials.access_token,
        refreshToken: credentials.refresh_token,
        idToken: credentials.id_token,
        user: { email: account.name },
      }, 'sub2api')
      return normalized ? [buildResult(normalized)] : []
    })
  }
  if (typeof parsed.accessToken === 'string') {
    const normalized = normalizeFromParts(parsed as ChatGptSessionInput, 'session-json')
    return normalized ? [buildResult(normalized)] : []
  }
  if (parsed.type === 'codex' && typeof parsed.access_token === 'string') {
    const normalized = normalizeFromParts({
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token,
      idToken: parsed.id_token,
      user: { email: parsed.email },
      account: { id: parsed.account_id, planType: parsed.plan_type },
      expires: parsed.expired,
    }, 'cpa')
    return normalized ? [buildResult(normalized)] : []
  }
  if (parsed.auth_mode === 'chatgpt' && parsed.tokens?.access_token) {
    const normalized = normalizeFromParts({
      accessToken: parsed.tokens.access_token,
      refreshToken: parsed.tokens.refresh_token,
      idToken: parsed.tokens.id_token,
      account: { id: parsed.tokens.account_id },
    }, 'codex')
    return normalized ? [buildResult(normalized)] : []
  }
  return []
}

export function autoConvert(input: string): ConversionResult | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  try {
    const converted = convertParsedObject(JSON.parse(trimmed))
    if (converted.length) return converted[0]
  } catch {
    // 继续识别裸 Access Token；Session Token 不会在这里被误识别。
  }
  return convertFromRawToken(trimmed)
}

export function parseCredentialBatch(input: string): BatchConversionItem[] {
  const trimmed = input.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed)
    const values = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.accounts)
        ? parsed.accounts.map((account: unknown) => ({ accounts: [account] }))
        : [parsed]
    return values.map((value: unknown, index: number) => {
      const result = convertParsedObject(value)[0] || null
      return {
        id: `${result?.meta.email || result?.meta.accountId || 'credential'}-${index}`,
        label: result?.meta.email || result?.meta.accountId || `凭证 ${index + 1}`,
        result,
        error: result ? undefined : 'JSON 中缺少可识别的 Access Token 字段',
      }
    })
  } catch {
    // 按行解析。
  }
  return trimmed.split(/\r?\n/).map((raw, index) => raw.trim()).filter(Boolean).map((line, index) => {
    let candidate = line
    let label = `第 ${index + 1} 行`
    const fields = line.split('----').map((field) => field.trim())
    const tokenIndex = fields.findIndex(isLikelyOpenAiAccessToken)
    if (tokenIndex >= 0) {
      candidate = fields[tokenIndex]
      label = fields.find((field) => /^\S+@\S+\.\S+$/.test(field)) || label
    }
    const result = autoConvert(candidate)
    return {
      id: `line-${index}`,
      label: result?.meta.email || label,
      result,
      error: result ? undefined : '未识别到有效的 OpenAI Access Token 或凭证 JSON',
    }
  })
}

export function batchConvertToSub2api(records: Parameters<typeof normalizeFromAccountRecord>[0][]) {
  const credentials = records.map(normalizeFromAccountRecord).filter((value): value is NormalizedCredential => Boolean(value))
  return JSON.stringify(toSub2apiPayload(credentials.map(toSub2apiAccount)), null, 2)
}

export function createCredentialExportFiles(results: ConversionResult[], format: ExportFormat): CredentialExportFile[] {
  const usable = results.filter((result) => result.readiness[format].status !== 'blocked')
  if (format === 'sub2api') {
    return [{
      name: 'sub2api-import.json',
      content: JSON.stringify(toSub2apiPayload(usable.map((result) => toSub2apiAccount(result.normalized))), null, 2),
    }]
  }
  const usedNames = new Map<string, number>()
  return usable.map((result, index) => {
    const identity = sanitizeFileName(result.meta.email || result.meta.accountId || `account-${index + 1}`)
    const occurrence = usedNames.get(identity) || 0
    usedNames.set(identity, occurrence + 1)
    const uniqueIdentity = occurrence ? `${identity}-${occurrence + 1}` : identity
    return {
      name: `${uniqueIdentity}-${format === 'cpa' ? 'cpa-auth' : 'codex-auth'}.json`,
      content: result[format],
    }
  })
}

function sanitizeFileName(value: string) {
  return value.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').replace(/[. ]+$/g, '').slice(0, 100) || 'account'
}

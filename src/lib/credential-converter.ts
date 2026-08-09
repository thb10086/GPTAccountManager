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
  id_token_synthetic?: boolean
  access_token: string
  session_token: string
  last_refresh: string
  expired: string
}

export interface Sub2apiAccount {
  name: string
  platform: 'openai'
  type: 'oauth'
  credentials: { access_token: string; refresh_token: string; id_token: string }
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
  try {
    const parts = token.trim().split('.')
    if (parts.length !== 3 || !parts[1]) return {}
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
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

function base64UrlEncode(data: string) {
  return btoa(unescape(encodeURIComponent(data))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function buildSyntheticIdToken(params: { email: string; accountId: string; userId: string; planType: string; exp: number }) {
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'none', typ: 'JWT' }
  const payload = {
    sub: params.userId,
    email: params.email,
    'https://api.openai.com/auth': {
      chatgpt_account_id: params.accountId,
      chatgpt_user_id: params.userId,
      chatgpt_plan_type: params.planType,
    },
    'https://api.openai.com/profile': { email: params.email },
    exp: params.exp || now + 3600,
    iat: now,
    cpa_synthetic: true,
  }
  return `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}.`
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
  return {
    accessToken,
    sessionToken: String(input.sessionToken || '').trim(),
    email,
    accountId,
    userId,
    planType,
    expiresAt,
    idToken: suppliedIdToken || buildSyntheticIdToken({ email, accountId, userId, planType, exp: expiresAt }),
    idTokenSynthetic: !suppliedIdToken,
    refreshToken: String(input.refreshToken || '').trim(),
    source,
  }
}

export function normalizeFromSession(input: ChatGptSessionInput) {
  return normalizeFromParts(input, 'session-json')
}

export function normalizeFromAccountRecord(record: {
  credentials?: { accessToken?: string; refreshCookie?: string }
  accountInfo?: { email?: string; accountId?: string; userId?: string; planType?: string; expiresAt?: string }
  rechargeToken?: { accessToken?: string; sessionToken?: string; user?: { email?: string; id?: string }; account?: { id?: string; planType?: string }; expires?: string }
  email?: string
}): NormalizedCredential | null {
  const accessToken = record.credentials?.accessToken || record.rechargeToken?.accessToken || ''
  return normalizeFromParts({
    accessToken,
    sessionToken: record.credentials?.refreshCookie || record.rechargeToken?.sessionToken,
    user: {
      email: record.accountInfo?.email || record.rechargeToken?.user?.email || record.email,
      id: record.accountInfo?.userId || record.rechargeToken?.user?.id,
    },
    account: {
      id: record.accountInfo?.accountId || record.rechargeToken?.account?.id,
      planType: record.accountInfo?.planType || record.rechargeToken?.account?.planType,
    },
    expires: record.accountInfo?.expiresAt || record.rechargeToken?.expires,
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
    id_token_synthetic: credential.idTokenSynthetic || undefined,
    access_token: credential.accessToken,
    session_token: credential.sessionToken,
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
    },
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
  const cpa: FormatReadiness = {
    status: expired ? 'blocked' : credential.sessionToken && !credential.idTokenSynthetic ? 'ready' : 'partial',
    messages: [...common, ...(!credential.sessionToken ? ['缺少 Session Token，无法恢复网页登录态'] : []), ...(credential.idTokenSynthetic ? ['ID Token 为本地合成值'] : [])],
  }
  const oauthMessages = [...common, ...(!credential.refreshToken ? ['缺少 OAuth Refresh Token，Access Token 过期后无法自动刷新'] : []), ...(credential.idTokenSynthetic ? ['缺少真实签名 ID Token'] : [])]
  const sub2api: FormatReadiness = { status: expired ? 'blocked' : oauthMessages.length ? 'partial' : 'ready', messages: oauthMessages }
  const codexMessages = [...oauthMessages, ...(!credential.accountId ? ['缺少 Account ID'] : [])]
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
      sessionToken: parsed.session_token,
      idToken: parsed.id_token_synthetic ? '' : parsed.id_token,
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

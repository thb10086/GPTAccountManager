export const DEFAULT_THIRD_PARTY_LOGIN_ENDPOINT =
  'https://mailshop.closeai.hk/api/user/gpt/relogin/run'

export interface ThirdPartyLoginConfig {
  endpoint: string
  apiKey: string
}

export interface ThirdPartyLoginConfigView {
  endpoint: string
  hasApiKey: boolean
  apiKeyMasked: string
}

export function normalizeThirdPartyLoginEndpoint(raw: string) {
  const url = new URL(String(raw || DEFAULT_THIRD_PARTY_LOGIN_ENDPOINT).trim())
  if (url.protocol !== 'https:') throw new Error('第三方登录接口必须使用 HTTPS')
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

export function thirdPartyLoginConfigView(config: ThirdPartyLoginConfig): ThirdPartyLoginConfigView {
  const apiKey = String(config.apiKey || '')
  return {
    endpoint: normalizeThirdPartyLoginEndpoint(config.endpoint),
    hasApiKey: Boolean(apiKey),
    apiKeyMasked: maskApiKey(apiKey),
  }
}

export function maskApiKey(apiKey: string) {
  if (!apiKey) return ''
  if (apiKey.length <= 10) return `${apiKey.slice(0, 2)}••••${apiKey.slice(-2)}`
  return `${apiKey.slice(0, 7)}••••••${apiKey.slice(-4)}`
}

export function thirdPartyProbeBody() {
  return {
    accounts: [],
    outputDelimiter: '----',
    outputFields: ['email'],
    outputTemplate: '',
    taskId: 'gpt-account-manager-config-test',
  }
}

export function looksLikeAuthenticationFailure(status: number, payloadText: string) {
  if (status === 401 || status === 403) return true
  return /(?:unauthori[sz]ed|forbidden|invalid\s*(?:api[-_ ]?)?key|api\s*key.*invalid|鉴权失败|密钥无效|无效.*密钥)/i
    .test(payloadText)
}

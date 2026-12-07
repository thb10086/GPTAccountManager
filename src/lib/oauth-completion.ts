/**
 * OAuth 凭证补全的纯协议编排器。
 *
 * 这里故意不提供浏览器授权回调：转换与批量任务必须能够无人值守运行，
 * 不能因为某个账户需要交互而弹出窗口或阻塞整条队列。
 */

export interface OAuthCredentialSet {
  accessToken: string
  refreshToken: string
  idToken: string
  expiresAt?: string
}

export interface OAuthProtocolSnapshot {
  credentials: {
    oauthAccessToken?: string
    oauthRefreshToken?: string
    oauthIdToken?: string
    oauthExpiresAt?: string
    oauthError?: string
  }
}

export interface OAuthCompletionResponse<T> {
  success: boolean
  data?: T
  error?: string
}

export type OAuthCompletionOutcome<TSnapshot extends OAuthProtocolSnapshot> =
  | { success: true; source: 'refresh'; credentials: OAuthCredentialSet }
  | { success: true; source: 'protocol'; snapshot: TSnapshot }
  | { success: false; error: string; snapshot?: TSnapshot }

interface CompleteOAuthOptions<TSnapshot extends OAuthProtocolSnapshot> {
  refreshToken?: string
  refresh?: (refreshToken: string) => Promise<OAuthCompletionResponse<OAuthCredentialSet>>
  protocol: () => Promise<OAuthCompletionResponse<TSnapshot>>
}

function missingCredentialNames(value: {
  accessToken?: string
  refreshToken?: string
  idToken?: string
}) {
  return [
    !value.accessToken && 'Access Token',
    !value.refreshToken && 'Refresh Token',
    !value.idToken && 'ID Token',
  ].filter((name): name is string => Boolean(name))
}

function withRefreshContext(message: string, refreshError: string) {
  return refreshError ? `Refresh Token 刷新失败：${refreshError}；${message}` : message
}

export async function completeOAuthWithoutBrowser<TSnapshot extends OAuthProtocolSnapshot>(
  options: CompleteOAuthOptions<TSnapshot>
): Promise<OAuthCompletionOutcome<TSnapshot>> {
  const refreshToken = String(options.refreshToken || '').trim()
  let refreshError = ''

  if (refreshToken) {
    if (!options.refresh) {
      refreshError = '当前客户端不支持 OAuth 刷新'
    } else {
      try {
        const response = await options.refresh(refreshToken)
        if (response.success && response.data) {
          const missing = missingCredentialNames(response.data)
          if (missing.length === 0) return { success: true, source: 'refresh', credentials: response.data }
          refreshError = `刷新响应不完整（缺少 ${missing.join('、')}）`
        } else {
          refreshError = response.error || 'Refresh Token 已失效或被拒绝'
        }
      } catch (error) {
        refreshError = error instanceof Error ? error.message : 'OAuth 刷新请求异常'
      }
    }
  }

  let response: OAuthCompletionResponse<TSnapshot>
  try {
    response = await options.protocol()
  } catch (error) {
    const detail = error instanceof Error ? error.message : '本地登录服务请求异常'
    return { success: false, error: withRefreshContext(`纯协议 OAuth 自动补全失败：${detail}`, refreshError) }
  }
  if (!response.success || !response.data) {
    return {
      success: false,
      error: withRefreshContext(`纯协议 OAuth 自动补全失败：${response.error || '本地登录服务未返回账户数据'}`, refreshError),
    }
  }

  const credentials = response.data.credentials
  const missing = missingCredentialNames({
    accessToken: credentials.oauthAccessToken,
    refreshToken: credentials.oauthRefreshToken,
    idToken: credentials.oauthIdToken,
  })
  if (missing.length > 0) {
    const cause = String(credentials.oauthError || '').trim()
    const detail = `纯协议 OAuth 未取得完整凭证（缺少 ${missing.join('、')}）${cause ? `：${cause}` : '；请检查代理、邮箱取码或账户是否需要人工验证'}`
    return { success: false, error: withRefreshContext(detail, refreshError), snapshot: response.data }
  }

  return { success: true, source: 'protocol', snapshot: response.data }
}

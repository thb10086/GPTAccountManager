export interface ParsedRechargeApiError {
  httpStatus: number
  code: string
  message: string
  suggestion: string
  retryAfterSeconds?: number
}

const ERROR_GUIDANCE: Record<string, { title: string; suggestion: string }> = {
  no_available_card: {
    title: '卡池暂时没有可用资源',
    suggestion: '任务会等待卡池容量恢复后再尝试，无需连续点击重试。',
  },
  account_recharge_in_progress: {
    title: '该账号已有充值任务',
    suggestion: '请等待原任务结束；如果客户端中看不到原任务，请联系充值站点按账号核对。',
  },
  api_concurrency_limit_exceeded: {
    title: '充值站点并发额度已满',
    suggestion: '任务会回到等待队列，服务端释放名额后继续。',
  },
  api_daily_limit_exceeded: {
    title: '今日充值任务额度已用完',
    suggestion: '本批次已暂停，请等待额度重置或联系充值站点管理员。',
  },
  api_daily_amount_limit_exceeded: {
    title: '今日充值金额额度不足',
    suggestion: '本批次已暂停，请等待额度重置或联系充值站点管理员。',
  },
  external_order_conflict: {
    title: '充值订单信息发生冲突',
    suggestion: '同一订单号已关联其他 Token、套餐或地区。请先核对原订单，不要继续重试或盲目新建订单。',
  },
  account_payment_temporarily_blocked: {
    title: '该账号暂时不能再次发起支付',
    suggestion: '请按照服务端提示等待保护期结束，期间不要连续重试。',
  },
  api_key_invalid: { title: '充值 API Key 无效', suggestion: '请在充值设置中更新正确的 API Key。' },
  api_key_revoked: { title: '充值 API Key 已撤销', suggestion: '请联系充值站点管理员更换 API Key。' },
  api_key_expired: { title: '充值 API Key 已过期', suggestion: '请联系充值站点管理员更换 API Key。' },
  api_identity_missing: { title: '充值接口身份不存在', suggestion: '请联系充值站点管理员检查开发者账户。' },
  api_client_disabled: { title: '充值开发者账户已停用', suggestion: '请联系充值站点管理员恢复开发者账户。' },
  ip_not_allowed: { title: '当前网络出口未加入白名单', suggestion: '请将当前出口 IP 加入充值站点白名单。' },
  scope_denied: { title: 'API Key 缺少充值权限', suggestion: '请联系充值站点管理员补充 jobs:create 权限。' },
  plan_not_allowed: { title: '当前账户未开放该充值套餐', suggestion: '请刷新套餐列表或联系充值站点开通该套餐。' },
  region_not_allowed: { title: '当前账户未开放该充值地区', suggestion: '请刷新套餐列表并选择已开放地区。' },
  trusted_proxy_required: { title: '充值接口入口不正确', suggestion: '请检查充值站点 Base URL，必须使用正式 API 地址。' },
  blacklisted: { title: '充值请求被运营规则拦截', suggestion: '请停止重试并联系充值站点管理员核对账号或出口 IP。' },
  validation_error: { title: '提交的充值参数不正确', suggestion: '请核对账号 Token、套餐、地区和订单号后再提交。' },
  rate_limited: { title: '请求过于频繁', suggestion: '任务会按照服务端要求等待后再尝试。' },
}

export class RechargeApiError extends Error {
  readonly status: number
  readonly code: string
  readonly suggestion: string
  readonly retryAfterSeconds?: number

  constructor(value: ParsedRechargeApiError) {
    const guidance = ERROR_GUIDANCE[value.code]
    const title = guidance?.title || httpStatusTitle(value.httpStatus)
    const suggestion = guidance?.suggestion || value.suggestion
    const message = value.message && value.message !== title ? `${title}：${value.message}` : title
    super(`${message}（${value.code} · HTTP ${value.httpStatus}）`)
    this.name = 'RechargeApiError'
    this.status = value.httpStatus
    this.code = value.code
    this.suggestion = suggestion
    this.retryAfterSeconds = value.retryAfterSeconds
  }
}

export function parseRechargeApiError(
  status: number,
  payload: unknown,
  retryAfterHeader?: string | null,
  rawBody = '',
): ParsedRechargeApiError {
  const body = asRecord(payload)
  const detail = body.detail
  const retryAfterSeconds = parseRetryAfter(retryAfterHeader)

  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const value = asRecord(detail)
    const code = stringValue(value.code) || `http_${status}`
    return {
      httpStatus: status,
      code,
      message: stringValue(value.message) || httpStatusTitle(status),
      suggestion: ERROR_GUIDANCE[code]?.suggestion || defaultSuggestion(status),
      retryAfterSeconds,
    }
  }

  if (Array.isArray(detail)) {
    const messages = detail.map((entry) => {
      const value = asRecord(entry)
      const location = Array.isArray(value.loc) ? value.loc.map(String).filter((part) => part !== 'body').join('.') : ''
      const message = stringValue(value.msg)
      return [location, message].filter(Boolean).join('：')
    }).filter(Boolean)
    return {
      httpStatus: status,
      code: 'validation_error',
      message: messages.join('；') || '请求参数校验失败',
      suggestion: ERROR_GUIDANCE.validation_error.suggestion,
      retryAfterSeconds,
    }
  }

  const detailText = typeof detail === 'string' ? detail.trim() : ''
  const fallbackText = stringValue(body.message) || stringValue(body.error)
  const safeRawBody = rawBody && !/^\s*</.test(rawBody) && rawBody.length <= 500 ? rawBody.trim() : ''
  const code = status === 429 ? 'rate_limited' : `http_${status}`
  return {
    httpStatus: status,
    code,
    message: detailText || fallbackText || safeRawBody || httpStatusTitle(status),
    suggestion: ERROR_GUIDANCE[code]?.suggestion || defaultSuggestion(status),
    retryAfterSeconds,
  }
}

export function rechargeErrorPayload(error: unknown, fallback: string) {
  if (error instanceof RechargeApiError) {
    return {
      error: error.message || fallback,
      errorCode: error.code,
      httpStatus: error.status,
      suggestion: error.suggestion,
      retryAfterSeconds: error.retryAfterSeconds,
    }
  }
  return { error: error instanceof Error && error.message ? error.message : fallback }
}

function httpStatusTitle(status: number) {
  if (status === 400) return '充值请求不符合业务规则'
  if (status === 401) return '充值接口鉴权失败'
  if (status === 403) return '充值接口拒绝访问'
  if (status === 404) return '未找到充值任务'
  if (status === 409) return '充值任务存在状态冲突'
  if (status === 422) return '充值参数校验失败'
  if (status === 429) return '充值接口请求过于频繁'
  if (status >= 500) return '充值服务暂时异常'
  return `充值请求失败（HTTP ${status}）`
}

function defaultSuggestion(status: number) {
  if (status === 401 || status === 403) return '请检查充值站点配置；修正前本批次不会继续提交。'
  if (status === 409) return '请根据服务端提示处理冲突，不要连续点击重试。'
  if (status === 422) return ERROR_GUIDANCE.validation_error.suggestion
  if (status === 429) return ERROR_GUIDANCE.rate_limited.suggestion
  if (status >= 500) return '系统会先按订单号核对服务端结果，再决定是否重试。'
  return '请核对充值配置与账户状态后再试。'
}

function parseRetryAfter(value?: string | null) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds)
  const target = Date.parse(value)
  return Number.isFinite(target) ? Math.max(0, Math.ceil((target - Date.now()) / 1000)) : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringValue(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

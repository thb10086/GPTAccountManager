export interface BillingInfo {
  chargedCredits?: number
  creditsBalance?: number
  unitPrice?: number
}

export interface AccountCredentials {
  email: string
  accessToken: string
  /** Access Token 自身的 JWT 过期时间。 */
  accessTokenExpiresAt?: string
  /** Web Session Cookie 的有效期；它和 Access Token 有效期不是一回事。 */
  sessionExpiresAt?: string
  /** 最近一次使用 Web Session 换取 Access Token 的时间。 */
  lastRefreshedAt?: string
  refreshCookie: string
  /** Codex OAuth access token；用于 sub2api/Codex，不等同于 Web access token。 */
  oauthAccessToken?: string
  /** 可轮换的 OpenAI OAuth refresh token。 */
  oauthRefreshToken?: string
  /** OpenAI 签名的 OIDC ID token。 */
  oauthIdToken?: string
  oauthExpiresAt?: string
  oauthLastRefreshedAt?: string
  oauthError?: string
  /** 微软邮箱取码时若触发 RT 轮换，主进程随本次快照带回最新值。 */
  msRefreshToken?: string
  /** 未注册邮箱自动注册 GPT 账号时设置的登录密码。 */
  registeredPassword?: string
  /** 本次导入是否触发并完成了未注册 GPT 账号自动注册。 */
  newlyRegistered?: boolean
  /** 账号注册态：新注册 / 已有 GPT 账号 / 未完成注册 / 未知。 */
  registrationStatus?: AccountRegistrationStatus
  apiKey: string
  billingInfo?: BillingInfo
}

export interface AccountInfo {
  email: string
  name: string
  userId: string
  accountId: string
  planType: string
  planTypeSource?: 'accounts' | 'token' | 'unknown'
  emailVerified: boolean
  sessionId: string
  issuedAt: string
  expiresAt: string
  fetchedAt: string
  meData?: Record<string, unknown>
  accountsData?: Record<string, unknown>
  warnings?: string[]
}

export interface CodexUsageWindow {
  usedPercent?: number
  remainingPercent?: number
  windowDurationMins?: number
  resetAt?: string
  resetAfterSeconds?: number
}

/** A banked Codex rate-limit reset returned by the WHAM usage endpoint. */
export interface CodexResetCredit {
  id?: string
  resetType?: string
  status?: string
  grantedAt?: string
  expiresAt?: string
  title?: string
  description?: string
}

export interface CodexResetCredits {
  /** Authoritative number of resets currently available. */
  availableCount: number
  totalEarnedCount?: number
  credits?: CodexResetCredit[]
}

/** Codex OAuth usage snapshot returned by the WHAM usage endpoint. */
export interface CodexUsage {
  fiveHour?: CodexUsageWindow
  sevenDay?: CodexUsageWindow
  resetCredits?: CodexResetCredits
  planType?: string
  fetchedAt: string
  error?: string
}

export interface RechargeToken {
  user: {
    id: string
    name: string
    email: string
    image: string | null
    picture: string | null
    idp: string
    iat?: number
    mfa: boolean
  }
  expires: string
  accessToken: string
  authProvider: string
  sessionToken: string
  account: {
    id: string
    planType: string
    structure: string
    workspaceType: string
  }
}

export type PaymentLinkPlan = 'plus' | 'pro_x5' | 'pro_x20'

export interface PaymentLinkOptions {
  plan: PaymentLinkPlan
  region: 'PH'
}

export interface PaymentLinkRecord {
  id: string
  url: string
  checkoutSessionId: string
  processorEntity: string
  provider: string
  plan: PaymentLinkPlan
  region: 'PH'
  currency: 'PHP'
  createdAt: string
  expiresAt?: string
  source: 'stripe_hosted' | 'chatgpt_checkout'
  warning?: string
}

export type RechargeJobStatus = 'queued' | 'claimed' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface PartnerRechargeLog {
  id: number
  level: string
  stage: string | null
  message: string
  created_at: string
}

export interface PartnerRechargeJob {
  job_id: string
  external_order_id: string
  task_type: string
  status: RechargeJobStatus | string
  progress_percent: number
  stage: string
  plan: string
  region: string
  account_email: string | null
  estimated_amount_minor: number
  actual_amount_minor: number | null
  currency: string
  fail_code: string | null
  fail_reason: string | null
  created_at: string
  queued_at: string | null
  started_at: string | null
  finished_at: string | null
  /** Locally cached progress logs returned by the partner API. */
  logs?: PartnerRechargeLog[]
}

export interface RechargeJobDetail {
  job: PartnerRechargeJob
  logs: PartnerRechargeLog[]
}

export interface RechargeHistoryItem {
  accountId: string
  job: PartnerRechargeJob
}

export type RechargeQueueItemStatus =
  | 'queued'
  | 'preparing'
  | 'submitting'
  | 'waiting_capacity'
  | 'waiting_server_slot'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'needs_attention'
  | 'cancelled'

export type RechargeBatchStatus = 'queued' | 'running' | 'paused' | 'completed' | 'cancelled'

export interface RechargeQueueItem {
  id: string
  batchId: string
  accountId: string
  email: string
  sortOrder: number
  status: RechargeQueueItemStatus
  stage: string
  progressPercent: number
  externalOrderId: string
  jobId?: string
  error?: string
  errorCode?: string
  httpStatus?: number
  suggestion?: string
  retryable?: boolean
  /** Post-recharge Codex credential preparation runs on an isolated queue. */
  oauthStatus?: 'queued' | 'running' | 'ready' | 'pending' | 'unavailable'
  attempts: number
  nextAttemptAt?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  updatedAt: string
}

export interface RechargeBatch {
  autoRefund?: import('./refund').AutoRefundPolicy
  id: string
  plan: string
  planLabel: string
  region: string
  /** Submission mode sent to the recharge provider. Legacy batches default to oaics. */
  chargeStrategy?: RechargeChargeStrategy
  currency: string
  estimatedAmountMinor: number
  concurrency: number
  status: RechargeBatchStatus
  pauseReason?: string
  /** Temporary server/capacity backoff shared by all items in this batch. */
  nextDispatchAt?: string
  createdAt: string
  updatedAt: string
  items: RechargeQueueItem[]
}

export type ActiveAccountStatus = 'idle' | 'importing' | 'ready' | 'expired' | 'error'
export type AccountStatus = ActiveAccountStatus | 'archived'
export type AccountRegistrationStatus = 'newly_registered' | 'existing' | 'unregistered' | 'unknown'

export interface AccountRecord {
  id: string
  email: string
  password: string
  /** 邮箱密码：本地登录用于 mail.com 读取 OTP；缺省时回退 password。 */
  mailboxPassword?: string
  /** OpenAI/GPT 密码：本地登录可选（passwordless 账号可为空）。 */
  openaiPassword?: string
  /** 邮箱 2FA/TOTP 密钥（GMX 等需要两步验证的邮箱）。 */
  totpSecret?: string
  /** 微软邮箱 OAuth2 Client ID（email----password----client_id----refresh_token）。 */
  msClientId?: string
  /** 微软邮箱 OAuth2 Refresh Token（支持 Graph / IMAP XOAUTH2 取码与自动轮换回写）。 */
  msRefreshToken?: string
  /** 账号注册状态：用于明确区分新协议注册、已有 GPT 账号或未注册中断。 */
  registrationStatus?: AccountRegistrationStatus
  /** 协议自动注册完成时间（ISO 8601）。 */
  registeredAt?: string
  /** 最近一次失败所处的协议阶段（connecting_mailbox / waiting_otp / completing_profile 等）。 */
  lastErrorStage?: string
  /** Provider that last produced the stored credentials; refresh keeps using it. */
  loginProvider?: LoginMethod
  /** Stable import order. Smaller values appear and export first. */
  sortOrder?: number
  /** Archived accounts stay local and can be restored without re-importing. */
  archivedAt?: string
  statusBeforeArchive?: ActiveAccountStatus
  displayName?: string
  group?: string
  note?: string
  credentials?: AccountCredentials
  accountInfo?: AccountInfo
  codexUsage?: CodexUsage
  rechargeToken?: RechargeToken
  paymentLinks?: PaymentLinkRecord[]
  rechargeJobs?: PartnerRechargeJob[]
  importedAt: string
  updatedAt: string
  status: AccountStatus
  error?: string
}

export interface AccountSnapshot {
  credentials: AccountCredentials
  accountInfo: AccountInfo
  rechargeToken: RechargeToken
}

export type LoginMethod = 'thirdparty' | 'local'

/** 登录 provider 运行配置：随 IPC 无状态传入主进程，决定走第三方聚合服务还是本地自建服务。 */
export interface LoginProviderConfig {
  method: LoginMethod
  /** 出网代理（http/https/socks4/socks5/socks5h），空=直连。 */
  proxy?: string
  /** 本地 login-service 基址，默认 http://127.0.0.1:8100。 */
  localServiceUrl?: string
  /** Local protocol engine's total account-level concurrency. */
  concurrency?: number
  /** OpenAI bootstrap / OTP-send concurrency; mailbox waiters do not occupy these slots. */
  openaiConcurrency?: number
}

/** 从导入文本解析出的单账号（支持 2/3 字段多格式）。 */
export interface ParsedAccount {
  email: string
  /** 主密码（第三方链路使用；向后兼容）。 */
  password: string
  /** 邮箱密码（本地链路读取 OTP）。 */
  mailboxPassword?: string
  /** OpenAI/GPT 密码（本地链路可选）。 */
  openaiPassword?: string
  /** Codex OAuth Refresh Token；存在时可跳过邮箱登录，直接换取 OAuth 凭证。 */
  oauthRefreshToken?: string
  /** 可选的邮箱 2FA/TOTP 密钥（仅作为导入资料保留，不参与 RT 刷新）。 */
  totpSecret?: string
  /** 微软邮箱 OAuth2 Client ID（四段式微软邮箱导入）。 */
  msClientId?: string
  /** 微软邮箱 OAuth2 Refresh Token（四段式微软邮箱导入）。 */
  msRefreshToken?: string
  /** 预置的 OpenAI session JSON（含 accessToken + sessionToken），有值时可跳过登录直接导入。 */
  sessionData?: string
}

export interface BatchAccountInput {
  email: string
  password: string
  mailboxPassword?: string
  openaiPassword?: string
  totpSecret?: string
  msClientId?: string
  msRefreshToken?: string
  /** Web 登录完成后继续获取 Codex OAuth RT / ID Token。 */
  includeOAuth?: boolean
}

export interface ImportSettings {
  /** Local mode mailbox-wait concurrency; third-party mode request concurrency. */
  concurrency: number
  /** Local mode OpenAI bootstrap / OTP-send concurrency. */
  openaiConcurrency: number
  /** Accounts included in each aggregate relogin request. */
  batchSize: number
  /** Additional batch attempts for retryable account failures. */
  retryCount: number
  /** 登录链路：第三方聚合服务 或 本地自建协议服务。 */
  loginMethod: LoginMethod
  /** 出网代理（http/https/socks4/socks5/socks5h），空=直连。 */
  proxy: string
  /** 本地 login-service 基址。 */
  localServiceUrl: string
}

export interface RechargeSettings {
  /** Concurrent partner API submissions and credential preparations. */
  concurrency: number
}

export interface BatchFetchOptions {
  taskId: string
  infoConcurrency: number
  /** 登录 provider 配置；缺省走第三方（向后兼容）。 */
  provider?: LoginProviderConfig
  /** Web 登录完成后继续尝试 Codex OAuth + PKCE。 */
  includeOAuth?: boolean
}

/** 单账号取快照时的附加信息（本地链路所需的邮箱/GPT 密码与 provider 配置）。 */
export interface SingleFetchExtra {
  mailboxPassword?: string
  openaiPassword?: string
  totpSecret?: string
  msClientId?: string
  msRefreshToken?: string
  provider?: LoginProviderConfig
  includeOAuth?: boolean
}

export interface BatchAccountSnapshotResult {
  email: string
  success: boolean
  snapshot?: AccountSnapshot
  error?: string
  profilePending?: boolean
}

export interface BatchAccountSnapshotResponse {
  results: BatchAccountSnapshotResult[]
  total: number
  succeeded: number
  failed: number
  elapsedMs: number
}

export type AccountLoginJobStatus = 'queued' | 'running' | 'canceling' | 'completed' | 'canceled'
export type AccountLoginItemStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export interface AccountLoginJobCreated {
  jobId: string
  taskId: string
  status: AccountLoginJobStatus
  total: number
  mailboxConcurrency: number
  openaiConcurrency: number
  createdAt: string
}

export interface AccountLoginJobEvent {
  id: number
  type: 'stage' | 'result' | 'job'
  index?: number
  email?: string
  status?: AccountLoginItemStatus
  stage?: string
  detail?: string
  elapsedMs: number
  snapshot?: AccountSnapshot
  error?: string
  profilePending?: boolean
  /** 即使任务中途失败也带回的注册态、失败阶段与已轮换/已创建的凭据。 */
  registrationStatus?: AccountRegistrationStatus
  failedStage?: string
  msRefreshToken?: string
  registeredPassword?: string
}

export interface AccountLoginJobPoll {
  jobId: string
  taskId: string
  status: AccountLoginJobStatus
  total: number
  queued: number
  running: number
  succeeded: number
  failed: number
  canceled: number
  completed: number
  complete: boolean
  elapsedMs: number
  lastEventId: number
  events: AccountLoginJobEvent[]
}

export interface AccountImportProgressItem {
  id: string
  email: string
  status: AccountLoginItemStatus
  stage: string
  detail?: string
  elapsedMs: number
  attempt: number
  error?: string
}

export interface ImportProgress {
  running: boolean
  current: number
  total: number
  active: number
  concurrency: number
  retried: number
  mode?: 'batch' | 'fallback' | 'single' | 'codex_rt'
  batchFallback?: boolean
  succeeded: number
  skipped: number
  failed: number
  canceled?: boolean
  batchSize?: number
  round?: number
  totalRounds?: number
  tokenItems?: TokenImportProgressItem[]
  /** Per-account live protocol-login stage and timing. */
  accountItems?: AccountImportProgressItem[]
  /** 当前是否处于 Codex OAuth 补全阶段。 */
  stage?: 'parsing' | 'login' | 'oauth'
  oauthRequested?: boolean
  oauthCurrent?: number
  oauthTotal?: number
  oauthSucceeded?: number
  oauthFailed?: number
}

export interface TokenImportProgressItem {
  id: string
  label: string
  kind: 'access' | 'session' | 'unknown'
  status: 'queued' | 'resolving' | 'succeeded' | 'failed' | 'skipped' | 'cancelled'
  email?: string
  error?: string
}

export interface TokenImportResolution {
  kind: 'access' | 'session'
  snapshot: AccountSnapshot
}

export interface AccountMetadata {
  displayName: string
  group: string
  note: string
  password?: string
  mailboxPassword?: string
  openaiPassword?: string
  msClientId?: string
  msRefreshToken?: string
}

export interface ArchiveMetadata {
  /** Optional customer/batch classification. Empty keeps the current group. */
  group?: string
  /** Optional archive note. Single-account archive replaces; batch archive appends. */
  note?: string
}

export interface LoginServiceStatus {
  state: 'stopped' | 'starting' | 'ready' | 'error'
  managed: true
  url?: string
  pid?: number
  error?: string
  startedAt?: string
}

export interface ApiResponse<T = unknown> {
  success: boolean
  data?: T
  error?: string
}

export interface ExportTextResult {
  canceled: boolean
  filePath?: string
  count: number
  missingPassword?: number
  missingAccessToken?: number
  missingCodexRefreshToken?: number
  format?: AccountExportFormat
}

export interface CredentialSessionResult {
  accessToken: string
  sessionToken: string
  oauthAccessToken?: string
  oauthRefreshToken?: string
  oauthIdToken?: string
  oauthExpiresAt?: string
  oauthError?: string
  accessTokenExpiresAt?: string
  sessionExpiresAt?: string
  user: { id?: string; email?: string; name?: string }
  account: { id?: string; planType?: string; planTypeSource?: 'accounts' | 'token' | 'unknown' }
  expires?: string
  warnings?: string[]
  /** Internal import fast-path; converter callers may ignore the full profile snapshot. */
  accountInfo?: AccountInfo
}

export interface CredentialExportFileInput {
  name: string
  content: string
}

export interface CredentialFilesExportResult {
  canceled: boolean
  filePath?: string
  count: number
}

export interface DiagnosticCheck {
  id: string
  name: string
  ok: boolean
  latencyMs?: number
  status?: number
  detail: string
}

export interface SystemDiagnostics {
  appVersion: string
  platform: string
  database: DatabaseStatus
  checkedAt: string
  checks: DiagnosticCheck[]
}

export interface RechargeServiceConfigView {
  baseUrl: string
  hasApiKey: boolean
  apiKeyMasked: string
}

export interface ThirdPartyLoginConfigView {
  endpoint: string
  hasApiKey: boolean
  apiKeyMasked: string
}

export interface ThirdPartyLoginTestResult {
  ok: boolean
  latencyMs: number
  status: number
  detail: string
}

export interface PartnerPing {
  ok: boolean
  client_code: string
  server_time: string
}

export interface PartnerPlan {
  plan: string
  plan_label: string
  region: string
  estimated_amount_minor: number
  currency: string
  local_amount: number
  local_currency: string
}

export interface PartnerCapacityPool {
  currency: string
  active_cards: number
  available_balance_minor: number
  frozen_minor: number
}

export interface PartnerPlanCapacity {
  plan: string
  region: string
  required_amount_minor: number
  currency: string
  available_card_count: number
  available_balance_minor: number
  can_submit: boolean
}

export interface PartnerCapacity {
  generated_at: string
  pools: PartnerCapacityPool[]
  plans: PartnerPlanCapacity[]
  note: string
}

export interface RechargeOverview {
  ping: PartnerPing
  plans: PartnerPlan[]
  capacity: PartnerCapacity
}

export type RechargeChargeStrategy = 'protocol' | 'automation' | 'oaics'

export interface RechargeCreateInput {
  autoRefund?: import('./refund').AutoRefundPolicy
  accountId: string
  email: string
  chatgptToken: string
  plan: string
  region?: string
  externalOrderId: string
  chargeStrategy: RechargeChargeStrategy
}

export interface RechargeCreateResult {
  accountId: string
  email: string
  success: boolean
  job?: PartnerRechargeJob
  error?: string
  errorCode?: string
  httpStatus?: number
  suggestion?: string
  retryAfterSeconds?: number
}

/**
 * Export scopes. `filtered` is the current search/status/group result and is
 * resolved against the database, so it is not limited to the visible page.
 */
export type AccountExportScope = 'all' | 'available' | 'archived' | 'selected' | 'filtered'
export type AccountExportFormat = 'access_token' | 'codex_rt'

export interface AccountExportQuery {
  search?: string
  filter?: 'all' | 'active' | 'ready' | 'attention' | 'archived'
  group?: string
}

export interface DatabaseAccountListQuery {
  page?: number
  pageSize?: number
  search?: string
  filter?: 'all' | 'active' | 'ready' | 'attention' | 'archived'
  group?: string
}

export interface DatabaseAccountSummary {
  total: number
  active: number
  ready: number
  attention: number
  archived: number
}

export interface DatabaseAccountListResult {
  items: AccountRecord[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  summary: DatabaseAccountSummary
  groups: string[]
}

export interface DatabaseStatus {
  state: 'stopped' | 'starting' | 'ready' | 'error'
  engine: 'PostgreSQL'
  version: string
  host: '127.0.0.1'
  port?: number
  database: string
  dataDirectory: string
  accountCount?: number
  error?: string
}

export interface SystemCapacityRecommendation {
  logicalProcessors: number
  totalMemoryGb: number
  freeMemoryGb: number
  profile: 'conservative' | 'balanced' | 'performance'
  recommended: Pick<ImportSettings, 'concurrency' | 'openaiConcurrency' | 'batchSize'>
  reason: string
}

export interface DetectedProxy {
  proxy: string
  source: 'system' | 'environment' | 'current' | 'local'
  sourceLabel: string
  protocol: string
  latencyMs: number
}

export interface ElectronAPI {
  onRefundAccountInfo: (callback: (value: { accountId: string; accountInfo: AccountInfo; credentials?: AccountCredentials }) => void) => () => void
  listRefunds: (query?: import('./refund').RefundListQuery) => Promise<ApiResponse<import('./refund').RefundListResult>>
  getRefundDetail: (id: string) => Promise<ApiResponse<import('./refund').RefundDetail>>
  createRefund: (input: import('./refund').RefundCreateInput) => Promise<ApiResponse<import('./refund').RefundRecord>>
  cancelRefund: (id: string) => Promise<ApiResponse<import('./refund').RefundRecord>>
  refreshRefund: (id: string) => Promise<ApiResponse<import('./refund').RefundRecord>>
  loadAccounts: () => Promise<ApiResponse<AccountRecord[]>>
  saveAccounts: (accounts: AccountRecord[]) => Promise<ApiResponse<{ savedAt: string; count: number }>>
  deleteAccounts: (ids: string[]) => Promise<ApiResponse<{ count: number }>>
  listAccounts: (query: DatabaseAccountListQuery) => Promise<ApiResponse<DatabaseAccountListResult>>
  listAccountIds: (query: DatabaseAccountListQuery) => Promise<ApiResponse<string[]>>
  getAccount: (id: string) => Promise<ApiResponse<AccountRecord | undefined>>
  getDatabaseStatus: () => Promise<ApiResponse<DatabaseStatus>>
  repairDatabase: () => Promise<ApiResponse<DatabaseStatus>>
  getSystemCapacity: () => Promise<ApiResponse<SystemCapacityRecommendation>>
  detectProxy: (current?: string) => Promise<ApiResponse<DetectedProxy | null>>
  getSetting: <T = unknown>(key: string) => Promise<ApiResponse<T>>
  saveSetting: (key: string, value: unknown) => Promise<ApiResponse<{ savedAt: string }>>
  getThirdPartyLoginConfig: () => Promise<ApiResponse<ThirdPartyLoginConfigView>>
  saveThirdPartyLoginConfig: (config: { endpoint: string; apiKey?: string }) => Promise<ApiResponse<ThirdPartyLoginConfigView>>
  testThirdPartyLoginConfig: () => Promise<ApiResponse<ThirdPartyLoginTestResult>>
  exportAccountsText: (scope: AccountExportScope, format?: AccountExportFormat, accountIds?: string[], query?: AccountExportQuery) => Promise<ApiResponse<ExportTextResult>>
  fetchAccountSnapshot: (
    email: string,
    password: string,
    taskId?: string,
    extra?: SingleFetchExtra
  ) => Promise<ApiResponse<AccountSnapshot>>
  fetchAccountSnapshots: (
    accounts: BatchAccountInput[],
    options: BatchFetchOptions
  ) => Promise<ApiResponse<BatchAccountSnapshotResponse>>
  startAccountFetchJob: (
    accounts: BatchAccountInput[],
    options: BatchFetchOptions
  ) => Promise<ApiResponse<AccountLoginJobCreated>>
  pollAccountFetchJob: (
    jobId: string,
    afterEventId: number,
    options: Pick<BatchFetchOptions, 'taskId' | 'infoConcurrency' | 'provider'>
  ) => Promise<ApiResponse<AccountLoginJobPoll>>
  resolveImportedToken: (
    token: string,
    taskId: string,
    proxy?: string
  ) => Promise<ApiResponse<TokenImportResolution>>
  cancelAccountFetchTask: (taskId: string) => Promise<ApiResponse<{ canceled: boolean }>>
  finishAccountFetchTask: (taskId: string) => Promise<ApiResponse>
  openChatGPTBrowser: (
    profileId: string,
    refreshCookie: string,
    proxy?: string
  ) => Promise<ApiResponse>
  clearBrowserProfile: (profileId: string) => Promise<ApiResponse>
  createPhilippinesPaymentLink: (
    accessToken: string,
    proxy?: string,
    options?: PaymentLinkOptions
  ) => Promise<ApiResponse<PaymentLinkRecord>>
  openExternal: (url: string) => Promise<ApiResponse>
  copyText: (value: string) => Promise<ApiResponse>
  resolveSessionToken: (sessionToken: string, proxy?: string) => Promise<ApiResponse<CredentialSessionResult>>
  refreshOAuthCredentials: (
    refreshToken: string,
    proxy?: string
  ) => Promise<ApiResponse<{ accessToken: string; refreshToken: string; idToken: string; expiresAt?: string }>>
  authorizeOAuthCredentials: (
    profileId: string,
    sessionToken: string,
    proxy?: string,
    taskId?: string
  ) => Promise<ApiResponse<{ accessToken: string; refreshToken: string; idToken: string; expiresAt?: string }>>
  exportCredentialFiles: (
    files: CredentialExportFileInput[],
    bundleName: string
  ) => Promise<ApiResponse<CredentialFilesExportResult>>
  runDiagnostics: (provider?: LoginProviderConfig) => Promise<ApiResponse<SystemDiagnostics>>
  getLoginServiceStatus: () => Promise<ApiResponse<LoginServiceStatus>>
  restartLoginService: () => Promise<ApiResponse<LoginServiceStatus>>
  getRechargeConfig: () => Promise<ApiResponse<RechargeServiceConfigView>>
  saveRechargeConfig: (config: { baseUrl: string; apiKey?: string }) => Promise<ApiResponse<RechargeServiceConfigView>>
  getRechargeOverview: () => Promise<ApiResponse<RechargeOverview>>
  createRechargeJobs: (inputs: RechargeCreateInput[], concurrency?: number) => Promise<ApiResponse<RechargeCreateResult[]>>
  getRechargeJob: (jobId: string) => Promise<ApiResponse<PartnerRechargeJob>>
  getRechargeJobDetail: (jobId: string, afterId?: number) => Promise<ApiResponse<RechargeJobDetail>>
  loadRechargeBatches: () => Promise<ApiResponse<RechargeBatch[]>>
  listRecentRechargeJobs: (limit?: number) => Promise<ApiResponse<RechargeHistoryItem[]>>
  saveRechargeBatch: (batch: RechargeBatch) => Promise<ApiResponse<{ savedAt: string }>>
  deleteRechargeBatches: (ids: string[]) => Promise<ApiResponse<{ count: number }>>
  refreshAccountInfo: (accessToken: string, proxy?: string) => Promise<ApiResponse<AccountInfo>>
  getCodexUsage: (accessToken: string, accountId?: string, proxy?: string) => Promise<ApiResponse<CodexUsage>>
  consumeCodexResetCredit: (accessToken: string, accountId?: string, creditId?: string, proxy?: string) => Promise<ApiResponse<{ windowsReset?: number }>>
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}

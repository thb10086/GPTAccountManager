export interface BillingInfo {
  chargedCredits?: number
  creditsBalance?: number
  unitPrice?: number
}

export interface AccountCredentials {
  email: string
  accessToken: string
  refreshCookie: string
  apiKey: string
  billingInfo?: BillingInfo
}

export interface AccountInfo {
  email: string
  name: string
  userId: string
  accountId: string
  planType: string
  emailVerified: boolean
  sessionId: string
  issuedAt: string
  expiresAt: string
  fetchedAt: string
  meData?: Record<string, unknown>
  accountsData?: Record<string, unknown>
  warnings?: string[]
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

export interface PaymentLinkRecord {
  id: string
  url: string
  checkoutSessionId: string
  processorEntity: string
  provider: string
  plan: 'plus'
  region: 'PH'
  currency: 'PHP'
  createdAt: string
  expiresAt?: string
  source: 'stripe_hosted' | 'chatgpt_checkout'
  warning?: string
}

export type ActiveAccountStatus = 'idle' | 'importing' | 'ready' | 'expired' | 'error'
export type AccountStatus = ActiveAccountStatus | 'archived'

export interface AccountRecord {
  id: string
  email: string
  password: string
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
  rechargeToken?: RechargeToken
  paymentLinks?: PaymentLinkRecord[]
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

export interface BatchAccountInput {
  email: string
  password: string
}

export interface ImportSettings {
  /** Number of batch requests allowed to run at the same time. */
  concurrency: number
  /** Accounts included in each aggregate relogin request. */
  batchSize: number
  /** Additional batch attempts for retryable account failures. */
  retryCount: number
}

export interface BatchFetchOptions {
  taskId: string
  infoConcurrency: number
}

export interface BatchAccountSnapshotResult {
  email: string
  success: boolean
  snapshot?: AccountSnapshot
  error?: string
}

export interface BatchAccountSnapshotResponse {
  results: BatchAccountSnapshotResult[]
  total: number
  succeeded: number
  failed: number
  elapsedMs: number
}

export interface ImportProgress {
  running: boolean
  current: number
  total: number
  active: number
  concurrency: number
  retried: number
  mode?: 'batch' | 'fallback' | 'single'
  batchFallback?: boolean
  succeeded: number
  skipped: number
  failed: number
  canceled?: boolean
  batchSize?: number
  round?: number
  totalRounds?: number
}

export interface AccountMetadata {
  displayName: string
  group: string
  note: string
  password?: string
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
}

export interface CredentialSessionResult {
  accessToken: string
  sessionToken: string
  user: { id?: string; email?: string; name?: string }
  account: { id?: string; planType?: string }
  expires?: string
  warnings?: string[]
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
  encryptionAvailable: boolean
  checkedAt: string
  checks: DiagnosticCheck[]
}

export type AccountExportScope = 'all' | 'available' | 'archived'

export interface ElectronAPI {
  loadAccounts: () => Promise<ApiResponse<AccountRecord[]>>
  saveAccounts: (accounts: AccountRecord[]) => Promise<ApiResponse<{ savedAt: string }>>
  exportAccountsText: (
    accounts: AccountRecord[],
    scope: AccountExportScope
  ) => Promise<ApiResponse<ExportTextResult>>
  fetchAccountSnapshot: (
    email: string,
    password: string,
    taskId?: string
  ) => Promise<ApiResponse<AccountSnapshot>>
  fetchAccountSnapshots: (
    accounts: BatchAccountInput[],
    options: BatchFetchOptions
  ) => Promise<ApiResponse<BatchAccountSnapshotResponse>>
  cancelAccountFetchTask: (taskId: string) => Promise<ApiResponse<{ canceled: boolean }>>
  finishAccountFetchTask: (taskId: string) => Promise<ApiResponse>
  openChatGPTBrowser: (
    profileId: string,
    refreshCookie: string
  ) => Promise<ApiResponse>
  clearBrowserProfile: (profileId: string) => Promise<ApiResponse>
  createPhilippinesPaymentLink: (
    accessToken: string
  ) => Promise<ApiResponse<PaymentLinkRecord>>
  openExternal: (url: string) => Promise<ApiResponse>
  copyText: (value: string) => Promise<ApiResponse>
  resolveSessionToken: (sessionToken: string) => Promise<ApiResponse<CredentialSessionResult>>
  exportCredentialFiles: (
    files: CredentialExportFileInput[],
    bundleName: string
  ) => Promise<ApiResponse<CredentialFilesExportResult>>
  runDiagnostics: () => Promise<ApiResponse<SystemDiagnostics>>
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}

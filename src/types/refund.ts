export type RefundPlan = 'plus' | 'pro_x5' | 'pro_x20'
export interface AutoRefundPolicy {
  delayHours: number
  acknowledgeMigration: boolean
  acknowledgeWebSubscription: boolean
}
export type RefundStatus = 'waiting_recharge' | 'scheduled' | 'submitting' | 'queued' | 'claimed' | 'running' | 'succeeded' | 'failed' | 'manual_review' | 'needs_attention' | 'cancelled'
export interface RefundRecord {
  id: string
  accountId: string
  email: string
  /** Actual plan returned by the refund service; never a user-selected target. */
  plan: RefundPlan | null
  source: 'manual' | 'automatic'
  status: RefundStatus
  externalOrderId: string
  rechargeOrderId?: string
  rechargeJobId?: string
  jobId?: string
  delayHours?: number
  dueAt?: string
  createdAt: string
  updatedAt: string
  authorizedAt: string
  finishedAt?: string
  progressPercent: number
  stage: string
  error?: string
  errorCode?: string
  siteBaseUrl: string
  canCancel?: boolean
}
export interface RefundLog { id: number; level: string; stage: string; message: string; created_at: string }
export interface RefundDetail { record: RefundRecord; logs: RefundLog[] }
export interface RefundListQuery { page?: number; pageSize?: number; search?: string; accountId?: string; status?: 'all' | 'scheduled' | 'active' | 'succeeded' | 'attention' }
export interface RefundListResult { items: RefundRecord[]; total: number; page: number; pageSize: number; summary: { scheduled: number; active: number; succeeded: number; attention: number } }
export interface RefundCreateInput { accountId: string; acknowledgeMigration: boolean; acknowledgeWebSubscription: boolean }

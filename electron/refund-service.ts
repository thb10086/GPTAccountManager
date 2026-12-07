import { randomUUID } from 'node:crypto'
import { postgresManager } from './postgres-manager'
import { accountRepository } from './account-repository'
import type { AutoRefundPolicy, RefundCreateInput, RefundDetail, RefundListQuery, RefundListResult, RefundPlan, RefundRecord } from '../src/types/refund'

type Row = Record<string, any>
type RequestFn = (path: string, init?: RequestInit, expectedSite?: string) => Promise<any>
const REMOTE_STATUSES = ['queued', 'claimed', 'running', 'succeeded', 'failed', 'manual_review']
const TERMINAL_STATUSES = ['succeeded', 'failed', 'manual_review']
const PARALLEL_LIMIT = 2

export interface RefundServiceOptions {
  request: RequestFn
  siteBaseUrl: () => Promise<string>
  getAccount?: (id: string) => Promise<Row | undefined>
  verifyAccount: (id: string, plan?: RefundPlan) => Promise<Row | undefined>
  afterSuccess?: (accountId: string) => Promise<void>
  notify?: (event: string, payload: unknown) => void
  intervalMs?: number
}

/** Durable intent -> one POST attempt -> query-only reconciliation.
 * Remote migration is irreversible. A crash or timeout must never cause a second POST.
 */
export class RefundService {
  private schemaFlight?: Promise<void>
  private timer?: NodeJS.Timeout
  private tickFlight?: Promise<void>
  private stopping = false
  private readonly flights = new Map<string, Promise<void>>()
  private readonly getAccount: (id: string) => Promise<Row | undefined>

  constructor(private readonly options: RefundServiceOptions) {
    this.getAccount = options.getAccount || (async (id) => accountRepository.getById(id))
  }

  async initialize() {
    if (!this.schemaFlight) this.schemaFlight = this.createSchema()
    try { await this.schemaFlight } catch (error) { this.schemaFlight = undefined; throw error }
  }

  start() {
    if (this.timer) return
    this.stopping = false
    this.timer = setInterval(() => { void this.tick() }, Math.max(2_000, this.options.intervalMs || 5_000))
    void this.tick()
  }

  async stop() {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.tickFlight
    await Promise.allSettled([...this.flights.values()])
  }

  async list(query: RefundListQuery = {}): Promise<RefundListResult> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const pageSize = integer(query.pageSize, 1, 200, 50)
    const conditions: any[] = []
    const search = String(query.search || '').trim().toLowerCase().slice(0, 200)
    if (search) conditions.push(sql`(lower(email) LIKE ${`%${escapeLike(search)}%`} OR lower(external_order_id) LIKE ${`%${escapeLike(search)}%`})`)
    if (query.accountId) conditions.push(sql`account_id = ${String(query.accountId)}`)
    const scope = conditions.length ? sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}` : sql``
    if (query.status === 'scheduled') conditions.push(sql`status IN ('waiting_recharge','scheduled')`)
    if (query.status === 'active') conditions.push(sql`status IN ('submitting','queued','claimed','running')`)
    if (query.status === 'succeeded') conditions.push(sql`status = 'succeeded'`)
    if (query.status === 'attention') conditions.push(sql`status IN ('failed','manual_review','needs_attention')`)
    const where = conditions.length ? sql`WHERE ${conditions.reduce((a, b) => sql`${a} AND ${b}`)}` : sql``
    const [counts, summaries] = await Promise.all([
      sql`SELECT count(*)::int AS total FROM refund_jobs ${where}`,
      sql`SELECT count(*) FILTER (WHERE status IN ('waiting_recharge','scheduled'))::int scheduled,
        count(*) FILTER (WHERE status IN ('submitting','queued','claimed','running'))::int active,
        count(*) FILTER (WHERE status='succeeded')::int succeeded,
        count(*) FILTER (WHERE status IN ('failed','manual_review','needs_attention'))::int attention
        FROM refund_jobs ${scope}`,
    ])
    const total = Number(counts[0].total)
    const page = Math.min(integer(query.page, 1, 10_000_000, 1), Math.max(1, Math.ceil(total / pageSize)))
    const rows = await sql`SELECT * FROM refund_jobs ${where} ORDER BY created_at DESC, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
    return { items: rows.map(toRecord), total, page, pageSize, summary: summaries[0] as RefundListResult['summary'] }
  }

  async detail(id: string): Promise<RefundDetail | undefined> {
    const row = await this.row(id)
    if (!row) return undefined
    const sql = await postgresManager.ensureReady()
    const logs = await sql`SELECT * FROM (SELECT id,level,stage,message,created_at FROM refund_logs
      WHERE refund_id=${id} ORDER BY id DESC LIMIT 500) recent ORDER BY id ASC`
    return { record: toRecord(row), logs: logs.map((log) => ({ id: Number(log.id), level: String(log.level), stage: String(log.stage), message: String(log.message), created_at: new Date(log.created_at).toISOString() })) }
  }

  async create(input: RefundCreateInput): Promise<RefundRecord> {
    requireConsent(input)
    const account = await this.requireAccount(input.accountId)
    const verified = await this.options.verifyAccount(input.accountId)
    if (!verified) throw new Error('账户不存在或无法读取')
    requireExistingSubscription(verified)
    const id = randomUUID()
    try {
      await this.insertIntent({ id, account: verified, plan: planFromAccount(verified), source: 'manual', site: await this.options.siteBaseUrl(),
        externalOrderId: `refund-${id}`, delayHours: 0, status: 'scheduled', dueAt: new Date().toISOString() })
    } catch (error: any) {
      if (error?.code === '23505') throw new Error('该账号已有退款计划或待核对任务，请先在记录中处理原任务')
      throw error
    }
    void this.tick()
    return toRecord((await this.row(id))!)
  }

  async prepareAutomaticRefund(accountId: string, _rechargePlan: RefundPlan | string | undefined, policy: AutoRefundPolicy, rechargeOrderId: string, _token?: string, _email?: string) {
    requireConsent(policy)
    if (!Number.isFinite(policy.delayHours) || policy.delayHours < 0.25 || policy.delayHours > 720) throw new Error('自动退款时间需在 0.25 至 720 小时之间')
    if (!rechargeOrderId || rechargeOrderId.length > 128) throw new Error('充值订单号无效')
    const account = await this.requireAccount(accountId)
    const site = await this.options.siteBaseUrl()
    const id = randomUUID()
    try {
      await this.insertIntent({ id, account, plan: null, source: 'automatic', site, externalOrderId: `refund-${id}`,
        rechargeOrderId, delayHours: policy.delayHours, status: 'waiting_recharge' })
      return id
    } catch (error: any) {
      if (error?.code !== '23505') throw error
      const sql = await postgresManager.ensureReady()
      const rows = await sql`SELECT * FROM refund_jobs WHERE recharge_order_id=${rechargeOrderId}`
      const prior = rows[0]
      if (prior && prior.account_id === accountId && prior.site_base_url === site && Number(prior.delay_hours) === policy.delayHours) return String(prior.id)
      throw new Error('该账号已有退款计划，或充值订单已绑定其他退款设置，请先处理原任务')
    }
  }

  async reconcileAutomatic(id: string, recharge: Row) {
    const row = await this.row(id)
    if (!row || row.status !== 'waiting_recharge') return
    const sql = await postgresManager.ensureReady()
    if (['failed', 'cancelled'].includes(recharge.status)) {
      const changed = await sql`UPDATE refund_jobs SET status='cancelled',stage='recharge_failed',finished_at=now(),
        error=${redact(recharge.fail_reason || recharge.message || '充值未成功，自动退款已取消')},updated_at=now()
        WHERE id=${id} AND status='waiting_recharge' RETURNING id`
      if (changed.length) await this.log(id, 'warn', 'recharge_failed', '充值未成功，自动退款已取消，未发起退款。')
      return
    }
    const jobId = String(recharge.job_id || recharge.id || '') || row.recharge_job_id || null
    if (recharge.status === 'succeeded') {
      const finished = dateOrNull(recharge.finished_at || recharge.finishedAt)
      if (!finished) throw new Error('充值已完成，但站点未提供有效完成时间；正在核对，不会提前退款')
      const due = new Date(finished.getTime() + Number(row.delay_hours) * 3_600_000)
      const changed = await sql`UPDATE refund_jobs SET status='scheduled',stage='scheduled',recharge_job_id=${jobId},
        recharge_completed_at=${finished},due_at=${due},error=NULL,retry_count=0,next_check_at=now(),updated_at=now()
        WHERE id=${id} AND status='waiting_recharge' RETURNING id`
      if (changed.length) await this.log(id, 'info', 'scheduled', `充值完成，已安排在 ${due.toISOString()} 发起退款。`)
    } else {
      await sql`UPDATE refund_jobs SET recharge_job_id=${jobId},next_check_at=now()+interval '20 seconds',retry_count=0
        WHERE id=${id} AND status='waiting_recharge'`
    }
  }

  async cancel(id: string): Promise<RefundRecord> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const rows = await sql`UPDATE refund_jobs SET status='cancelled',stage='cancelled',finished_at=now(),updated_at=now()
      WHERE id=${id} AND status IN ('waiting_recharge','scheduled','needs_attention') AND post_started_at IS NULL RETURNING *`
    if (!rows.length) throw new Error('仅可取消尚未提交的本地退款计划；已提交或结果不明的任务不能撤销')
    await this.log(id, 'info', 'cancelled', '已取消本地计划，未向站点提交退款。')
    return toRecord(rows[0])
  }

  async refresh(id: string): Promise<RefundRecord> {
    await this.flights.get(id)
    const row = await this.row(id)
    if (!row) throw new Error('退款任务不存在')
    if (['scheduled', 'cancelled'].includes(row.status)) return toRecord(row)
    try {
      await this.checkSite(row)
      if (row.status === 'waiting_recharge') await this.pollRecharge(row)
      else if (row.job_id || row.post_started_at) await this.pollRefund(row)
    } catch (error) { await this.defer(row.id, error) }
    return toRecord((await this.row(id))!)
  }

  tick(): Promise<void> {
    if (this.stopping) return Promise.resolve()
    if (this.tickFlight) return this.tickFlight
    this.tickFlight = this.runTick().catch(() => {
      // A database outage does not discard intents. The next tick reconnects.
    }).finally(() => { this.tickFlight = undefined })
    return this.tickFlight
  }

  private async runTick() {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const rows = await sql`SELECT * FROM refund_jobs WHERE next_check_at <= now() AND (
      status IN ('waiting_recharge','submitting','queued','claimed','running')
      OR (status='scheduled' AND due_at <= now())
      OR (status='needs_attention' AND post_started_at IS NOT NULL)
      OR (status IN ('succeeded','failed','manual_review') AND job_id IS NOT NULL AND NOT logs_complete)
      ) ORDER BY next_check_at ASC,created_at ASC LIMIT 20`
    for (const row of rows) {
      if (this.stopping || this.flights.size >= PARALLEL_LIMIT) break
      const id = String(row.id)
      if (this.flights.has(id)) continue
      const work = this.process(row).catch((error) => this.defer(id, error)).catch(() => {})
        .finally(() => this.flights.delete(id))
      this.flights.set(id, work)
    }
  }

  private async process(row: Row) {
    await this.checkSite(row)
    if (row.status === 'scheduled') await this.submit(row.id)
    else if (row.status === 'waiting_recharge') await this.pollRecharge(row)
    else if (row.status === 'submitting' && !row.post_started_at) await this.markAttention(row.id, '上次执行在提交前中断，未发起退款；请取消此计划后重新申请。')
    else if (TERMINAL_STATUSES.includes(row.status)) await this.syncLogs(row)
    else await this.pollRefund(row)
  }

  private async submit(id: string) {
    const sql = await postgresManager.ensureReady()
    // Serialize the count+claim so two due records cannot both take the last slot.
    const claimed = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(840619733)`
      const counts = await tx`SELECT count(*)::int total FROM refund_jobs WHERE status IN ('submitting','queued','claimed','running')`
      if (Number(counts[0].total) >= PARALLEL_LIMIT) {
        await tx`UPDATE refund_jobs SET next_check_at=now()+interval '10 seconds' WHERE id=${id}`
        return undefined
      }
      const rows = await tx`UPDATE refund_jobs SET status='submitting',stage='verifying',updated_at=now()
        WHERE id=${id} AND status='scheduled' AND due_at<=now() AND post_started_at IS NULL RETURNING *`
      return rows[0]
    })
    if (!claimed) return
    const row = claimed as Row
    let body: string
    try {
      if (!row.acknowledge_migration || !row.acknowledge_web_subscription) throw new Error('缺少明确授权记录，未提交退款；请取消后重新确认')
      await this.requireAccount(row.account_id)
      const account = await this.options.verifyAccount(row.account_id)
      if (!account) throw new Error('账户不存在或无法读取')
      requireExistingSubscription(account)
      const token = accountToken(account)
      if (!token) throw new Error('账户缺少有效网页凭证，请先刷新资料')
      await this.checkSite(row)
      body = JSON.stringify({ external_order_id: row.external_order_id, chatgpt_token: token, acknowledge_refund_migration: true })
      // Persist exact body and submission marker before the only outbound POST.
      // A crash after this commit is deliberately query-only, even if POST never left.
      const marked = await sql`UPDATE refund_jobs SET payload=${sql.json(JSON.parse(body))},post_started_at=now(),
        stage='submitting',updated_at=now() WHERE id=${id} AND status='submitting' AND post_started_at IS NULL RETURNING id`
      if (!marked.length) return
    } catch (error) {
      await this.markAttention(id, `执行前检查未通过：${friendlyError(error)}。修复后可取消本计划并重新申请。`)
      return
    }
    try {
      const response = await this.options.request('/v1/refund-jobs', { method: 'POST', body }, row.site_base_url)
      await this.applyRemote(row, response)
    } catch (error) {
      // Neither rate limiting, a 409 nor a timeout is permission to repeat migration.
      try { await this.pollRefund({ ...row, post_started_at: new Date(), job_id: null }) }
      catch {
        const httpStatus = Number((error as Row)?.status)
        if ([400,401,403,422].includes(httpStatus)) {
          // Explicit validation/auth rejection is a definite failure, not a pending migration.
          await sql`UPDATE refund_jobs SET status='failed',stage='rejected',error=${friendlyError(error)},
            error_code=${errorCode(error) || null},finished_at=now(),updated_at=now() WHERE id=${id}`
          await this.log(id, 'error', 'rejected', `站点明确拒绝本次申请：${friendlyError(error)}。处理原因后可重新手动申请。`)
        } else {
          await this.markAttention(id, `${friendlyError(error)}；提交结果尚未确认，正在按原订单查询，请勿重新发起。`, errorCode(error))
        }
      }
    }
  }

  private async pollRecharge(row: Row) {
    const path = row.recharge_job_id
      ? `/v1/recharge-jobs/${encodeURIComponent(row.recharge_job_id)}`
      : `/v1/recharge-jobs/by-order/${encodeURIComponent(row.recharge_order_id)}`
    const response = await this.options.request(path, undefined, row.site_base_url)
    if (response.external_order_id && response.external_order_id !== row.recharge_order_id) throw new Error('充值订单不匹配，已暂停排期')
    await this.reconcileAutomatic(row.id, response)
  }

  private async pollRefund(row: Row) {
    const path = row.job_id ? `/v1/refund-jobs/${encodeURIComponent(row.job_id)}`
      : `/v1/refund-jobs/by-order/${encodeURIComponent(row.external_order_id)}`
    await this.applyRemote(row, await this.options.request(path, undefined, row.site_base_url))
  }

  private async applyRemote(row: Row, response: Row) {
    if (!response || !REMOTE_STATUSES.includes(response.status)) throw new Error('站点返回了未知退款状态，请联系运营核对原订单')
    const jobId = String(response.job_id || response.id || '')
    if (!jobId || (response.recharge_type && response.recharge_type !== 'refund')
      || (response.external_order_id && response.external_order_id !== row.external_order_id)
      || (response.account_email && String(response.account_email).toLowerCase() !== row.email.toLowerCase())) {
      throw new Error('站点返回的退款订单信息不匹配，请联系运营核对')
    }
    const sql = await postgresManager.ensureReady()
    const previous = await this.row(row.id)
    const status = String(response.status)
    await sql`UPDATE refund_jobs SET job_id=${jobId},status=${status},
      progress_percent=${integer(response.progress_percent, 0, 100, 0)},stage=${redact(response.stage || status)},
      error_code=${response.fail_code ? String(response.fail_code).slice(0,100) : null},
      error=${response.fail_reason ? redact(response.fail_reason) : null},
      plan=${planFromRemote(response.plan)},
      started_at=${dateOrNull(response.started_at)},finished_at=${dateOrNull(response.finished_at)},
      retry_count=0,next_check_at=now()+interval '12 seconds',updated_at=now() WHERE id=${row.id}`
    if (previous?.status !== status) await this.log(row.id, status === 'failed' ? 'error' : 'info', status,
      status === 'succeeded' ? '迁移及成员移除已完成；款项到账需由原支付渠道确认。' : `站点任务状态：${statusLabel(status)}`)
    if (status === 'succeeded' && previous?.status !== 'succeeded' && this.options.afterSuccess) {
      try { await this.options.afterSuccess(row.account_id) }
      catch (error) { await this.log(row.id, 'warn', 'profile_refresh', `迁移完成，但最新账户资料暂时无法刷新：${friendlyError(error)}`) }
    }
    // A log endpoint outage must not turn a known accepted POST into an uncertain submission.
    try { await this.syncLogs({ ...row, job_id: jobId, status }) }
    catch (error) { await this.defer(row.id, error) }
  }

  private async syncLogs(row: Row) {
    if (!row.job_id) return
    const sql = await postgresManager.ensureReady()
    const cursors = await sql`SELECT remote_cursor FROM refund_jobs WHERE id=${row.id}`
    const after = Number(cursors[0]?.remote_cursor || 0)
    const response = await this.options.request(`/v1/refund-jobs/${encodeURIComponent(row.job_id)}/logs?after_id=${after}&limit=200`, undefined, row.site_base_url)
    if (!Array.isArray(response)) throw new Error('退款日志格式异常，稍后自动重查')
    let cursor = after
    await sql.begin(async (tx) => {
      for (const item of response) {
        const remoteId = Number(item.id)
        if (!Number.isSafeInteger(remoteId) || remoteId <= 0) throw new Error('退款日志序号异常')
        if (remoteId <= after) continue
        await tx`INSERT INTO refund_logs (refund_id,remote_id,level,stage,message,created_at)
          VALUES (${row.id},${remoteId},${redact(item.level || 'info')},${redact(item.stage || '')},
            ${redact(item.message || '')},${dateOrNull(item.created_at) || new Date()}) ON CONFLICT (refund_id,remote_id) DO NOTHING`
        cursor = Math.max(cursor, remoteId)
      }
      await tx`UPDATE refund_jobs SET remote_cursor=GREATEST(remote_cursor,${cursor}),
        logs_complete=${TERMINAL_STATUSES.includes(row.status) && response.length < 200},
        next_check_at=now()+interval '12 seconds' WHERE id=${row.id}`
    })
  }

  private async checkSite(row: Row) {
    if ((await this.options.siteBaseUrl()) !== row.site_base_url) throw new Error('站点地址已变更，请切回原站点后查询或执行此任务')
  }

  private async markAttention(id: string, message: string, code?: string) {
    const sql = await postgresManager.ensureReady()
    await sql`UPDATE refund_jobs SET status='needs_attention',stage='needs_attention',error=${redact(message)},error_code=${code || null},
      next_check_at=now()+interval '30 seconds',updated_at=now() WHERE id=${id}`
    await this.log(id, 'warn', 'needs_attention', message)
  }

  private async defer(id: string, error: unknown) {
    const sql = await postgresManager.ensureReady()
    await sql`UPDATE refund_jobs SET error=${friendlyError(error)},error_code=${errorCode(error) || null},
      retry_count=LEAST(retry_count+1,10),next_check_at=now()+make_interval(secs=>LEAST(300,15*power(2,LEAST(retry_count,5)))::double precision),
      updated_at=now() WHERE id=${id}`
  }

  private async row(id: string): Promise<Row | undefined> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const rows = await sql`SELECT * FROM refund_jobs WHERE id=${String(id)} LIMIT 1`
    return rows[0]
  }

  private async requireAccount(id: string) {
    const account = await this.getAccount(String(id))
    if (!account) throw new Error('账户不存在')
    if (['archived','importing'].includes(account.status) || account.archivedAt) throw new Error('归档或导入中的账户不能申请退款')
    return account
  }

  private async insertIntent(value: {
    id: string; account: Row; plan: RefundPlan | null; source: 'manual' | 'automatic'; externalOrderId: string;
    rechargeOrderId?: string; site: string; delayHours: number; status: string; dueAt?: string;
  }) {
    await this.initialize()
    if (!value.site) throw new Error('请先配置充值站点地址和 API Key')
    const sql = await postgresManager.ensureReady()
    await sql.begin(async (tx) => {
      await tx`INSERT INTO refund_jobs (id,account_id,email,plan,source,status,external_order_id,recharge_order_id,
        delay_hours,due_at,stage,site_base_url,acknowledge_migration,acknowledge_web_subscription)
        VALUES (${value.id},${String(value.account.id)},${String(value.account.email)},${value.plan},${value.source},${value.status},
          ${value.externalOrderId},${value.rechargeOrderId || null},${value.delayHours},${value.dueAt || null},${value.status},${value.site},true,true)`
      await tx`INSERT INTO refund_logs (refund_id,level,stage,message) VALUES (${value.id},'info','authorized',
        ${value.source === 'automatic' ? `已确认迁移风险及网页订阅授权。充值成功后 ${value.delayHours} 小时自动发起退款。` : '已确认迁移风险及网页订阅授权，手动退款已加入队列。'})`
    })
    this.options.notify?.('refund:updated', { id: value.id })
  }

  private async log(id: string, level: string, stage: string, message: string) {
    const sql = await postgresManager.ensureReady()
    await sql`INSERT INTO refund_logs (refund_id,level,stage,message) VALUES (${id},${level},${stage},${redact(message)})`
    this.options.notify?.('refund:updated', { id })
  }

  private async createSchema() {
    const sql = await postgresManager.ensureReady()
    // No account FK cascade: the audit trail survives account/batch deletion and upgrades.
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS refund_jobs (
        id text PRIMARY KEY, account_id text NOT NULL, email text NOT NULL DEFAULT '', plan text,
        source text NOT NULL, status text NOT NULL, external_order_id text NOT NULL UNIQUE,
        recharge_order_id text, recharge_job_id text, job_id text, delay_hours numeric NOT NULL DEFAULT 0,
        due_at timestamptz, authorized_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz, finished_at timestamptz, progress_percent integer NOT NULL DEFAULT 0,
        stage text NOT NULL DEFAULT '', error text, error_code text, site_base_url text NOT NULL,
        payload jsonb NOT NULL DEFAULT '{}'::jsonb
      );
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS next_check_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS post_started_at timestamptz;
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS recharge_completed_at timestamptz;
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS remote_cursor bigint NOT NULL DEFAULT 0;
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0;
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS logs_complete boolean NOT NULL DEFAULT false;
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS acknowledge_migration boolean NOT NULL DEFAULT false;
      ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS acknowledge_web_subscription boolean NOT NULL DEFAULT false;
      ALTER TABLE refund_jobs ALTER COLUMN plan DROP NOT NULL;
      CREATE TABLE IF NOT EXISTS refund_logs (
        id bigserial PRIMARY KEY, refund_id text NOT NULL, remote_id bigint,
        level text NOT NULL DEFAULT 'info', stage text NOT NULL DEFAULT '', message text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE refund_logs ADD COLUMN IF NOT EXISTS remote_id bigint;
      CREATE UNIQUE INDEX IF NOT EXISTS refund_logs_remote_uq ON refund_logs(refund_id,remote_id);
      CREATE INDEX IF NOT EXISTS refund_logs_refund_id_idx ON refund_logs(refund_id,id);
      CREATE UNIQUE INDEX IF NOT EXISTS refund_jobs_recharge_order_uq ON refund_jobs(recharge_order_id);
      CREATE UNIQUE INDEX IF NOT EXISTS refund_jobs_account_active_uq ON refund_jobs(account_id)
        WHERE status IN ('waiting_recharge','scheduled','submitting','queued','claimed','running','manual_review','needs_attention');
      CREATE UNIQUE INDEX IF NOT EXISTS refund_jobs_email_active_uq ON refund_jobs(lower(email))
        WHERE email<>'' AND status IN ('waiting_recharge','scheduled','submitting','queued','claimed','running','manual_review','needs_attention');
      CREATE INDEX IF NOT EXISTS refund_jobs_status_due_idx ON refund_jobs(status,due_at);
      CREATE INDEX IF NOT EXISTS refund_jobs_check_idx ON refund_jobs(next_check_at,created_at);
      CREATE INDEX IF NOT EXISTS refund_jobs_created_idx ON refund_jobs(created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS refund_jobs_account_created_idx ON refund_jobs(account_id,created_at DESC);
    `)
  }
}

function toRecord(row: Row): RefundRecord {
  return {
    id: String(row.id), accountId: String(row.account_id), email: String(row.email), plan: row.plan, source: row.source,
    status: row.status, externalOrderId: row.external_order_id, rechargeOrderId: row.recharge_order_id || undefined,
    rechargeJobId: row.recharge_job_id || undefined, jobId: row.job_id || undefined, delayHours: Number(row.delay_hours || 0),
    dueAt: dateOrNull(row.due_at)?.toISOString(), createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(), authorizedAt: new Date(row.authorized_at).toISOString(),
    finishedAt: dateOrNull(row.finished_at)?.toISOString(), progressPercent: Number(row.progress_percent || 0),
    stage: String(row.stage || ''), error: row.error || undefined, errorCode: row.error_code || undefined,
    siteBaseUrl: String(row.site_base_url || ''),
    canCancel: ['waiting_recharge','scheduled','needs_attention'].includes(row.status) && !row.post_started_at,
  }
}

function requireConsent(value: { acknowledgeMigration?: boolean; acknowledgeWebSubscription?: boolean } | null | undefined) {
  if (value?.acknowledgeMigration !== true || value?.acknowledgeWebSubscription !== true) throw new Error('请明确确认不可撤销的迁移风险，以及账户所有者授权和网页订阅')
}
function requireExistingSubscription(account: Row) {
  const actual = String(account.accountInfo?.planType || account.rechargeToken?.account?.planType || '').toLowerCase()
  if (!['plus', 'pro', 'pro_x5', 'pro_x20'].includes(actual)) throw new Error('未查询到可迁移的个人订阅，请先刷新资料')
  if (account.accountInfo?.planTypeSource && account.accountInfo.planTypeSource !== 'accounts') throw new Error('无法从官方账户接口核实订阅，未提交退款')
}
function planFromAccount(account: Row): RefundPlan | null {
  const actual = String(account.accountInfo?.planType || account.rechargeToken?.account?.planType || '').toLowerCase()
  return ['plus', 'pro_x5', 'pro_x20'].includes(actual) ? actual as RefundPlan : null
}
function planFromRemote(value: unknown): RefundPlan | null {
  const actual = String(value || '').toLowerCase()
  return ['plus', 'pro_x5', 'pro_x20'].includes(actual) ? actual as RefundPlan : null
}
function accountToken(account: Row) { return String(account.credentials?.accessToken || account.rechargeToken?.accessToken || '') }
function integer(value: unknown, min: number, max: number, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback
}
function dateOrNull(value: unknown) {
  const date = value ? new Date(value instanceof Date ? value.getTime() : String(value)) : null
  return date && Number.isFinite(date.getTime()) ? date : null
}
function escapeLike(value: string) { return value.replace(/[\\%_]/g, (match) => `\\${match}`) }
function redact(value: unknown) {
  return String(value || '').replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/sk[-_][A-Za-z0-9_-]{12,}/g, '[密钥已隐藏]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[凭证已隐藏]').slice(0, 1500)
}
function errorCode(error: unknown): string | undefined {
  const value = error as Row | undefined
  return value?.code || value?.detail?.code || undefined
}
function friendlyError(error: unknown) {
  const value = error as Row | undefined
  const code = errorCode(error)
  const messages: Record<string, string> = {
    scope_denied: '当前 API Key 未开通退款权限，请在站点启用 refund:create 和 refund:read',
    team_pool_empty: '站点暂无可用 Team 资源，请联系站点补充',
    refund_account_frozen: '该账号处于退款冻结期，请联系站点确认冻结截止时间（通常 24 小时）',
    api_concurrency_limit_exceeded: '站点退款并发已满，请等待在途任务完成',
    external_order_conflict: '该订单号已被使用，请联系运营核对原订单',
    ip_not_allowed: '当前网络出口不在站点 IP 白名单中',
  }
  return redact((code && messages[code]) || value?.message || value?.detail?.message || '暂时无法连接退款服务，请稍后重新查询')
}
function statusLabel(status: string) {
  return ({ queued: '等待处理', claimed: '已领取', running: '处理中', failed: '执行失败', manual_review: '需要人工核对，请联系运营' } as Record<string, string>)[status] || status
}

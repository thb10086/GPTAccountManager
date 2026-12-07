import { app } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Sql } from 'postgres'
import { postgresManager } from './postgres-manager'

type JsonRecord = Record<string, any>

export interface AccountListQuery {
  page?: number
  pageSize?: number
  search?: string
  filter?: 'all' | 'active' | 'ready' | 'attention' | 'archived'
  group?: string
}

export interface AccountSummary {
  total: number
  active: number
  ready: number
  attention: number
  archived: number
}

export interface AccountListResult {
  items: JsonRecord[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  summary: AccountSummary
  groups: string[]
}

export interface AccountExportRow {
  email: string
  password: string
  accessToken: string
  codexRefreshToken: string
}

class AccountRepository {
  private schemaFlight?: Promise<void>
  private facetCache?: { expiresAt: number; summary: AccountSummary; groups: string[] }

  async initialize() {
    if (!this.schemaFlight) {
      const flight = this.createSchema()
      this.schemaFlight = flight
      void flight.catch(() => {
        // A first startup attempt can fail while the restricted launcher is
        // still handing PostgreSQL off. Do not cache that error forever: the
        // next request must be able to reconnect and finish the idempotent
        // schema migration once the embedded database is ready.
        if (this.schemaFlight === flight) this.schemaFlight = undefined
      })
    }
    return this.schemaFlight
  }

  async loadAll(): Promise<JsonRecord[]> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    await sql`
      UPDATE accounts
      SET status = 'error', error = COALESCE(error, '上次导入未完成，请重试'), updated_at = now()
      WHERE status = 'importing'
    `
    const rows = await sql`SELECT * FROM accounts ORDER BY sort_order ASC, id ASC`
    // Startup only needs account/core credential data. Payment links, recharge
    // jobs and logs are loaded for the visible database page. Avoid hydrating
    // an unbounded history graph before the first window becomes interactive.
    return this.mapAccountRows(rows as JsonRecord[])
  }

  async list(query: AccountListQuery = {}): Promise<AccountListResult> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const pageSize = clampInteger(query.pageSize, 1, 500, 50)
    const page = clampInteger(query.page, 1, 10_000_000, 1)
    const where = buildAccountWhere(sql, query)
    const offset = (page - 1) * pageSize

    const [countRows, initialAccountRows, facets] = await Promise.all([
      sql<{ count: number }[]>`SELECT count(*)::int AS count FROM accounts ${where}`,
      sql`SELECT * FROM accounts ${where} ORDER BY sort_order ASC, id ASC LIMIT ${pageSize} OFFSET ${offset}`,
      this.getFacets(sql),
    ])
    const total = countRows[0]?.count || 0
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const resolvedPage = Math.min(page, totalPages)
    const accountRows = resolvedPage === page
      ? initialAccountRows
      : await sql`SELECT * FROM accounts ${where} ORDER BY sort_order ASC, id ASC LIMIT ${pageSize} OFFSET ${(resolvedPage - 1) * pageSize}`
    return {
      items: this.mapAccountRows(accountRows as JsonRecord[]),
      total,
      page: resolvedPage,
      pageSize,
      totalPages,
      summary: facets.summary,
      groups: facets.groups,
    }
  }

  async listIds(query: AccountListQuery = {}): Promise<string[]> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const where = buildAccountWhere(sql, query, true)
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM accounts ${where} ORDER BY sort_order ASC, id ASC
    `
    return rows.map((row) => row.id)
  }

  async getById(id: string): Promise<JsonRecord | undefined> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const rows = await sql`SELECT * FROM accounts WHERE id = ${id} LIMIT 1`
    const hydrated = await this.hydrateRows(rows as JsonRecord[])
    return hydrated[0]
  }

  async updateAccountSnapshot(id: string, credentials: JsonRecord, info: JsonRecord, rechargeToken: JsonRecord) {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    await sql`UPDATE accounts SET credentials=COALESCE(credentials,'{}'::jsonb) || ${sql.json(credentials)},
      account_info=${sql.json(info)},recharge_token=${sql.json(rechargeToken)},updated_at=now() WHERE id=${id}`
    this.facetCache = undefined
  }

  async upsertAccounts(values: unknown[]) {
    await this.initialize()
    const accounts = values.map(asRecord).filter((value) => value.id && value.email)
    if (!accounts.length) return 0
    const sql = await postgresManager.ensureReady()
    const accountRows = accounts.map(toAccountRow)
    const paymentRows = accounts.flatMap((account) => (Array.isArray(account.paymentLinks) ? account.paymentLinks : [])
      .map((value, index) => {
        const link = asRecord(value)
        return {
          account_id: String(account.id),
          link_id: String(link.id || `${account.id}-${index}`),
          created_at: nullableDate(link.createdAt),
          expires_at: nullableDate(link.expiresAt),
          link_data: link,
        }
      }))
    const jobRows = accounts.flatMap((account) => (Array.isArray(account.rechargeJobs) ? account.rechargeJobs : [])
      .map((value, index) => {
        const job = asRecord(value)
        const { logs: _logs, ...jobData } = job
        return {
          account_id: String(account.id),
          job_id: String(job.job_id || `${account.id}-${index}`),
          status: String(job.status || ''),
          created_at: nullableDate(job.created_at),
          job_data: jobData,
        }
      }))
    const logRows = accounts.flatMap((account) => (Array.isArray(account.rechargeJobs) ? account.rechargeJobs : [])
      .flatMap((jobValue) => {
        const job = asRecord(jobValue)
        return (Array.isArray(job.logs) ? job.logs : []).map((logValue, index) => {
          const log = asRecord(logValue)
          return {
            account_id: String(account.id),
            job_id: String(job.job_id || ''),
            log_id: finiteNumber(log.id, index + 1),
            created_at: nullableDate(log.created_at),
            level: String(log.level || ''),
            stage: nullableString(log.stage),
            message: String(log.message || ''),
            log_data: log,
          }
        }).filter((log) => log.job_id)
      }))
    const paymentAccountIds = accounts
      .filter((account) => Array.isArray(account.paymentLinks))
      .map((account) => String(account.id))
    const rechargeAccountIds = accounts
      .filter((account) => Array.isArray(account.rechargeJobs))
      .map((account) => String(account.id))

    await sql.begin(async (tx) => {
      for (const batch of chunks(accountRows, 1_000)) {
        await tx`
          INSERT INTO accounts ${tx(batch,
            'id', 'email', 'password', 'mailbox_password', 'openai_password', 'login_provider',
            'sort_order', 'status', 'status_before_archive', 'archived_at', 'display_name',
            'group_name', 'note', 'imported_at', 'updated_at', 'error', 'credentials',
            'account_info', 'recharge_token', 'extra_data')}
          ON CONFLICT (id) DO UPDATE SET
            email = EXCLUDED.email,
            password = EXCLUDED.password,
            mailbox_password = EXCLUDED.mailbox_password,
            openai_password = EXCLUDED.openai_password,
            login_provider = EXCLUDED.login_provider,
            sort_order = EXCLUDED.sort_order,
            status = EXCLUDED.status,
            status_before_archive = EXCLUDED.status_before_archive,
            archived_at = EXCLUDED.archived_at,
            display_name = EXCLUDED.display_name,
            group_name = EXCLUDED.group_name,
            note = EXCLUDED.note,
            imported_at = EXCLUDED.imported_at,
            updated_at = EXCLUDED.updated_at,
            error = EXCLUDED.error,
            credentials = EXCLUDED.credentials,
            account_info = EXCLUDED.account_info,
            recharge_token = EXCLUDED.recharge_token,
            extra_data = EXCLUDED.extra_data
        `
      }
      for (const batch of chunks(paymentAccountIds, 5_000)) {
        await tx`DELETE FROM payment_links WHERE account_id IN ${tx(batch)}`
      }
      for (const batch of chunks(rechargeAccountIds, 5_000)) {
        await tx`DELETE FROM recharge_jobs WHERE account_id IN ${tx(batch)}`
      }
      for (const batch of chunks(paymentRows, 1_000)) {
        await tx`INSERT INTO payment_links ${tx(batch, 'account_id', 'link_id', 'created_at', 'expires_at', 'link_data')}`
      }
      for (const batch of chunks(jobRows, 1_000)) {
        await tx`INSERT INTO recharge_jobs ${tx(batch, 'account_id', 'job_id', 'status', 'created_at', 'job_data')}`
      }
      for (const batch of chunks(logRows, 2_000)) {
        await tx`INSERT INTO recharge_job_logs ${tx(batch, 'account_id', 'job_id', 'log_id', 'created_at', 'level', 'stage', 'message', 'log_data')}`
      }
    })
    this.facetCache = undefined
    return accounts.length
  }

  async deleteAccounts(ids: string[]) {
    await this.initialize()
    const uniqueIds = [...new Set(ids.map(String).filter(Boolean))]
    if (!uniqueIds.length) return 0
    const sql = await postgresManager.ensureReady()
    let deleted = 0
    await sql.begin(async (tx) => {
      for (const batch of chunks(uniqueIds, 10_000)) {
        const rows = await tx<{ id: string }[]>`DELETE FROM accounts WHERE id IN ${tx(batch)} RETURNING id`
        deleted += rows.length
      }
    })
    this.facetCache = undefined
    return deleted
  }

  async count() {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const rows = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM accounts`
    return rows[0]?.count || 0
  }

  async exportRows(scope: 'all' | 'available' | 'archived' | 'selected' | 'filtered', accountIds: string[] = [], query: AccountListQuery = {}): Promise<AccountExportRow[]> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const normalizedIds = [...new Set(accountIds.map(String).map((id) => id.trim().toLowerCase()).filter(Boolean))]
    const where = scope === 'selected' && normalizedIds.length
      ? sql`WHERE id IN ${sql(normalizedIds)}`
      : scope === 'available'
      ? sql`WHERE status = 'ready'`
      : scope === 'archived'
        ? sql`WHERE status = 'archived'`
        : scope === 'filtered'
          ? buildAccountWhere(sql, query)
        : sql``
    const rows = await sql<{ email: string; password: string; access_token: string | null; codex_refresh_token: string | null }[]>`
      SELECT email, password,
        credentials->>'accessToken' AS access_token,
        credentials->>'oauthRefreshToken' AS codex_refresh_token
      FROM accounts ${where}
      ORDER BY sort_order ASC, id ASC
    `
    return rows.map((row) => ({
      email: row.email,
      password: row.password || '',
      accessToken: row.access_token || '',
      codexRefreshToken: row.codex_refresh_token || '',
    }))
  }

  async getSetting<T = JsonRecord>(key: string): Promise<T | undefined> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const rows = await sql<{ value: T }[]>`SELECT value FROM app_meta WHERE key = ${key}`
    return rows[0]?.value
  }

  async setSetting(key: string, value: unknown) {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    await sql`
      INSERT INTO app_meta (key, value, updated_at)
      VALUES (${key}, ${sql.json(value as any)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `
  }

  async deleteSetting(key: string) {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    await sql`DELETE FROM app_meta WHERE key = ${key}`
  }

  async loadRechargeBatches(): Promise<JsonRecord[]> {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const batches = await sql`
      SELECT batch_id, batch_data
      FROM recharge_batches
      ORDER BY
        CASE WHEN status IN ('queued', 'running', 'paused') THEN 0 ELSE 1 END,
        created_at DESC
      LIMIT 30
    `
    if (!batches.length) return []
    const ids = batches.map((row) => String(row.batch_id))
    const items = await sql`
      SELECT batch_id, item_data
      FROM recharge_queue_items
      WHERE batch_id IN ${sql(ids)}
      ORDER BY batch_id, sort_order ASC, item_id ASC
    `
    const itemsByBatch = collectJsonRows(items as JsonRecord[], 'item_data', 'batch_id')
    return (batches as JsonRecord[]).map((row) => ({
      ...jsonObject(row.batch_data),
      items: itemsByBatch.get(String(row.batch_id)) || [],
    }))
  }

  async listRecentRechargeJobs(limit = 500) {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const boundedLimit = clampInteger(limit, 1, 2_000, 500)
    const rows = await sql`
      SELECT account_id, job_data
      FROM recharge_jobs
      ORDER BY created_at DESC NULLS LAST, job_id DESC
      LIMIT ${boundedLimit}
    `
    return (rows as JsonRecord[]).map((row) => ({
      accountId: String(row.account_id),
      job: jsonObject(row.job_data),
    }))
  }

  async saveRechargeBatch(value: unknown) {
    await this.initialize()
    const batch = asRecord(value)
    const batchId = String(batch.id || '').trim()
    if (!batchId) throw new Error('充值批次 ID 不正确')
    const items = Array.isArray(batch.items) ? batch.items.map(asRecord) : []
    const { items: _items, ...batchData } = batch
    const sql = await postgresManager.ensureReady()
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO recharge_batches (
          batch_id, status, plan, region, concurrency, total, created_at, updated_at, batch_data
        ) VALUES (
          ${batchId}, ${String(batch.status || 'queued')}, ${String(batch.plan || '')},
          ${String(batch.region || '')}, ${finiteNumber(batch.concurrency, 1)}, ${items.length},
          ${nullableDate(batch.createdAt) || new Date()}, ${nullableDate(batch.updatedAt) || new Date()},
          ${tx.json(batchData)}
        )
        ON CONFLICT (batch_id) DO UPDATE SET
          status = EXCLUDED.status,
          plan = EXCLUDED.plan,
          region = EXCLUDED.region,
          concurrency = EXCLUDED.concurrency,
          total = EXCLUDED.total,
          updated_at = EXCLUDED.updated_at,
          batch_data = EXCLUDED.batch_data
      `
      await tx`DELETE FROM recharge_queue_items WHERE batch_id = ${batchId}`
      const rows = items.map((item, index) => ({
        item_id: String(item.id || `${batchId}-${index}`),
        batch_id: batchId,
        account_id: String(item.accountId || ''),
        email: String(item.email || ''),
        status: String(item.status || 'queued'),
        stage: String(item.stage || ''),
        progress_percent: finiteNumber(item.progressPercent, 0),
        job_id: nullableString(item.jobId),
        attempts: finiteNumber(item.attempts, 0),
        sort_order: finiteNumber(item.sortOrder, index),
        created_at: nullableDate(item.createdAt) || new Date(),
        updated_at: nullableDate(item.updatedAt) || new Date(),
        item_data: item,
      }))
      for (const chunk of chunks(rows, 1_000)) {
        await tx`INSERT INTO recharge_queue_items ${tx(chunk,
          'item_id', 'batch_id', 'account_id', 'email', 'status', 'stage', 'progress_percent',
          'job_id', 'attempts', 'sort_order', 'created_at', 'updated_at', 'item_data')}`
      }
    })
  }

  async deleteRechargeBatches(ids: string[]) {
    await this.initialize()
    const uniqueIds = [...new Set(ids.map(String).filter(Boolean))]
    if (!uniqueIds.length) return 0
    const sql = await postgresManager.ensureReady()
    const rows = await sql<{ batch_id: string }[]>`
      DELETE FROM recharge_batches WHERE batch_id IN ${sql(uniqueIds)} RETURNING batch_id
    `
    return rows.length
  }

  async migrateLegacy(loadLegacy: () => Promise<unknown[]>) {
    await this.initialize()
    const sql = await postgresManager.ensureReady()
    const marker = await sql<{ value: JsonRecord }[]>`SELECT value FROM app_meta WHERE key = 'legacy_accounts_migration_v1'`
    if (marker.length) return { migrated: false, count: Number(marker[0].value?.count || 0) }
    const currentCount = await this.count()
    const legacy = await loadLegacy()
    if (currentCount === 0 && legacy.length) await this.upsertAccounts(legacy)
    const finalCount = await this.count()
    await sql`
      INSERT INTO app_meta (key, value) VALUES (
        'legacy_accounts_migration_v1',
        ${sql.json({ migratedAt: new Date().toISOString(), count: finalCount, sourceCount: legacy.length })}
      ) ON CONFLICT (key) DO NOTHING
    `
    return { migrated: currentCount === 0 && legacy.length > 0, count: finalCount, sourceCount: legacy.length }
  }

  private async createSchema() {
    const sql = await postgresManager.ensureReady()
    await sql.unsafe(`
      CREATE EXTENSION IF NOT EXISTS pg_trgm;

      CREATE TABLE IF NOT EXISTS app_meta (
        key text PRIMARY KEY,
        value jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS mailbox_token_cache (
        cache_key text PRIMARY KEY,
        email text NOT NULL,
        client_id text NOT NULL,
        scope_fingerprint text NOT NULL,
        access_token text NOT NULL,
        refresh_token text NOT NULL,
        access_expires_at double precision NOT NULL,
        refresh_expires_at double precision,
        updated_at double precision NOT NULL
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id text PRIMARY KEY,
        email text NOT NULL,
        password text NOT NULL DEFAULT '',
        mailbox_password text,
        openai_password text,
        login_provider text,
        sort_order bigint NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'idle',
        status_before_archive text,
        archived_at timestamptz,
        display_name text NOT NULL DEFAULT '',
        group_name text NOT NULL DEFAULT '',
        note text NOT NULL DEFAULT '',
        imported_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        error text,
        credentials jsonb,
        account_info jsonb,
        recharge_token jsonb,
        extra_data jsonb NOT NULL DEFAULT '{}'::jsonb,
        search_text text GENERATED ALWAYS AS (
          lower(coalesce(email, '') || ' ' || coalesce(display_name, '') || ' ' ||
            coalesce(group_name, '') || ' ' || coalesce(note, '') || ' ' || coalesce(id, ''))
        ) STORED
      );

      CREATE TABLE IF NOT EXISTS payment_links (
        account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        link_id text NOT NULL,
        created_at timestamptz,
        expires_at timestamptz,
        link_data jsonb NOT NULL,
        PRIMARY KEY (account_id, link_id)
      );

      CREATE TABLE IF NOT EXISTS recharge_jobs (
        account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        job_id text NOT NULL,
        status text NOT NULL DEFAULT '',
        created_at timestamptz,
        job_data jsonb NOT NULL,
        PRIMARY KEY (account_id, job_id)
      );

      CREATE TABLE IF NOT EXISTS recharge_job_logs (
        account_id text NOT NULL,
        job_id text NOT NULL,
        log_id bigint NOT NULL,
        created_at timestamptz,
        level text NOT NULL DEFAULT '',
        stage text,
        message text NOT NULL DEFAULT '',
        log_data jsonb NOT NULL,
        PRIMARY KEY (account_id, job_id, log_id),
        FOREIGN KEY (account_id, job_id) REFERENCES recharge_jobs(account_id, job_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS recharge_batches (
        batch_id text PRIMARY KEY,
        status text NOT NULL DEFAULT 'queued',
        plan text NOT NULL DEFAULT '',
        region text NOT NULL DEFAULT '',
        concurrency integer NOT NULL DEFAULT 1,
        total integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        batch_data jsonb NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recharge_queue_items (
        item_id text PRIMARY KEY,
        batch_id text NOT NULL REFERENCES recharge_batches(batch_id) ON DELETE CASCADE,
        account_id text NOT NULL,
        email text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'queued',
        stage text NOT NULL DEFAULT '',
        progress_percent integer NOT NULL DEFAULT 0,
        job_id text,
        attempts integer NOT NULL DEFAULT 0,
        sort_order integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        item_data jsonb NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_lower_uq ON accounts (lower(email));
      CREATE INDEX IF NOT EXISTS accounts_status_order_idx ON accounts (status, sort_order, id);
      CREATE INDEX IF NOT EXISTS accounts_group_status_order_idx ON accounts (group_name, status, sort_order, id);
      CREATE INDEX IF NOT EXISTS accounts_plan_status_idx ON accounts ((lower(coalesce(account_info->>'planType', ''))), status);
      CREATE INDEX IF NOT EXISTS accounts_updated_idx ON accounts (updated_at DESC);
      CREATE INDEX IF NOT EXISTS mailbox_token_cache_email_idx ON mailbox_token_cache (email);
      CREATE INDEX IF NOT EXISTS mailbox_token_cache_expiry_idx ON mailbox_token_cache (refresh_expires_at);
      CREATE INDEX IF NOT EXISTS accounts_search_trgm_idx ON accounts USING gin (search_text gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS payment_links_account_created_idx ON payment_links (account_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS recharge_jobs_account_created_idx ON recharge_jobs (account_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS recharge_jobs_created_idx ON recharge_jobs (created_at DESC);
      CREATE INDEX IF NOT EXISTS recharge_jobs_active_idx ON recharge_jobs (status, created_at)
        WHERE status IN ('queued', 'claimed', 'running');
      CREATE INDEX IF NOT EXISTS recharge_job_logs_job_order_idx
        ON recharge_job_logs (account_id, job_id, log_id);
      CREATE INDEX IF NOT EXISTS recharge_job_logs_created_idx
        ON recharge_job_logs (created_at DESC);
      CREATE INDEX IF NOT EXISTS recharge_batches_status_created_idx
        ON recharge_batches (status, created_at ASC);
      CREATE INDEX IF NOT EXISTS recharge_queue_items_batch_order_idx
        ON recharge_queue_items (batch_id, sort_order, item_id);
      CREATE INDEX IF NOT EXISTS recharge_queue_items_active_idx
        ON recharge_queue_items (status, updated_at)
        WHERE status IN ('queued', 'preparing', 'submitting', 'running');
    `)
  }

  private async getFacets(sql: Sql) {
    if (this.facetCache && this.facetCache.expiresAt > Date.now()) return this.facetCache
    const [summaryRows, groupRows] = await Promise.all([
      sql<AccountSummary[]>`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE status <> 'archived')::int AS active,
          count(*) FILTER (WHERE status = 'ready')::int AS ready,
          count(*) FILTER (WHERE status IN ('idle', 'importing', 'expired', 'error'))::int AS attention,
          count(*) FILTER (WHERE status = 'archived')::int AS archived
        FROM accounts
      `,
      sql<{ group_name: string }[]>`
        SELECT DISTINCT group_name FROM accounts WHERE group_name <> '' ORDER BY group_name
      `,
    ])
    const value = {
      expiresAt: Date.now() + 1_000,
      summary: summaryRows[0] || { total: 0, active: 0, ready: 0, attention: 0, archived: 0 },
      groups: groupRows.map((row) => row.group_name),
    }
    this.facetCache = value
    return value
  }

  private async hydrateRows(rows: JsonRecord[]) {
    if (!rows.length) return []
    const sql = await postgresManager.ensureReady()
    const ids = rows.map((row) => String(row.id))
    const [links, jobs, logs] = await Promise.all([
      sql`SELECT account_id, link_data FROM payment_links WHERE account_id IN ${sql(ids)} ORDER BY created_at DESC NULLS LAST`,
      sql`SELECT account_id, job_data FROM recharge_jobs WHERE account_id IN ${sql(ids)} ORDER BY created_at DESC NULLS LAST`,
      sql`SELECT account_id, job_id, log_data FROM recharge_job_logs WHERE account_id IN ${sql(ids)} ORDER BY log_id ASC`,
    ])
    const linksByAccount = collectJsonRows(links as JsonRecord[], 'link_data')
    const jobsByAccount = collectJsonRows(jobs as JsonRecord[], 'job_data')
    const logsByJob = new Map<string, JsonRecord[]>()
    for (const row of logs as JsonRecord[]) {
      const key = `${row.account_id}\u0000${row.job_id}`
      const items = logsByJob.get(key) || []
      items.push(jsonObject(row.log_data))
      logsByJob.set(key, items)
    }
    for (const [accountId, accountJobs] of jobsByAccount) {
      accountJobs.forEach((job) => {
        const storedLogs = logsByJob.get(`${accountId}\u0000${job.job_id}`)
        if (storedLogs?.length) job.logs = storedLogs
      })
    }
    return rows.map((row) => ({
      ...jsonObject(row.extra_data),
      id: String(row.id),
      email: String(row.email),
      password: String(row.password || ''),
      mailboxPassword: optionalString(row.mailbox_password),
      openaiPassword: optionalString(row.openai_password),
      loginProvider: optionalString(row.login_provider),
      sortOrder: Number(row.sort_order || 0),
      status: String(row.status || 'idle'),
      statusBeforeArchive: optionalString(row.status_before_archive),
      archivedAt: optionalIso(row.archived_at),
      displayName: String(row.display_name || ''),
      group: String(row.group_name || ''),
      note: String(row.note || ''),
      importedAt: iso(row.imported_at),
      updatedAt: iso(row.updated_at),
      error: optionalString(row.error),
      credentials: jsonOptional(row.credentials),
      accountInfo: jsonOptional(row.account_info),
      rechargeToken: jsonOptional(row.recharge_token),
      ...(linksByAccount ? { paymentLinks: linksByAccount.get(String(row.id)) || [] } : {}),
      ...(jobsByAccount ? { rechargeJobs: jobsByAccount.get(String(row.id)) || [] } : {}),
    }))
  }

  private mapAccountRows(rows: JsonRecord[]) {
    return rows.map((row) => ({
      ...jsonObject(row.extra_data),
      id: String(row.id),
      email: String(row.email),
      password: String(row.password || ''),
      mailboxPassword: optionalString(row.mailbox_password),
      openaiPassword: optionalString(row.openai_password),
      loginProvider: optionalString(row.login_provider),
      sortOrder: Number(row.sort_order || 0),
      status: String(row.status || 'idle'),
      statusBeforeArchive: optionalString(row.status_before_archive),
      archivedAt: optionalIso(row.archived_at),
      displayName: String(row.display_name || ''),
      group: String(row.group_name || ''),
      note: String(row.note || ''),
      importedAt: iso(row.imported_at),
      updatedAt: iso(row.updated_at),
      error: optionalString(row.error),
      credentials: jsonOptional(row.credentials),
      accountInfo: jsonOptional(row.account_info),
      rechargeToken: jsonOptional(row.recharge_token),
    }))
  }
}

function toAccountRow(account: JsonRecord) {
  const known = new Set([
    'id', 'email', 'password', 'mailboxPassword', 'openaiPassword', 'loginProvider', 'sortOrder',
    'status', 'statusBeforeArchive', 'archivedAt', 'displayName', 'group', 'note', 'importedAt',
    'updatedAt', 'error', 'credentials', 'accountInfo', 'rechargeToken', 'paymentLinks', 'rechargeJobs',
  ])
  const extra = Object.fromEntries(Object.entries(account).filter(([key]) => !known.has(key)))
  return {
    id: String(account.id),
    email: String(account.email).trim().toLowerCase(),
    password: String(account.password || ''),
    mailbox_password: nullableString(account.mailboxPassword),
    openai_password: nullableString(account.openaiPassword),
    login_provider: nullableString(account.loginProvider),
    sort_order: finiteNumber(account.sortOrder, 0),
    status: String(account.status || 'idle'),
    status_before_archive: nullableString(account.statusBeforeArchive),
    archived_at: nullableDate(account.archivedAt),
    display_name: String(account.displayName || ''),
    group_name: String(account.group || ''),
    note: String(account.note || ''),
    imported_at: nullableDate(account.importedAt) || new Date(),
    updated_at: nullableDate(account.updatedAt) || new Date(),
    error: nullableString(account.error),
    credentials: account.credentials == null ? null : account.credentials,
    account_info: account.accountInfo == null ? null : account.accountInfo,
    recharge_token: account.rechargeToken == null ? null : account.rechargeToken,
    extra_data: extra,
  }
}

function collectJsonRows(rows: JsonRecord[], field: string, ownerField = 'account_id') {
  const result = new Map<string, JsonRecord[]>()
  for (const row of rows) {
    const id = String(row[ownerField])
    const items = result.get(id) || []
    items.push(jsonObject(row[field]))
    result.set(id, items)
  }
  return result
}

function jsonObject(value: unknown): JsonRecord {
  if (typeof value === 'string') {
    try { return asRecord(JSON.parse(value)) } catch { return {} }
  }
  return asRecord(value)
}

function jsonOptional(value: unknown) {
  if (value == null) return undefined
  return jsonObject(value)
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function nullableString(value: unknown) {
  const text = String(value ?? '').trim()
  return text || null
}

function optionalString(value: unknown) {
  const text = String(value ?? '')
  return text || undefined
}

function nullableDate(value: unknown) {
  if (!value) return null
  const date = new Date(String(value))
  return Number.isFinite(date.getTime()) ? date : null
}

function iso(value: unknown) {
  const date = value instanceof Date ? value : new Date(String(value || ''))
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString()
}

function optionalIso(value: unknown) {
  return value ? iso(value) : undefined
}

function finiteNumber(value: unknown, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function clampInteger(value: unknown, minimum: number, maximum: number, fallback: number) {
  const number = Number(value)
  return Number.isInteger(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

function buildAccountWhere(sql: Sql, query: AccountListQuery, selectableOnly = false) {
  const search = String(query.search || '').trim().toLowerCase()
  const group = String(query.group || '').trim()
  const filter = query.filter || 'active'
  const conditions = [] as ReturnType<typeof sql>[]
  if (filter === 'active') conditions.push(sql`status <> 'archived'`)
  if (filter === 'ready') conditions.push(sql`status = 'ready'`)
  if (filter === 'attention') conditions.push(sql`status IN ('idle', 'importing', 'expired', 'error')`)
  if (filter === 'archived') conditions.push(sql`status = 'archived'`)
  if (group && group !== 'all') conditions.push(sql`group_name = ${group}`)
  if (search) conditions.push(sql`search_text LIKE ${`%${escapeLike(search)}%`} ESCAPE '\\'`)
  if (selectableOnly) conditions.push(sql`status <> 'importing'`)
  return conditions.length
    ? sql`WHERE ${conditions.reduce((left, right) => sql`${left} AND ${right}`)}`
    : sql``
}

function chunks<T>(values: T[], size: number) {
  const result: T[][] = []
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size))
  return result
}

export async function backupLegacyAccountFile() {
  const source = path.join(app.getPath('userData'), 'accounts.secure')
  try {
    await fs.access(source)
  } catch {
    return undefined
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = path.join(app.getPath('userData'), `accounts.secure.migrated-${timestamp}.bak`)
  await fs.rename(source, target)
  await fs.chmod(target, 0o444).catch(() => undefined)
  return target
}

export const accountRepository = new AccountRepository()

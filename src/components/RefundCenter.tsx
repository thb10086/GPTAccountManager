import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileSearch,
  LoaderCircle,
  RefreshCw,
  Search,
  Undo2,
  X,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import * as Dialog from '@radix-ui/react-dialog'
import { useAccountStore } from '../stores/account'
import { cn, formatDate } from '../lib/utils'
import type { AccountRecord } from '../types'
import type {
  RefundCreateInput,
  RefundDetail,
  RefundListQuery,
  RefundPlan,
  RefundRecord,
  RefundStatus,
} from '../types/refund'

const PAGE_SIZE = 12
const PLAN_LABEL: Record<RefundPlan, string> = {
  plus: 'Plus',
  pro_x5: 'Pro x5',
  pro_x20: 'Pro x20',
}
const STATUS_LABEL: Record<RefundStatus, string> = {
  waiting_recharge: '充值完成后自动排期',
  scheduled: '已排期',
  submitting: '提交中',
  queued: '排队中',
  claimed: '已领取',
  running: '处理中',
  succeeded: '迁移完成',
  failed: '失败',
  manual_review: '人工核对',
  needs_attention: '需关注',
  cancelled: '已取消',
}
const STATUS_TONE: Record<RefundStatus, string> = {
  waiting_recharge: 'bg-slate-100 text-slate-600',
  scheduled: 'bg-blue-50 text-blue-700',
  submitting: 'bg-blue-50 text-blue-700',
  queued: 'bg-blue-50 text-blue-700',
  claimed: 'bg-cyan-50 text-cyan-700',
  running: 'bg-cyan-50 text-cyan-700',
  succeeded: 'bg-emerald-50 text-emerald-700',
  failed: 'bg-rose-50 text-rose-700',
  manual_review: 'bg-amber-50 text-amber-700',
  needs_attention: 'bg-amber-50 text-amber-700',
  cancelled: 'bg-slate-100 text-slate-500',
}
const stageLabel = (stage: string) =>
  (
    ({
      queued: '等待处理',
      claimed: '准备处理',
      running: '正在处理',
      verifying: '检查订阅',
      submitting: '提交申请',
      refund_invite: '正在邀请',
      refund_transfer: '正在迁移',
      refund_remove: '移除成员',
      scheduled: '等待到期',
      needs_attention: '需要核对',
      succeeded: '迁移完成',
    }) as Record<string, string>
  )[stage] || '正在处理'
const needsPolling = (status: RefundStatus) =>
  [
    'waiting_recharge',
    'scheduled',
    'submitting',
    'queued',
    'claimed',
    'running',
    'needs_attention',
  ].includes(status)
const isActive = (status: RefundStatus) =>
  ['submitting', 'queued', 'claimed', 'running'].includes(status)
function safeError(error?: string) {
  return String(error || '请求失败')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/sk_(?:live|test)_[A-Za-z0-9_-]+/g, '[密钥已隐藏]')
    .replace(/[A-Za-z0-9_-]{80,}/g, '[凭证已隐藏]')
    .slice(0, 240)
}

function planFor(account: AccountRecord): RefundPlan | 'ambiguous' | null {
  const plan = String(
    account.accountInfo?.planType ||
      account.rechargeToken?.account.planType ||
      '',
  ).toLowerCase()
  if (plan.includes('plus')) return 'plus'
  if (plan.includes('x5') || plan.includes('pro5')) return 'pro_x5'
  if (plan.includes('x20') || plan.includes('pro20')) return 'pro_x20'
  if (plan === 'pro' || plan.startsWith('pro')) return 'ambiguous'
  return null
}

function eligible(account: AccountRecord) {
  return (
    account.status !== 'archived' &&
    account.status !== 'importing' &&
    Boolean(
      account.credentials?.accessToken || account.rechargeToken?.accessToken,
    ) &&
    Boolean(planFor(account))
  )
}
function countdown(iso?: string) {
  if (!iso) return '时间未确定'
  const ms = new Date(iso).getTime() - Date.now()
  if (ms <= 0) return '即将处理'
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  return h ? `${h}小时${m}分后` : `${Math.max(1, m)}分钟后`
}

export function RefundCenter({ accountId }: { accountId?: string } = {}) {
  const accounts = useAccountStore((state) => state.accounts)
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [status, setStatus] = useState<RefundListQuery['status']>('all')
  const [page, setPage] = useState(1)
  const [records, setRecords] = useState<RefundRecord[]>([])
  const [total, setTotal] = useState(0)
  const [summary, setSummary] = useState({
    scheduled: 0,
    active: 0,
    succeeded: 0,
    attention: 0,
  })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedId, setSelectedId] = useState(accountId || '')
  const [accountSearch, setAccountSearch] = useState('')
  const [migration, setMigration] = useState(false)
  const [webSubscription, setWebSubscription] = useState(false)
  const [creating, setCreating] = useState(false)
  const [detail, setDetail] = useState<RefundDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [, setClock] = useState(Date.now())
  const selectable = useMemo(
    () =>
      accounts.filter(
        (account) =>
          eligible(account) && (!accountId || account.id === accountId),
      ),
    [accounts, accountId],
  )
  const selected = selectable.find((a) => a.id === selectedId)
  const accountMatches = useMemo(() => {
    const needle = accountSearch.trim().toLowerCase()
    return selectable.filter(
      (account) =>
        !needle ||
        `${account.email} ${account.displayName || ''} ${account.group || ''}`
          .toLowerCase()
          .includes(needle),
    )
  }, [selectable, accountSearch])
  const listRequest = useRef(0)
  const detailRequest = useRef(0)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 200)
    return () => window.clearTimeout(timer)
  }, [query])
  useEffect(() => {
    if (selectedId && !selectable.some((a) => a.id === selectedId))
      setSelectedId('')
  }, [selectable, selectedId])
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const load = useCallback(
    async (silent = false) => {
      if (!window.electronAPI?.listRefunds) {
        setLoading(false)
        setError('退款服务暂不可用，请检查客户端服务状态')
        return
      }
      const request = ++listRequest.current
      if (!silent) setLoading(true)
      setError('')
      try {
        const result = await window.electronAPI.listRefunds({
          page,
          pageSize: PAGE_SIZE,
          search: debouncedQuery.trim() || undefined,
          accountId: accountId || undefined,
          status,
        })
        if (request !== listRequest.current) return
        if (!result.success || !result.data) {
          setError(safeError(result.error || '退款记录暂时无法读取'))
          return
        }
        setPage(result.data.page)
        setRecords(result.data.items)
        setTotal(result.data.total)
        setSummary(result.data.summary)
        const maxPage = Math.max(1, Math.ceil(result.data.total / PAGE_SIZE))
        const safePage = Math.min(
          maxPage,
          Math.max(1, result.data.page || page),
        )
        if (safePage !== page) setPage(safePage)
      } catch (cause) {
        if (request === listRequest.current)
          setError(
            safeError(
              cause instanceof Error ? cause.message : '退款记录暂时无法读取',
            ),
          )
      } finally {
        if (request === listRequest.current) setLoading(false)
      }
    },
    [page, debouncedQuery, status, accountId],
  )
  useEffect(() => {
    void load()
  }, [load])
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const create = async () => {
    if (
      !selected ||
      !migration ||
      !webSubscription ||
      !window.electronAPI?.createRefund ||
      creating
    )
      return
    setMigration(false)
    setWebSubscription(false)
    setCreating(true)
    try {
      const input: RefundCreateInput = {
        accountId: selected.id,
        acknowledgeMigration: true,
        acknowledgeWebSubscription: true,
      }
      const result = await window.electronAPI.createRefund(input)
      if (!result.success || !result.data) {
        toast.error('退款任务未创建', {
          description: safeError(result.error || '请稍后重试或查看服务配置'),
        })
        return
      }
      toast.success('退款任务已加入队列', {
        description: `${selected.email} · 按当前实际订阅处理`,
      })
      setPage(1)
      await load()
    } catch (cause) {
      toast.error('退款任务未创建', {
        description: safeError(
          cause instanceof Error ? cause.message : '网络连接失败',
        ),
      })
    } finally {
      setCreating(false)
    }
  }
  useEffect(
    () => () => {
      listRequest.current += 1
      detailRequest.current += 1
    },
    [],
  )
  const openDetail = async (record: RefundRecord, silent = false) => {
    const request = ++detailRequest.current
    if (!silent) {
      setDetail({ record, logs: [] })
      setDetailLoading(true)
    }
    try {
      if (!window.electronAPI?.getRefundDetail)
        throw new Error('退款服务暂不可用')
      const result = await window.electronAPI.getRefundDetail(record.id)
      if (request !== detailRequest.current) return
      if (!result.success || !result.data)
        throw new Error(result.error || '读取退款详情失败')
      setDetail(result.data)
    } catch (cause) {
      if (!silent && request === detailRequest.current)
        toast.error(
          safeError(
            cause instanceof Error ? cause.message : '读取退款详情失败',
          ),
        )
    } finally {
      if (request === detailRequest.current) setDetailLoading(false)
    }
  }
  const mutate = async (kind: 'cancel' | 'refresh') => {
    if (!detail || !window.electronAPI || actionBusy) return
    const record = detail.record
    const request = ++detailRequest.current
    setActionBusy(true)
    try {
      const result =
        kind === 'cancel'
          ? await window.electronAPI.cancelRefund(record.id)
          : await window.electronAPI.refreshRefund(record.id)
      if (!result.success || !result.data)
        throw new Error(result.error || '操作失败')
      if (request === detailRequest.current) {
        setDetail((current) =>
          current?.record.id === record.id
            ? { ...current, record: result.data! }
            : current,
        )
        await openDetail(result.data, true)
      }
      toast.success(
        kind === 'cancel' ? '已取消本地退款计划' : '已重新查询任务状态',
      )
      await load(true)
    } catch (cause) {
      toast.error(
        safeError(cause instanceof Error ? cause.message : '操作失败'),
      )
    } finally {
      setActionBusy(false)
    }
  }
  const closeDetail = () => {
    detailRequest.current += 1
    setDetail(null)
    setDetailLoading(false)
  }
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (records.some((record) => needsPolling(record.status))) void load(true)
    }, 12_000)
    return () => window.clearInterval(timer)
  }, [records, load])
  useEffect(() => {
    if (!detail || !needsPolling(detail.record.status) || actionBusy) return
    const timer = window.setInterval(() => {
      void openDetail(detail.record, true)
    }, 12_000)
    return () => window.clearInterval(timer)
  }, [detail, actionBusy])

  return (
    <div className="mx-auto max-w-[1220px] space-y-5 pb-12">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-slate-500">订阅生命周期</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-950">
            {accountId ? '退款与记录' : '退款中心'}
          </h1>
          <p className="mt-2 text-sm text-slate-500">
            {accountId
              ? '仅展示当前账号的退款计划和历史记录。'
              : '管理订阅迁移退款任务，所有操作均保留可追溯记录。'}
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="flex h-10 items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          刷新记录
        </button>
      </header>
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-900">
        <strong>重要提示：</strong>退款会将客户工作区迁移到 Team
        并移除成员，迁移不可撤销；任务成功仅代表迁移完成，不代表原支付渠道已经退款。客户端关闭期间暂停，到期任务将在重新打开后检查。
      </div>
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          ['待处理', summary.scheduled, 'text-blue-700'],
          ['进行中', summary.active, 'text-cyan-700'],
          ['迁移完成', summary.succeeded, 'text-emerald-700'],
          ['需关注', summary.attention, 'text-amber-700'],
        ].map(([label, value, tone]) => (
          <div
            key={String(label)}
            className="rounded-xl border border-slate-200 bg-white p-4"
          >
            <p className="text-xs text-slate-500">{label}</p>
            <p className={cn('mt-2 text-2xl font-semibold', tone)}>{value}</p>
          </div>
        ))}
      </section>
      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex items-center gap-2">
          <Undo2 className="h-5 w-5 text-teal-600" />
          <h2 className="text-base font-semibold text-slate-950">
            创建退款任务
          </h2>
        </div>
        <p className="mt-1 text-xs text-slate-500">
          仅显示未归档且保存有网页凭证的账号，提交前会自动核验当前实际订阅。使用充值页面中配置的同一站点。
        </p>
        {!accountId && selectable.length > 8 && (
          <div className="mt-3">
            <input
              aria-label="查找退款账号"
              placeholder="先输入邮箱、名称或分组查找账号"
              value={accountSearch}
              disabled={creating}
              onChange={(event) => {
                setAccountSearch(event.target.value)
                setSelectedId('')
                setMigration(false)
                setWebSubscription(false)
              }}
              className="h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-teal-500"
            />
            {accountMatches.length > 100 && (
              <p className="mt-1 text-xs text-slate-500">
                当前匹配 {accountMatches.length} 个，展示前 100
                个；请继续输入以缩小范围。
              </p>
            )}
          </div>
        )}
        <div className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] items-end gap-4">
          <label className="block">
            <span className="text-xs font-medium text-slate-700">选择账号</span>
            <select
              value={selectedId}
              disabled={creating}
              onChange={(e) => {
                setSelectedId(e.target.value)
                setMigration(false)
                setWebSubscription(false)
              }}
              className="mt-1.5 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-100"
            >
              <option value="">请选择订阅账号</option>
              {accountMatches.slice(0, 100).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.email} ·{' '}
                  {planFor(a) === 'ambiguous'
                    ? 'Pro（按实际订阅识别）'
                    : PLAN_LABEL[planFor(a) as RefundPlan]}
                </option>
              ))}
            </select>
          </label>
          <button
            onClick={() => void create()}
            disabled={!selected || !migration || !webSubscription || creating}
            className="flex h-10 items-center justify-center gap-2 rounded-lg bg-teal-600 px-5 text-sm font-semibold text-white hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {creating ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <Undo2 className="h-4 w-4" />
            )}
            提交退款
          </button>
        </div>
        {selected && (
          <p className="mt-2 break-all text-xs text-slate-500">
            当前账号：{selected.email}
          </p>
        )}
        <div className="mt-4 grid gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              disabled={creating}
              checked={migration}
              onChange={(e) => setMigration(e.target.checked)}
              className="mt-0.5 accent-teal-600"
            />
            <span>
              我已取得账号所有者明确授权，知晓迁移后聊天记录与 GPT
              历史可能无法访问。
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              disabled={creating}
              checked={webSubscription}
              onChange={(e) => setWebSubscription(e.target.checked)}
              className="mt-0.5 accent-teal-600"
            />
            <span>我确认这是网页订阅，不是 App Store / Google Play 订阅。</span>
          </label>
        </div>
        {!selectable.length && (
          <p className="mt-3 text-xs text-slate-500">
            暂无可退款账号。请先完成充值并刷新账号资料。
          </p>
        )}
      </section>
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 p-4">
          <div className="relative min-w-[220px] flex-1">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setPage(1)
              }}
              placeholder="搜索邮箱、订单号"
              className="h-9 w-full rounded-lg border border-slate-200 pl-9 pr-3 text-sm outline-none focus:border-teal-500"
            />
          </div>
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as RefundListQuery['status'])
              setPage(1)
            }}
            className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm"
          >
            <option value="all">全部状态</option>
            <option value="scheduled">待处理</option>
            <option value="active">进行中</option>
            <option value="succeeded">迁移完成</option>
            <option value="attention">需关注</option>
          </select>
        </div>
        {loading ? (
          <div className="grid min-h-48 place-items-center text-sm text-slate-500">
            <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />
            正在读取退款记录
          </div>
        ) : error ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-2 text-sm text-rose-600">
            <XCircle className="h-5 w-5" />
            {error}
            <button
              onClick={() => void load()}
              className="text-xs font-medium underline"
            >
              重试
            </button>
          </div>
        ) : !records.length ? (
          <div className="grid min-h-48 place-items-center text-sm text-slate-500">
            <FileSearch className="mr-2 h-5 w-5 text-slate-300" />
            暂无退款记录
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {records.map((record) => (
              <button
                key={record.id}
                onClick={() => void openDetail(record)}
                className="flex w-full flex-wrap items-center gap-x-5 gap-y-2 p-4 text-left transition hover:bg-slate-50"
              >
                <div className="min-w-0 basis-[220px] flex-1">
                  <p className="truncate text-sm font-medium text-slate-900">
                    {record.email}
                  </p>
                  <p className="mt-1 break-all text-xs text-slate-500">
                    {record.externalOrderId} ·{' '}
                    {record.source === 'automatic' ? '自动退款' : '手动退款'}
                  </p>
                </div>
                <span className="text-sm text-slate-700">
                  {record.plan ? PLAN_LABEL[record.plan] : '待站点识别'}
                </span>
                <span
                  className={cn(
                    'rounded-full px-2 py-1 text-xs font-medium',
                    STATUS_TONE[record.status],
                  )}
                >
                  {STATUS_LABEL[record.status]}
                </span>
                <div className="min-w-[100px] text-xs text-slate-500">
                  {record.status === 'scheduled'
                    ? countdown(record.dueAt)
                    : record.status === 'waiting_recharge'
                      ? `充值成功 ${record.delayHours} 小时后`
                      : isActive(record.status)
                        ? `${stageLabel(record.stage)} · ${record.progressPercent}%`
                        : formatDate(record.updatedAt)}
                </div>
                <span className="text-slate-400">›</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
          <span>共 {total} 条</span>
          <div className="flex items-center gap-2">
            <button
              aria-label="上一页"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="rounded border border-slate-200 p-1.5 disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span>
              {page} / {pages}
            </span>
            <button
              aria-label="下一页"
              disabled={page >= pages}
              onClick={() => setPage((p) => p + 1)}
              className="rounded border border-slate-200 p-1.5 disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      </section>
      {detail && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) closeDetail()
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-slate-950/30" />
            <Dialog.Content
              aria-describedby={undefined}
              className="fixed inset-y-0 right-0 z-50 h-full w-full max-w-lg overflow-y-auto bg-white p-5 shadow-2xl"
            >
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-xs text-slate-500">退款任务详情</p>
                  <Dialog.Title className="mt-1 break-all text-lg font-semibold text-slate-950">
                    {detail.record.email}
                  </Dialog.Title>
                </div>
                <button
                  aria-label="关闭详情"
                  onClick={closeDetail}
                  className="rounded-lg p-2 text-slate-400 hover:bg-slate-100"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              <div className="mt-5 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
                <Info label="状态" value={STATUS_LABEL[detail.record.status]} />
                <Info
                  label="实际订阅"
                  value={
                    detail.record.plan
                      ? PLAN_LABEL[detail.record.plan]
                      : '提交后由站点识别'
                  }
                />
                <Info label="订单号" value={detail.record.externalOrderId} />
                <Info
                  label="原充值订单"
                  value={detail.record.rechargeOrderId || '—'}
                />
                <Info
                  label="进度"
                  value={`${detail.record.progressPercent}% · ${isActive(detail.record.status) ? stageLabel(detail.record.stage) : STATUS_LABEL[detail.record.status]}`}
                />
                <Info
                  label="创建时间"
                  value={formatDate(detail.record.createdAt)}
                />
                <Info
                  label="授权时间"
                  value={formatDate(detail.record.authorizedAt)}
                />
                <Info
                  label="计划处理"
                  value={formatDate(detail.record.dueAt)}
                />
                {detail.record.status === 'scheduled' && (
                  <Info
                    label="距离自动退款"
                    value={countdown(detail.record.dueAt)}
                  />
                )}
                {detail.record.status === 'waiting_recharge' && (
                  <Info
                    label="自动退款安排"
                    value={`充值成功 ${detail.record.delayHours} 小时后`}
                  />
                )}
                <Info
                  label="完成时间"
                  value={formatDate(detail.record.finishedAt)}
                />
                <Info
                  label="服务站点"
                  value={detail.record.siteBaseUrl || '—'}
                />
              </div>
              {detail.record.progressPercent > 0 &&
                detail.record.status !== 'succeeded' && (
                  <div className="mt-4">
                    <div className="mb-1 flex justify-between text-xs text-slate-500">
                      <span>处理进度</span>
                      <span>{detail.record.progressPercent}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-teal-500 transition-all"
                        style={{
                          width: `${Math.min(100, Math.max(0, detail.record.progressPercent))}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              {(detail.record.error || detail.record.errorCode) && (
                <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                  <p className="font-medium">
                    {safeError(detail.record.error || '退款任务遇到异常')}
                  </p>
                  {detail.record.errorCode && (
                    <p className="mt-1 text-rose-600">
                      错误代码：{safeError(detail.record.errorCode)}
                    </p>
                  )}
                </div>
              )}
              {detail.record.status === 'succeeded' && (
                <div className="mt-4 flex gap-2 rounded-lg bg-emerald-50 p-3 text-xs text-emerald-800">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  迁移与成员移除已完成，请等待原支付渠道处理退款；成功不等于款项已到账。
                </div>
              )}
              {detail.record.status !== 'cancelled' && (
                <button
                  disabled={actionBusy}
                  onClick={() => void mutate('refresh')}
                  className="mt-4 flex h-9 items-center gap-2 rounded-lg border border-amber-300 px-3 text-xs font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-50"
                >
                  <RefreshCw
                    className={cn('h-4 w-4', actionBusy && 'animate-spin')}
                  />
                  重新查询状态（不会重复提交）
                </button>
              )}
              {(detail.record.canCancel ??
                ['waiting_recharge', 'scheduled'].includes(
                  detail.record.status,
                )) && (
                <button
                  disabled={actionBusy}
                  onClick={() => void mutate('cancel')}
                  className="mt-4 flex h-9 items-center gap-2 rounded-lg border border-rose-200 px-3 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                >
                  <XCircle className="h-4 w-4" />
                  取消待处理任务
                </button>
              )}
              <div className="mt-6">
                <h3 className="text-sm font-semibold text-slate-900">
                  处理时间线
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  展示最近 500 条，完整记录保存在本地数据库
                </p>
                {detailLoading ? (
                  <p className="mt-4 text-xs text-slate-500">正在同步日志…</p>
                ) : !detail.logs.length ? (
                  <p className="mt-4 text-xs text-slate-500">暂无增量日志</p>
                ) : (
                  <div className="mt-4 space-y-4">
                    {detail.logs.map((log) => (
                      <div key={log.id} className="relative pl-5">
                        <span className="absolute left-0 top-1.5 h-2 w-2 rounded-full bg-teal-500" />
                        <p className="text-xs font-medium text-slate-700">
                          {safeError(log.message)}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-400">
                          {formatDate(log.created_at)}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="mt-8 rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
                任务 ID：{detail.record.jobId || detail.record.id}
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  )
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-slate-50 p-3">
      <p className="text-slate-400">{label}</p>
      <p className="mt-1 break-all font-medium text-slate-800">{value}</p>
    </div>
  )
}
export default RefundCenter

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  BadgeDollarSign,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Clock3,
  CreditCard,
  KeyRound,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  UsersRound,
  WalletCards,
  X,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import { useAccountStore } from '../stores/account'
import { useSettingsStore } from '../stores/settings'
import type {
  AccountRecord,
  PartnerPlan,
  PartnerRechargeJob,
  PartnerRechargeLog,
  RechargeHistoryItem,
  RechargeBatch,
  RechargeChargeStrategy,
  RechargeQueueItem,
  RechargeOverview,
  RechargeServiceConfigView,
} from '../types'
import { cn, formatDate } from '../lib/utils'
import { rechargeBatchStats, rechargeQueueManagedJobIds, useRechargeQueueStore } from '../stores/recharge-queue'
import { AutoRefundFields } from './AutoRefundFields'
import type { AutoRefundPolicy } from '../types/refund'

const DEFAULT_BASE_URL = 'https://admin.gptpluscdk.com/api/v2/open'
const ACTIVE_STATUSES = new Set(['queued', 'claimed', 'running'])
const CHARGE_STRATEGIES: Array<{ value: RechargeChargeStrategy; label: string; description: string }> = [
  { value: 'protocol', label: '协议充值', description: '使用 cs_live 托管页流程' },
  { value: 'automation', label: '浏览器自动化', description: '使用浏览器自动完成充值' },
  { value: 'oaics', label: 'OAICS / Custom', description: '使用 OAICS / Custom 协议' },
]

export function RechargeCenter() {
  const accounts = useAccountStore((state) => state.accounts)
  const upsertRechargeJob = useAccountStore((state) => state.upsertRechargeJob)
  const enqueueRecharge = useRechargeQueueStore((state) => state.enqueue)
  const [config, setConfig] = useState<RechargeServiceConfigView | null>(null)
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL)
  const [apiKey, setApiKey] = useState('')
  const [showConfig, setShowConfig] = useState(false)
  const [overview, setOverview] = useState<RechargeOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [connecting, setConnecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [storedHistory, setStoredHistory] = useState<RechargeHistoryItem[]>([])
  const [selectedPlanKey, setSelectedPlanKey] = useState('')
  const [selectedChargeStrategy, setSelectedChargeStrategy] = useState<RechargeChargeStrategy>('oaics')
  const [autoRefund, setAutoRefund] = useState<AutoRefundPolicy | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [jobFilter, setJobFilter] = useState<'all' | 'active' | 'succeeded' | 'failed'>('all')
  const [jobPage, setJobPage] = useState(1)
  const [detail, setDetail] = useState<{ account: AccountRecord; job: PartnerRechargeJob } | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const polling = useRef(false)
  const rechargeSettings = useSettingsStore((state) => state.rechargeSettings)
  const updateRechargeSettings = useSettingsStore((state) => state.updateRechargeSettings)

  const eligibleAccounts = useMemo(() => accounts.filter((account) =>
    account.status !== 'archived' && Boolean(account.rechargeToken?.accessToken)
  ), [accounts])
  const visibleAccounts = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return keyword
      ? eligibleAccounts.filter((account) => `${account.email} ${account.displayName || ''} ${account.group || ''}`.toLowerCase().includes(keyword))
      : eligibleAccounts
  }, [eligibleAccounts, query])
  const selectedAccounts = eligibleAccounts.filter((account) => selectedIds.has(account.id))

  useEffect(() => {
    let active = true
    void window.electronAPI?.listRecentRechargeJobs?.(500).then((result) => {
      if (active && result.success && result.data) setStoredHistory(result.data)
    })
    return () => { active = false }
  }, [])
  const selectedPlan = overview?.plans.find((plan) => `${plan.plan}:${plan.region}` === selectedPlanKey) || null
  const selectedCapacity = overview?.capacity.plans.find((item) =>
    item.plan === selectedPlan?.plan && item.region === selectedPlan?.region
  )

  const loadOverview = async () => {
    if (!window.electronAPI) return
    setLoading(true)
    const result = await window.electronAPI.getRechargeOverview()
    setLoading(false)
    if (!result.success || !result.data) {
      setOverview(null)
      toast.error('充值服务连接失败', { description: result.error })
      return
    }
    setOverview(result.data)
    const firstAvailable = result.data.plans.find((plan) =>
      result.data!.capacity.plans.some((capacity) => capacity.plan === plan.plan && capacity.region === plan.region && capacity.can_submit)
    ) || result.data.plans[0]
    setSelectedPlanKey((current) => current || (firstAvailable ? `${firstAvailable.plan}:${firstAvailable.region}` : ''))
  }

  useEffect(() => {
    let active = true
    const initialize = async () => {
      if (!window.electronAPI) return
      const result = await window.electronAPI.getRechargeConfig()
      if (!active) return
      setLoading(false)
      if (!result.success || !result.data) {
        toast.error(result.error || '读取充值配置失败')
        return
      }
      setConfig(result.data)
      setBaseUrl(result.data.baseUrl)
      setShowConfig(!result.data.hasApiKey)
      if (result.data.hasApiKey) await loadOverview()
    }
    void initialize()
    return () => { active = false }
  }, [])

  useEffect(() => {
    let refreshTimer: number | undefined
    const refreshAfterQueueProgress = () => {
      if (refreshTimer) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => void loadOverview(), 1_200)
    }
    window.addEventListener('recharge-queue:overview-changed', refreshAfterQueueProgress)
    return () => {
      window.removeEventListener('recharge-queue:overview-changed', refreshAfterQueueProgress)
      if (refreshTimer) window.clearTimeout(refreshTimer)
    }
  }, [])

  useEffect(() => {
    const timer = window.setInterval(async () => {
      if (polling.current || !window.electronAPI) return
      const currentAccounts = useAccountStore.getState().accounts
      const managedJobIds = rechargeQueueManagedJobIds()
      const activeJobs = currentAccounts.flatMap((account) =>
        (account.rechargeJobs || [])
          .filter((job) => ACTIVE_STATUSES.has(job.status) && !managedJobIds.has(job.job_id))
          .map((job) => ({ account, job }))
      )
      if (!activeJobs.length) return
      polling.current = true
      let completed = false
      await Promise.all(activeJobs.slice(0, 20).map(async ({ account, job }) => {
        const result = await window.electronAPI!.getRechargeJob(job.job_id)
        if (!result.success || !result.data) return
        await useAccountStore.getState().upsertRechargeJob(account.id, result.data)
        if (result.data.status === 'succeeded') {
          completed = true
          try {
            const store = useAccountStore.getState()
            const accessToken = await store.ensureFreshAccessToken(account.id)
            const proxy = useSettingsStore.getState().importSettings.proxy
            const info = await window.electronAPI!.refreshAccountInfo(accessToken, proxy)
            if (info.success && info.data) {
              await useAccountStore.getState().updateAccountInfo(account.id, info.data)
              if (/^pro(?:\b|_|-)/i.test(String(result.data.plan || info.data.planType || ''))) {
                void useAccountStore.getState().prepareOAuthAfterRecharge(account.id)
              }
            }
          } catch {
            // The recharge job is already complete. Keep the successful job and
            // let the next manual refresh retry profile synchronization.
          }
        }
      }))
      polling.current = false
      if (completed) void loadOverview()
    }, 4_000)
    return () => window.clearInterval(timer)
  }, [])

  const saveAndConnect = async () => {
    if (!window.electronAPI) return
    setConnecting(true)
    const saved = await window.electronAPI.saveRechargeConfig({ baseUrl, apiKey: apiKey.trim() || undefined })
    if (!saved.success || !saved.data) {
      setConnecting(false)
      toast.error(saved.error || '配置保存失败')
      return
    }
    setConfig(saved.data)
    setApiKey('')
    const status = await window.electronAPI.getRechargeOverview()
    setConnecting(false)
    if (!status.success || !status.data) {
      setOverview(null)
      toast.error('配置已保存，但连接测试失败', { description: status.error })
      return
    }
    setOverview(status.data)
    setShowConfig(false)
    const firstAvailable = status.data.plans.find((plan) =>
      status.data!.capacity.plans.some((capacity) => capacity.plan === plan.plan && capacity.region === plan.region && capacity.can_submit)
    ) || status.data.plans[0]
    if (firstAvailable) setSelectedPlanKey(`${firstAvailable.plan}:${firstAvailable.region}`)
    toast.success('充值站点连接正常')
  }

  const toggleAllVisible = () => {
    const allSelected = visibleAccounts.length > 0 && visibleAccounts.every((account) => selectedIds.has(account.id))
    setSelectedIds((current) => {
      const next = new Set(current)
      for (const account of visibleAccounts) allSelected ? next.delete(account.id) : next.add(account.id)
      return next
    })
  }

  const toggleAccount = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const startRecharge = async () => {
    if (!window.electronAPI || !selectedPlan || !selectedAccounts.length) return
    if (autoRefund && !isRefundablePlan(selectedPlan.plan)) {
      toast.error('当前套餐暂不支持自动退款', { description: '请关闭自动退款，或选择 Plus / Pro 5x / Pro 20x 套餐。' })
      return
    }
    setConfirming(false)
    setSubmitting(true)
    try {
      await enqueueRecharge(selectedAccounts, selectedPlan, rechargeSettings.concurrency, selectedChargeStrategy, autoRefund)
      setSelectedIds(new Set())
      // Auto-refund is an explicit per-batch choice. Never carry consent into a future batch.
      setAutoRefund(undefined)
      toast.success(`已加入 ${selectedAccounts.length} 个充值任务`, {
        description: `${chargeStrategyLabel(selectedChargeStrategy)} · 保持 ${rechargeSettings.concurrency} 个任务并行，完成后自动补位。`,
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '创建充值批次失败')
    } finally {
      setSubmitting(false)
    }
  }

  const allJobs = useMemo(() => {
    const accountById = new Map(accounts.map((account) => [account.id, account]))
    const jobs = new Map<string, { account: AccountRecord; job: PartnerRechargeJob }>()
    storedHistory.forEach((item) => {
      const account = accountById.get(item.accountId)
      if (account) jobs.set(item.job.job_id, { account, job: item.job })
    })
    accounts.forEach((account) => (account.rechargeJobs || []).forEach((job) => {
      jobs.set(job.job_id, { account, job })
    }))
    return [...jobs.values()].sort((a, b) => Date.parse(b.job.created_at) - Date.parse(a.job.created_at))
  }, [accounts, storedHistory])

  const filteredJobs = useMemo(() => allJobs.filter(({ job }) => {
    if (jobFilter === 'active') return ACTIVE_STATUSES.has(job.status)
    if (jobFilter === 'succeeded') return job.status === 'succeeded'
    if (jobFilter === 'failed') return job.status === 'failed' || job.status === 'cancelled'
    return true
  }), [allJobs, jobFilter])
  const jobPageSize = 12
  const jobTotalPages = Math.max(1, Math.ceil(filteredJobs.length / jobPageSize))
  const visibleJobs = filteredJobs.slice((jobPage - 1) * jobPageSize, jobPage * jobPageSize)

  useEffect(() => { setJobPage(1) }, [jobFilter])
  useEffect(() => { if (jobPage > jobTotalPages) setJobPage(jobTotalPages) }, [jobPage, jobTotalPages])

  const loadJobDetail = async (account: AccountRecord, seed: PartnerRechargeJob, incremental = false) => {
    if (!window.electronAPI) return
    setDetailLoading(true)
    const currentLogs = incremental ? seed.logs || [] : []
    let logs = [...currentLogs]
    let job = seed
    let afterId = incremental ? Math.max(0, ...currentLogs.map((log) => log.id)) : 0
    try {
      for (let page = 0; page < 25; page += 1) {
        const result = await window.electronAPI.getRechargeJobDetail(job.job_id, afterId)
        if (!result.success || !result.data) throw new Error(result.error || '读取充值详情失败')
        job = { ...job, ...result.data.job }
        logs = mergeLogs(logs, result.data.logs)
        if (result.data.logs.length < 200) break
        const nextAfterId = Math.max(afterId, ...result.data.logs.map((log) => log.id))
        if (nextAfterId === afterId) break
        afterId = nextAfterId
      }
      const cached = { ...job, logs }
      setDetail({ account, job: cached })
      await upsertRechargeJob(account.id, cached)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '读取充值详情失败')
    } finally {
      setDetailLoading(false)
    }
  }

  const openJobDetail = (account: AccountRecord, job: PartnerRechargeJob) => {
    setDetail({ account, job })
    void loadJobDetail(account, job)
  }

  const totalEstimate = selectedPlan ? selectedPlan.estimated_amount_minor * selectedAccounts.length : 0
  const pool = overview?.capacity.pools[0]
  const allVisibleSelected = visibleAccounts.length > 0 && visibleAccounts.every((account) => selectedIds.has(account.id))

  return <div className="mx-auto max-w-[1320px] space-y-5 pb-12">
    <header className="flex items-end justify-between gap-6">
      <div><p className="text-[11px] font-medium text-slate-500">套餐与订单</p><h1 className="mt-1.5 text-2xl font-semibold text-slate-950">充值</h1><p className="mt-2 text-sm text-muted-foreground">选择套餐和账户，提交后可在下方查看进度。</p></div>
      <div className="flex gap-2"><button className="flex h-10 items-center gap-2 rounded-lg border border-border bg-white px-4 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50" onClick={() => void loadOverview()} disabled={loading || !config?.hasApiKey}><RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />刷新</button><button className="flex h-10 items-center gap-2 rounded-lg bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800" onClick={() => setShowConfig((value) => !value)}><Settings2 className="h-4 w-4" />站点设置</button></div>
    </header>

    {showConfig && <section className="rounded-xl border border-slate-200 bg-white p-5"><div className="flex items-start justify-between"><div className="flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-lg bg-slate-100 text-slate-600"><Server className="h-5 w-5" /></span><div><h2 className="text-sm font-semibold">充值站点</h2><p className="mt-1 text-[11px] text-muted-foreground">填写站点地址和接口密钥。</p></div></div>{config?.hasApiKey && <span className="rounded bg-emerald-50 px-2 py-1 text-[10px] font-semibold text-emerald-700">已配置</span>}</div><div className="mt-5 grid grid-cols-[1fr_360px_auto] gap-3"><label className="block"><span className="text-[10px] font-semibold text-slate-600">站点地址</span><input className="mt-2 h-10 w-full rounded-lg border border-border bg-white px-3 font-mono text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} /></label><label className="block"><span className="text-[10px] font-semibold text-slate-600">接口密钥</span><div className="relative mt-2"><KeyRound className="absolute left-3 top-3 h-4 w-4 text-slate-400" /><input className="h-10 w-full rounded-lg border border-border bg-white pl-9 pr-3 font-mono text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" type="password" value={apiKey} placeholder={config?.apiKeyMasked || '输入接口密钥'} onChange={(event) => setApiKey(event.target.value)} /></div></label><button className="mt-[26px] flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50" onClick={() => void saveAndConnect()} disabled={connecting}>{connecting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}{connecting ? '连接中' : '保存并测试'}</button></div></section>}

    <section className="grid grid-cols-4 gap-4">
      <SummaryCard icon={ShieldCheck} label="服务状态" value={overview?.ping.ok ? '已连接' : config?.hasApiKey ? '待检测' : '未配置'} sub={overview?.ping.client_code ? `客户代码 ${overview.ping.client_code}` : '配置后可读取卡池'} tone={overview?.ping.ok ? 'success' : 'warning'} />
      <SummaryCard icon={CircleDollarSign} label="卡池可用余额" value={pool ? money(pool.available_balance_minor, pool.currency) : '—'} sub={pool ? `${pool.active_cards} 张活跃卡 · 冻结 ${money(pool.frozen_minor, pool.currency)}` : '等待服务数据'} />
      <SummaryCard icon={UsersRound} label="已选账户" value={`${selectedAccounts.length} 个`} sub={`共 ${eligibleAccounts.length} 个账户可充值`} tone="primary" />
      <SummaryCard icon={BadgeDollarSign} label="预计金额" value={selectedPlan ? money(totalEstimate, selectedPlan.currency) : '—'} sub={selectedPlan ? `${selectedPlan.plan_label} · ${selectedPlan.region}` : '请选择套餐'} />
    </section>

    <RechargeQueuePanel />

    <section className="rounded-xl border border-border bg-card p-5"><div className="flex items-center justify-between"><div><h2 className="text-sm font-semibold">选择套餐</h2><p className="mt-1 text-[11px] text-muted-foreground">容量不足的套餐暂时不可选择。</p></div><span className="text-[10px] text-muted-foreground">更新于 {overview?.capacity.generated_at ? formatDate(overview.capacity.generated_at) : '—'}</span></div><div className="mt-5 grid grid-cols-3 gap-4">{overview?.plans.map((plan) => <PlanCard key={`${plan.plan}:${plan.region}`} plan={plan} capacity={overview.capacity.plans.find((item) => item.plan === plan.plan && item.region === plan.region)} selected={selectedPlanKey === `${plan.plan}:${plan.region}`} onSelect={() => setSelectedPlanKey(`${plan.plan}:${plan.region}`)} />)}{!overview && <div className="col-span-3 grid min-h-32 place-items-center rounded-lg border border-dashed border-border text-xs text-muted-foreground">{loading ? <span className="flex items-center gap-2"><LoaderCircle className="h-4 w-4 animate-spin" />正在读取套餐</span> : '请先完成站点配置'}</div>}</div></section>

    <section className="rounded-xl border border-border bg-card p-5"><div><h2 className="text-sm font-semibold">选择充值模式</h2><p className="mt-1 text-[11px] text-muted-foreground">本批次只使用一种模式，提交后会随任务持久化保存。</p></div><div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">{CHARGE_STRATEGIES.map((strategy) => <button key={strategy.value} type="button" aria-pressed={selectedChargeStrategy === strategy.value} onClick={() => setSelectedChargeStrategy(strategy.value)} className={cn('rounded-xl border p-4 text-left transition', selectedChargeStrategy === strategy.value ? 'border-blue-400 bg-blue-50 ring-2 ring-blue-100' : 'border-border bg-white hover:border-blue-200 hover:bg-slate-50')}><div className="flex items-center justify-between gap-3"><span className="text-xs font-semibold text-slate-900">{strategy.label}</span><span className={cn('grid h-5 w-5 place-items-center rounded-full border', selectedChargeStrategy === strategy.value ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 bg-white')}>{selectedChargeStrategy === strategy.value && <Check className="h-3 w-3" />}</span></div><p className="mt-2 text-[10px] leading-4 text-muted-foreground">{strategy.description}</p></button>)}</div></section>

    <section className="rounded-xl border border-border bg-card p-5">
      <AutoRefundFields value={autoRefund} onChange={setAutoRefund} />
    </section>

    <section className="overflow-hidden rounded-xl border border-border bg-card"><div className="flex items-center justify-between border-b border-border px-5 py-4"><div><h2 className="text-sm font-semibold">选择账户</h2><p className="mt-1 text-[11px] text-muted-foreground">仅显示充值资料完整且未归档的账户。</p></div><div className="flex items-center gap-2"><div className="relative"><Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" /><input className="h-9 w-64 rounded-lg border border-border bg-slate-50 pl-9 pr-3 text-xs outline-none focus:border-blue-300" placeholder="搜索邮箱、名称或分组" value={query} onChange={(event) => setQuery(event.target.value)} /></div><button className="h-9 rounded-lg border border-border bg-white px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50" onClick={toggleAllVisible}>{allVisibleSelected ? '取消全选' : `全选 ${visibleAccounts.length} 个`}</button></div></div><div className="max-h-[360px] overflow-y-auto"><table className="w-full table-fixed text-left"><thead className="sticky top-0 z-10 bg-slate-50 text-[10px] text-muted-foreground"><tr><th className="w-12 px-5 py-3"><CheckBox checked={allVisibleSelected} onClick={toggleAllVisible} /></th><th className="px-3 py-3 font-medium">账户</th><th className="w-32 px-3 py-3 font-medium">当前套餐</th><th className="w-32 px-3 py-3 font-medium">充值资料</th><th className="w-48 px-5 py-3 font-medium">最近任务</th></tr></thead><tbody className="divide-y divide-border">{visibleAccounts.map((account) => <AccountRow key={account.id} account={account} checked={selectedIds.has(account.id)} onToggle={() => toggleAccount(account.id)} />)}{!visibleAccounts.length && <tr><td colSpan={5} className="py-14 text-center text-xs text-muted-foreground">没有符合条件的账户</td></tr>}</tbody></table></div><div className="flex items-center justify-between border-t border-border bg-slate-50 px-5 py-4"><div className="text-[11px] text-slate-600">已选择 <strong className="text-blue-700">{selectedAccounts.length}</strong> 个账户{selectedCapacity && selectedAccounts.length > selectedCapacity.available_card_count && <span className="ml-3 text-amber-700">当前仅 {selectedCapacity.available_card_count} 张卡可立即使用，其余任务可能排队或失败</span>}</div><div className="flex items-center gap-3"><label className="flex h-10 items-center gap-2 rounded-lg border border-border bg-white px-3 text-[11px] text-slate-600"><span>并发</span><select aria-label="批量充值并发数" className="bg-transparent font-semibold text-slate-900 outline-none" value={rechargeSettings.concurrency} disabled={submitting} onChange={(event) => updateRechargeSettings({ concurrency: Number(event.target.value) })}>{[1, 2, 3, 4, 5, 8, 10, 15, 20].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><button className="flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-5 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40" disabled={submitting || !selectedAccounts.length || !selectedPlan || !selectedCapacity?.can_submit} onClick={() => setConfirming(true)}>{submitting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CreditCard className="h-4 w-4" />}{submitting ? '正在提交' : `确认充值 ${selectedAccounts.length || ''}`}</button></div></div></section>

    <section className="overflow-hidden rounded-xl border border-border bg-card"><div className="flex items-center justify-between border-b border-border px-5 py-4"><div><h2 className="text-sm font-semibold">充值记录</h2><p className="mt-1 text-[11px] text-muted-foreground">点击任意记录查看任务详情和完整进度日志。</p></div><div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">{([['all', '全部'], ['active', '处理中'], ['succeeded', '成功'], ['failed', '失败']] as const).map(([value, label]) => <button key={value} className={cn('rounded-md px-3 py-1.5 text-[10px] font-semibold transition', jobFilter === value ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800')} onClick={() => setJobFilter(value)}>{label}</button>)}</div></div><div><table className="w-full table-fixed text-left"><thead className="bg-slate-50 text-[10px] text-muted-foreground"><tr><th className="px-5 py-3 font-medium">账户</th><th className="w-32 px-3 py-3 font-medium">套餐</th><th className="w-40 px-3 py-3 font-medium">状态</th><th className="w-32 px-3 py-3 font-medium">金额</th><th className="w-40 px-3 py-3 font-medium">创建时间</th><th className="w-20 px-5 py-3 font-medium"></th></tr></thead><tbody className="divide-y divide-border">{visibleJobs.map(({ account, job }) => <JobRow key={`${account.id}:${job.job_id}`} account={account} job={job} onOpen={() => openJobDetail(account, job)} />)}{!visibleJobs.length && <tr><td colSpan={6} className="py-12 text-center text-xs text-muted-foreground">暂无符合条件的充值记录</td></tr>}</tbody></table></div>{filteredJobs.length > jobPageSize && <div className="flex items-center justify-between border-t border-border bg-slate-50 px-5 py-3"><span className="text-[10px] text-muted-foreground">共 {filteredJobs.length} 条 · 第 {jobPage}/{jobTotalPages} 页</span><div className="flex gap-1"><button aria-label="上一页" className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-white disabled:opacity-40" disabled={jobPage <= 1} onClick={() => setJobPage((page) => page - 1)}><ChevronLeft className="h-4 w-4" /></button><button aria-label="下一页" className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-white disabled:opacity-40" disabled={jobPage >= jobTotalPages} onClick={() => setJobPage((page) => page + 1)}><ChevronRight className="h-4 w-4" /></button></div></div>}</section>

    {confirming && selectedPlan && <ConfirmDialog count={selectedAccounts.length} plan={selectedPlan} total={totalEstimate} capacity={selectedCapacity?.available_card_count || 0} concurrency={rechargeSettings.concurrency} chargeStrategy={selectedChargeStrategy} autoRefund={autoRefund} onCancel={() => setConfirming(false)} onConfirm={() => void startRecharge()} />}
    {detail && <JobDetailDialog account={detail.account} job={detail.job} loading={detailLoading} onClose={() => setDetail(null)} onRefresh={() => void loadJobDetail(detail.account, detail.job, true)} />}
  </div>
}

function RechargeQueuePanel() {
  const batches = useRechargeQueueStore((state) => state.batches)
  const selectedBatchId = useRechargeQueueStore((state) => state.selectedBatchId)
  const selectBatch = useRechargeQueueStore((state) => state.selectBatch)
  const pauseBatch = useRechargeQueueStore((state) => state.pauseBatch)
  const resumeBatch = useRechargeQueueStore((state) => state.resumeBatch)
  const updateConcurrency = useRechargeQueueStore((state) => state.updateBatchConcurrency)
  const cancelWaiting = useRechargeQueueStore((state) => state.cancelWaiting)
  const retryFailed = useRechargeQueueStore((state) => state.retryFailed)
  const clearFinished = useRechargeQueueStore((state) => state.clearFinished)
  const [filter, setFilter] = useState<'all' | 'active' | 'queued' | 'succeeded' | 'failed'>('all')
  const [page, setPage] = useState(1)
  const batch = batches.find((value) => value.id === selectedBatchId) || batches[0]
  const stats = batch ? rechargeBatchStats(batch) : null
  const filtered = useMemo(() => (batch?.items || []).filter((item) => {
    if (filter === 'active') return item.status === 'preparing' || item.status === 'submitting' || item.status === 'running'
    if (filter === 'queued') return item.status === 'queued' || item.status === 'waiting_capacity' || item.status === 'waiting_server_slot'
    if (filter === 'succeeded') return item.status === 'succeeded'
    if (filter === 'failed') return item.status === 'failed' || item.status === 'needs_attention' || item.status === 'cancelled'
    return true
  }), [batch, filter])
  const pageSize = 15
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const visible = filtered.slice((page - 1) * pageSize, page * pageSize)

  useEffect(() => setPage(1), [batch?.id, filter])
  useEffect(() => { if (page > totalPages) setPage(totalPages) }, [page, totalPages])

  if (!batch || !stats) {
    return <section className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-8"><div className="flex items-center justify-between"><div><h2 className="text-sm font-semibold text-slate-900">自动充值队列</h2><p className="mt-1 text-[11px] text-muted-foreground">选择套餐和账户后，任务会按照并发数自动排队执行。</p></div><span className="rounded-lg bg-slate-100 px-3 py-2 text-[10px] font-semibold text-slate-500">等待创建批次</span></div></section>
  }

  const isPaused = batch.status === 'paused'
  const terminal = batch.status === 'completed' || batch.status === 'cancelled'
  const retryableFailureCount = batch.items.filter((item) => item.status === 'failed' && item.retryable === true).length
  return <section className="overflow-hidden rounded-xl border border-blue-200 bg-white shadow-sm"><div className="border-b border-blue-100 bg-gradient-to-r from-blue-50 to-white px-5 py-4"><div className="flex items-start justify-between gap-5"><div className="flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-lg bg-blue-600 text-white"><Play className="h-4 w-4" /></span><div><div className="flex items-center gap-2"><h2 className="text-sm font-semibold text-slate-950">自动充值队列</h2><span className={cn('rounded px-2 py-1 text-[9px] font-semibold', terminal ? 'bg-emerald-100 text-emerald-700' : isPaused ? 'bg-amber-100 text-amber-700' : 'bg-blue-100 text-blue-700')}>{batchStatusLabel(batch.status)}</span></div><p className="mt-1 text-[11px] text-muted-foreground">{batch.planLabel} · {batch.region} 区 · 创建于 {formatDate(batch.createdAt)}</p></div></div><div className="flex items-center gap-2">{batches.length > 1 && <select aria-label="选择充值批次" className="h-9 max-w-56 rounded-lg border border-border bg-white px-3 text-[10px] outline-none" value={batch.id} onChange={(event) => selectBatch(event.target.value)}>{batches.map((value) => <option key={value.id} value={value.id}>{formatDate(value.createdAt)} · {value.planLabel} · {value.items.length} 个</option>)}</select>}<label className="flex h-9 items-center gap-2 rounded-lg border border-border bg-white px-3 text-[10px] text-slate-600"><span>并发</span><select aria-label="当前批次并发数" className="bg-transparent font-semibold text-slate-900 outline-none" value={batch.concurrency} disabled={terminal} onChange={(event) => updateConcurrency(batch.id, Number(event.target.value))}>{[1, 2, 3, 4, 5, 8, 10, 15, 20].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>{!terminal && (isPaused ? <button className="flex h-9 items-center gap-2 rounded-lg bg-blue-600 px-3 text-[10px] font-semibold text-white hover:bg-blue-700" onClick={() => resumeBatch(batch.id)}><Play className="h-3.5 w-3.5" />处理后继续</button> : <button className="flex h-9 items-center gap-2 rounded-lg border border-border bg-white px-3 text-[10px] font-semibold text-slate-600 hover:bg-slate-50" onClick={() => pauseBatch(batch.id)}><Pause className="h-3.5 w-3.5" />暂停补位</button>)}</div></div><div className="mt-5"><div className="mb-2 flex items-end justify-between"><div><span className="text-2xl font-semibold tabular-nums text-slate-950">{stats.progress}%</span><span className="ml-2 text-[11px] text-muted-foreground">整体进度</span></div><p className="text-[10px] text-muted-foreground">已完成 {stats.completed}/{stats.total} · 剩余 {stats.total - stats.completed} 个</p></div><div className="h-2.5 overflow-hidden rounded-full bg-blue-100"><div className="h-full rounded-full bg-blue-600 transition-all duration-500" style={{ width: `${stats.progress}%` }} /></div></div></div><div className="grid grid-cols-5 divide-x divide-border border-b border-border"><QueueMetric label="等待" value={stats.queued} tone="slate" /><QueueMetric label="正在执行" value={stats.active} tone="blue" sub={`上限 ${batch.concurrency}`} /><QueueMetric label="成功" value={stats.succeeded} tone="emerald" /><QueueMetric label="需处理" value={stats.failed} tone="rose" /><QueueMetric label="已取消" value={stats.cancelled} tone="amber" /></div><QueueProblemNotice batch={batch} /><div className="flex items-center justify-between border-b border-border px-5 py-3"><div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">{([['all', '全部'], ['active', '执行中'], ['queued', '等待'], ['succeeded', '成功'], ['failed', '异常']] as const).map(([value, label]) => <button key={value} className={cn('rounded-md px-3 py-1.5 text-[10px] font-semibold', filter === value ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500')} onClick={() => setFilter(value)}>{label}</button>)}</div><div className="flex items-center gap-2">{retryableFailureCount > 0 && <button className="flex h-8 items-center gap-1.5 rounded-lg border border-border px-3 text-[10px] font-semibold text-slate-600 hover:bg-slate-50" onClick={() => retryFailed(batch.id)}><RotateCcw className="h-3.5 w-3.5" />重试可恢复任务 ({retryableFailureCount})</button>}{stats.queued > 0 && <button className="h-8 rounded-lg border border-rose-200 px-3 text-[10px] font-semibold text-rose-600 hover:bg-rose-50" onClick={() => cancelWaiting(batch.id)}>取消等待任务</button>}{batches.some((value) => value.status === 'completed' || value.status === 'cancelled') && <button className="h-8 rounded-lg px-3 text-[10px] font-semibold text-slate-500 hover:bg-slate-100" onClick={() => void clearFinished()}>清理已完成批次</button>}</div></div><div className="max-h-[480px] overflow-y-auto"><table className="w-full table-fixed text-left"><thead className="sticky top-0 z-10 bg-slate-50 text-[10px] text-muted-foreground"><tr><th className="w-16 px-5 py-3 font-medium">序号</th><th className="px-3 py-3 font-medium">账户</th><th className="w-72 px-3 py-3 font-medium">当前阶段与原因</th><th className="w-52 px-3 py-3 font-medium">任务进度</th><th className="w-36 px-5 py-3 font-medium">更新时间</th></tr></thead><tbody className="divide-y divide-border">{visible.map((item) => <QueueItemRow key={item.id} item={item} />)}{!visible.length && <tr><td colSpan={5} className="py-12 text-center text-xs text-muted-foreground">当前筛选下没有任务</td></tr>}</tbody></table></div>{filtered.length > pageSize && <div className="flex items-center justify-between border-t border-border bg-slate-50 px-5 py-3"><span className="text-[10px] text-muted-foreground">共 {filtered.length} 个任务 · 第 {page}/{totalPages} 页</span><div className="flex gap-1"><button aria-label="队列上一页" className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-white disabled:opacity-40" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}><ChevronLeft className="h-4 w-4" /></button><button aria-label="队列下一页" className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-white disabled:opacity-40" disabled={page >= totalPages} onClick={() => setPage((value) => value + 1)}><ChevronRight className="h-4 w-4" /></button></div></div>}</section>
}

function QueueMetric({ label, value, tone, sub }: { label: string; value: number; tone: 'slate' | 'blue' | 'emerald' | 'rose' | 'amber'; sub?: string }) {
  return <div className="px-5 py-4"><p className="text-[10px] text-muted-foreground">{label}</p><div className="mt-1 flex items-baseline gap-2"><p className={cn('text-xl font-semibold tabular-nums text-slate-800', tone === 'blue' && 'text-blue-700', tone === 'emerald' && 'text-emerald-700', tone === 'rose' && 'text-rose-700', tone === 'amber' && 'text-amber-700')}>{value}</p>{sub && <span className="text-[9px] text-muted-foreground">{sub}</span>}</div></div>
}

function QueueProblemNotice({ batch }: { batch: RechargeBatch }) {
  const problems = batch.items.filter((item) => item.errorCode || (item.error && (item.status === 'failed' || item.status === 'needs_attention')))
  const groups = new Map<string, { count: number; message: string; suggestion?: string }>()
  problems.forEach((item) => {
    const key = item.errorCode || item.error || 'unknown_error'
    const current = groups.get(key)
    groups.set(key, {
      count: (current?.count || 0) + 1,
      message: item.error || current?.message || '充值任务需要处理',
      suggestion: item.suggestion || current?.suggestion,
    })
  })
  const dominant = [...groups.entries()].sort((left, right) => right[1].count - left[1].count)[0]
  if (!batch.pauseReason && !dominant) return null
  const [code, problem] = dominant || ['', { count: 0, message: batch.pauseReason || '' }]
  return <div className={cn('mx-5 my-3 flex gap-3 rounded-lg border px-4 py-3', batch.status === 'paused' ? 'border-amber-200 bg-amber-50' : 'border-rose-100 bg-rose-50/70')}><AlertTriangle className={cn('mt-0.5 h-4 w-4 shrink-0', batch.status === 'paused' ? 'text-amber-600' : 'text-rose-600')} /><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="text-[11px] font-semibold text-slate-800">{batch.status === 'paused' ? '批次已自动暂停' : `${problem.count} 个任务遇到相同问题`}</p>{code && <span className="rounded bg-white/80 px-1.5 py-0.5 font-mono text-[9px] text-slate-600">{code}</span>}</div><p className="mt-1 text-[10px] leading-5 text-slate-700">{batch.pauseReason || problem.message}</p>{problem.suggestion && !batch.pauseReason && <p className="text-[10px] leading-5 text-slate-500">处理建议：{problem.suggestion}</p>}</div></div>
}

function QueueItemRow({ item }: { item: RechargeQueueItem }) {
  const hasProblem = item.status === 'failed' || item.status === 'needs_attention'
  return <tr className="text-xs hover:bg-slate-50/70"><td className="px-5 py-3 text-[10px] tabular-nums text-muted-foreground">{String(item.sortOrder + 1).padStart(3, '0')}</td><td className="px-3 py-3"><p className="truncate font-medium text-slate-800">{item.email}</p><p className="mt-1 truncate text-[9px] text-muted-foreground">{item.attempts > 1 ? `已尝试 ${item.attempts} 次` : item.externalOrderId}</p></td><td className="px-3 py-3"><QueueItemStatus item={item} /><div className="mt-1 flex items-start gap-1.5">{item.errorCode && <span className={cn('shrink-0 rounded px-1.5 py-0.5 font-mono text-[8px]', hasProblem ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-700')}>{item.errorCode}</span>}<p className={cn('line-clamp-2 text-[9px] leading-4 text-muted-foreground', hasProblem && 'text-rose-600')} title={[item.error, item.suggestion].filter(Boolean).join('\n')}>{item.error || item.stage}</p></div>{item.suggestion && <p className="mt-1 line-clamp-2 text-[9px] leading-4 text-slate-500" title={item.suggestion}>建议：{item.suggestion}</p>}</td><td className="px-3 py-3"><div className="flex items-center justify-between text-[9px]"><span className="font-medium text-slate-600">{queueItemStatusLabel(item.status)}</span><span className="tabular-nums text-muted-foreground">{item.progressPercent}%</span></div><div className="mt-2 h-1.5 overflow-hidden rounded-full bg-slate-100"><div className={cn('h-full rounded-full transition-all duration-500', item.status === 'succeeded' ? 'bg-emerald-500' : hasProblem ? 'bg-rose-500' : item.status === 'cancelled' ? 'bg-slate-300' : item.status === 'waiting_capacity' || item.status === 'waiting_server_slot' ? 'bg-amber-500' : 'bg-blue-500')} style={{ width: `${item.progressPercent}%` }} /></div></td><td className="px-5 py-3 text-[9px] text-muted-foreground">{formatDate(item.updatedAt)}</td></tr>
}

function QueueItemStatus({ item }: { item: RechargeQueueItem }) {
  if (item.status === 'succeeded') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" />已完成</span>
  if (item.status === 'failed') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-rose-700"><XCircle className="h-3.5 w-3.5" />执行失败</span>
  if (item.status === 'needs_attention') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-rose-700"><AlertTriangle className="h-3.5 w-3.5" />需要处理</span>
  if (item.status === 'cancelled') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-500"><X className="h-3.5 w-3.5" />已取消</span>
  if (item.status === 'waiting_capacity') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-amber-700"><Clock3 className="h-3.5 w-3.5" />等待卡池容量</span>
  if (item.status === 'waiting_server_slot') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-amber-700"><Clock3 className="h-3.5 w-3.5" />等待服务端名额</span>
  if (item.status === 'queued') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-600"><Clock3 className="h-3.5 w-3.5" />等待中</span>
  return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-blue-700"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />正在执行</span>
}

function batchStatusLabel(status: RechargeBatch['status']) {
  if (status === 'completed') return '批次已完成'
  if (status === 'cancelled') return '批次已取消'
  if (status === 'paused') return '已暂停补位'
  if (status === 'queued') return '等待启动'
  return '自动执行中'
}

function queueItemStatusLabel(status: RechargeQueueItem['status']) {
  if (status === 'queued') return '等待'
  if (status === 'waiting_capacity') return '等待卡池'
  if (status === 'waiting_server_slot') return '等待服务端'
  if (status === 'preparing') return '准备资料'
  if (status === 'submitting') return '提交任务'
  if (status === 'running') return '充值处理中'
  if (status === 'succeeded') return '成功'
  if (status === 'failed') return '失败'
  if (status === 'needs_attention') return '需处理'
  return '已取消'
}

function SummaryCard({ icon: Icon, label, value, sub, tone = 'default' }: { icon: typeof ShieldCheck; label: string; value: string; sub: string; tone?: 'default' | 'primary' | 'success' | 'warning' }) {
  return <div className="rounded-xl border border-border bg-card p-5"><div className="flex items-start justify-between"><div className={cn('grid h-9 w-9 place-items-center rounded-lg bg-slate-100 text-slate-600', tone === 'primary' && 'bg-blue-50 text-blue-600', tone === 'success' && 'bg-emerald-50 text-emerald-600', tone === 'warning' && 'bg-amber-50 text-amber-700')}><Icon className="h-[18px] w-[18px]" /></div>{tone === 'success' && <span className="rounded bg-emerald-50 px-2 py-1 text-[9px] font-semibold text-emerald-700">正常</span>}</div><p className="mt-4 text-[10px] font-medium text-muted-foreground">{label}</p><p className="mt-1 text-xl font-semibold text-slate-900">{value}</p><p className="mt-2 truncate text-[10px] text-muted-foreground">{sub}</p></div>
}

function PlanCard({ plan, capacity, selected, onSelect }: { plan: PartnerPlan; capacity?: RechargeOverview['capacity']['plans'][number]; selected: boolean; onSelect: () => void }) {
  const enabled = Boolean(capacity?.can_submit)
  return <button className={cn('relative rounded-xl border p-4 text-left transition-colors', selected && enabled ? 'border-blue-400 bg-blue-50' : enabled ? 'border-border bg-white hover:border-blue-200' : 'cursor-not-allowed border-border bg-slate-50 opacity-60')} onClick={onSelect} disabled={!enabled}><div className="flex items-start justify-between"><span className="grid h-9 w-9 place-items-center rounded-lg bg-slate-100 text-blue-600"><WalletCards className="h-[18px] w-[18px]" /></span>{selected && enabled ? <span className="grid h-6 w-6 place-items-center rounded-full bg-blue-600 text-white"><Check className="h-3.5 w-3.5" /></span> : <span className={cn('rounded px-2 py-1 text-[9px] font-semibold', enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-200 text-slate-500')}>{enabled ? '可充值' : '容量不足'}</span>}</div><p className="mt-4 text-sm font-semibold">{plan.plan_label}</p><p className="mt-1 text-[10px] text-muted-foreground">{plan.region} 区 · {plan.local_currency} {plan.local_amount.toLocaleString()}</p><div className="mt-4 flex items-end justify-between"><div><p className="text-lg font-semibold">{money(plan.estimated_amount_minor, plan.currency)}</p><p className="mt-1 text-[9px] text-muted-foreground">单账户预估</p></div><p className="text-right text-[10px] text-muted-foreground">可用卡<br/><strong className="text-slate-700">{capacity?.available_card_count ?? 0} 张</strong></p></div></button>
}

function AccountRow({ account, checked, onToggle }: { account: AccountRecord; checked: boolean; onToggle: () => void }) {
  const latest = account.rechargeJobs?.[0]
  return <tr className={cn('text-xs transition hover:bg-slate-50/70', checked && 'bg-blue-50/50')}><td className="px-5 py-3"><CheckBox checked={checked} onClick={onToggle} /></td><td className="px-3 py-3"><p className="truncate font-medium text-slate-800">{account.email}</p><p className="mt-1 truncate text-[10px] text-muted-foreground">{account.group || '未分组'}{account.displayName ? ` · ${account.displayName}` : ''}</p></td><td className="px-3 py-3"><span className="rounded bg-blue-50 px-2 py-1 text-[10px] font-semibold uppercase text-blue-700">{account.accountInfo?.planType || '待识别'}</span></td><td className="px-3 py-3"><span className="flex items-center gap-1.5 text-[10px] font-medium text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" />已准备</span></td><td className="px-5 py-3">{latest ? <JobStatus job={latest} /> : <span className="text-[10px] text-muted-foreground">暂无记录</span>}</td></tr>
}

function CheckBox({ checked, onClick }: { checked: boolean; onClick: () => void }) {
  return <button aria-label={checked ? '取消选择' : '选择'} className={cn('grid h-5 w-5 place-items-center rounded border transition', checked ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 bg-white hover:border-blue-400')} onClick={onClick}>{checked && <Check className="h-3.5 w-3.5" />}</button>
}

function JobRow({ account, job, onOpen }: { account: AccountRecord; job: PartnerRechargeJob; onOpen: () => void }) {
  return <tr className="cursor-pointer text-xs hover:bg-slate-50/70" onClick={onOpen}><td className="px-5 py-3"><p className="truncate font-medium text-slate-800">{account.email}</p><p className="mt-1 truncate text-[9px] text-muted-foreground">订单 {job.external_order_id}</p></td><td className="px-3 py-3"><span className="font-medium text-slate-700">{planLabel(job.plan)}</span><p className="mt-1 text-[9px] text-muted-foreground">{job.region} 区</p></td><td className="px-3 py-3"><JobStatus job={job} />{job.fail_reason && <p className="mt-1 max-w-[180px] truncate text-[9px] text-rose-600" title={job.fail_reason}>{job.fail_reason}</p>}{ACTIVE_STATUSES.has(job.status) && job.stage && <p className="mt-1 max-w-[180px] truncate text-[9px] text-muted-foreground">{job.stage}</p>}</td><td className="px-3 py-3">{money(job.actual_amount_minor ?? job.estimated_amount_minor, job.currency)}</td><td className="px-3 py-3 text-[10px] text-muted-foreground">{formatDate(job.created_at)}</td><td className="px-5 py-3"><button className="flex items-center gap-1 text-[10px] font-semibold text-blue-600 hover:text-blue-800" onClick={(event) => { event.stopPropagation(); onOpen() }}>详情<ChevronRight className="h-3.5 w-3.5" /></button></td></tr>
}

function JobStatus({ job }: { job: PartnerRechargeJob }) {
  if (job.status === 'succeeded') return <span className="flex items-center gap-1.5 text-[10px] font-semibold text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" />充值成功</span>
  if (job.status === 'failed' || job.status === 'cancelled') return <span className="group relative flex items-center gap-1.5 text-[10px] font-semibold text-rose-700" title={job.fail_reason || ''}><XCircle className="h-3.5 w-3.5" />{job.status === 'cancelled' ? '已取消' : '充值失败'}</span>
  return <div className="min-w-0"><span className="flex items-center gap-1.5 text-[10px] font-semibold text-blue-700"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />处理中 {job.progress_percent}%</span><div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-blue-100"><div className="h-full rounded-full bg-blue-500 transition-all" style={{ width: `${Math.max(4, job.progress_percent)}%` }} /></div></div>
}

function ConfirmDialog({ count, plan, total, capacity, concurrency, chargeStrategy, autoRefund, onCancel, onConfirm }: { count: number; plan: PartnerPlan; total: number; capacity: number; concurrency: number; chargeStrategy: RechargeChargeStrategy; autoRefund?: AutoRefundPolicy; onCancel: () => void; onConfirm: () => void }) {
  const refundEnabled = Boolean(autoRefund)
  const refundPlanSupported = isRefundablePlan(plan.plan)
  const refundReady = !refundEnabled || (refundPlanSupported && autoRefund!.delayHours >= 0.25 && autoRefund!.delayHours <= 720 && autoRefund!.acknowledgeMigration && autoRefund!.acknowledgeWebSubscription)
  const refundSummary = refundEnabled ? `充值成功 ${autoRefund!.delayHours} 小时后` : '关闭'
  return <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/35 p-6"><div className="w-full max-w-md overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl"><div className="flex items-start justify-between p-6"><div className="flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-lg bg-blue-50 text-blue-600"><CreditCard className="h-5 w-5" /></span><div><h3 className="text-base font-semibold">确认批量充值</h3><p className="mt-1 text-[11px] text-muted-foreground">提交后进入充值队列</p></div></div><button className="grid h-8 w-8 place-items-center rounded-lg text-slate-400 hover:bg-secondary" onClick={onCancel}><X className="h-4 w-4" /></button></div><div className="mx-6 rounded-lg bg-slate-50 p-4"><SummaryLine label="充值账户" value={`${count} 个`} /><SummaryLine label="选择套餐" value={`${plan.plan_label} · ${plan.region}`} /><SummaryLine label="充值模式" value={chargeStrategyLabel(chargeStrategy)} /><SummaryLine label="同时提交" value={`${concurrency} 个任务`} /><SummaryLine label="自动退款" value={refundSummary} /><SummaryLine label="预计总额" value={money(total, plan.currency)} strong /></div>{refundEnabled && <div className="mx-6 mt-4 flex gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3 text-[10px] leading-5 text-blue-800"><Clock3 className="mt-0.5 h-4 w-4 shrink-0" /><span>仅充值成功且账号存在订阅时创建退款计划。应用退出期间由本地服务按到期时间恢复处理。</span></div>}{refundEnabled && !refundPlanSupported && <div className="mx-6 mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-[10px] leading-5 text-rose-700">当前套餐暂不支持自动退款，请返回关闭该选项后再提交。</div>}{count > capacity && <div className="mx-6 mt-4 flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-[10px] leading-5 text-amber-800"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />当前仅 {capacity} 张卡可立即使用，超出部分可能排队或失败。</div>}<div className="mt-6 flex justify-end gap-2 border-t border-border bg-slate-50 px-6 py-4"><button className="h-10 rounded-lg px-4 text-xs font-semibold text-slate-600 hover:bg-slate-200" onClick={onCancel}>返回</button><button className="h-10 rounded-lg bg-blue-600 px-5 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40" disabled={!refundReady} onClick={onConfirm}>确认提交</button></div></div></div>
}

function JobDetailDialog({ account, job, loading, onClose, onRefresh }: { account: AccountRecord; job: PartnerRechargeJob; loading: boolean; onClose: () => void; onRefresh: () => void }) {
  const logs = job.logs || []
  return <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/35" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><aside className="flex h-full w-full max-w-[620px] flex-col bg-white shadow-2xl"><header className="flex items-start justify-between border-b border-border px-6 py-5"><div><div className="flex items-center gap-3"><h3 className="text-lg font-semibold text-slate-950">充值详情</h3><JobStatus job={job} /></div><p className="mt-2 text-xs text-muted-foreground">{account.email} · {planLabel(job.plan)} · {job.region} 区</p></div><div className="flex gap-2"><button className="flex h-9 items-center gap-2 rounded-lg border border-border px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50" disabled={loading} onClick={onRefresh}><RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />更新</button><button aria-label="关闭" className="grid h-9 w-9 place-items-center rounded-lg text-slate-400 hover:bg-slate-100" onClick={onClose}><X className="h-4 w-4" /></button></div></header><div className="min-h-0 flex-1 overflow-y-auto p-6"><section className="grid grid-cols-2 gap-3"><DetailMetric label="任务状态" value={statusLabel(job.status)} /><DetailMetric label="处理进度" value={`${job.progress_percent}%`} /><DetailMetric label="套餐规格" value={`${planLabel(job.plan)} · ${job.region}`} /><DetailMetric label="实际金额" value={money(job.actual_amount_minor ?? job.estimated_amount_minor, job.currency)} /><DetailMetric label="创建时间" value={formatDate(job.created_at)} /><DetailMetric label="完成时间" value={job.finished_at ? formatDate(job.finished_at) : '尚未完成'} /></section>{job.fail_reason && <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 p-4"><p className="text-xs font-semibold text-rose-800">充值未完成</p><p className="mt-2 text-[11px] leading-5 text-rose-700">{job.fail_reason}</p>{job.fail_code && <p className="mt-2 text-[10px] text-rose-500">错误代码：{job.fail_code}</p>}</div>}<section className="mt-6"><div className="flex items-center justify-between"><div><h4 className="text-sm font-semibold text-slate-900">处理日志</h4><p className="mt-1 text-[11px] text-muted-foreground">已保存到本机，共 {logs.length} 条</p></div>{loading && <span className="flex items-center gap-2 text-[10px] text-blue-600"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />正在同步</span>}</div>{logs.length ? <div className="relative mt-5 space-y-0 before:absolute before:bottom-4 before:left-[7px] before:top-4 before:w-px before:bg-slate-200">{logs.map((log) => <LogRow key={log.id} log={log} />)}</div> : <div className="mt-4 grid min-h-32 place-items-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">{loading ? '正在读取任务日志…' : '服务暂未返回进度日志'}</div>}</section></div><footer className="border-t border-border bg-slate-50 px-6 py-4"><div className="flex items-center justify-between text-[10px] text-muted-foreground"><span>订单号：{job.external_order_id}</span><span>任务资料已持久化保存</span></div></footer></aside></div>
}

function DetailMetric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-xl border border-border bg-slate-50 p-4"><p className="text-[10px] text-muted-foreground">{label}</p><p className="mt-1.5 truncate text-xs font-semibold text-slate-800" title={value}>{value}</p></div>
}

function LogRow({ log }: { log: PartnerRechargeLog }) {
  const tone = /error|failed/i.test(log.level) ? 'bg-rose-500' : /warn/i.test(log.level) ? 'bg-amber-500' : 'bg-blue-500'
  return <div className="relative flex gap-4 pb-5"><span className={cn('relative z-10 mt-1.5 h-[15px] w-[15px] shrink-0 rounded-full border-[4px] border-white', tone)} /><div className="min-w-0 flex-1"><div className="flex items-center justify-between gap-3"><p className="text-[11px] font-semibold text-slate-700">{log.stage || '任务处理'}</p><time className="shrink-0 text-[9px] text-muted-foreground">{formatDate(log.created_at)}</time></div><p className="mt-1 text-[11px] leading-5 text-slate-600">{log.message}</p></div></div>
}

function SummaryLine({ label, value, strong }: { label: string; value: string; strong?: boolean }) { return <div className="flex items-center justify-between py-2 text-xs"><span className="text-muted-foreground">{label}</span><span className={cn('font-medium text-slate-800', strong && 'text-base font-semibold text-blue-700')}>{value}</span></div> }
function money(minor: number, currency: string) { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: currency || 'USD' }).format((Number(minor) || 0) / 100) }

function chargeStrategyLabel(strategy: RechargeChargeStrategy | undefined) {
  return CHARGE_STRATEGIES.find((item) => item.value === strategy)?.label || 'OAICS / Custom'
}

function planLabel(plan: string) {
  const labels: Record<string, string> = {
    plus: 'ChatGPT Plus',
    pro_x5: 'ChatGPT Pro 5x',
    pro_x20: 'ChatGPT Pro 20x',
    pro_x5_upgrade: 'Plus 升级 Pro 5x',
    pro_x20_upgrade: 'Plus 升级 Pro 20x',
    pro_x5_to_x20_upgrade: 'Pro 5x 升级 20x',
  }
  return labels[plan] || plan
}

function isRefundablePlan(plan: string | undefined): plan is 'plus' | 'pro_x5' | 'pro_x20' {
  return plan === 'plus' || plan === 'pro_x5' || plan === 'pro_x20'
}

function statusLabel(status: string) {
  if (status === 'succeeded') return '充值成功'
  if (status === 'failed') return '充值失败'
  if (status === 'cancelled') return '已取消'
  if (status === 'queued') return '等待处理'
  if (status === 'claimed') return '已接单'
  if (status === 'running') return '处理中'
  return status || '未知'
}

function mergeLogs(current: PartnerRechargeLog[], incoming: PartnerRechargeLog[]) {
  const logs = new Map(current.map((log) => [log.id, log]))
  incoming.forEach((log) => logs.set(log.id, log))
  return [...logs.values()].sort((left, right) => left.id - right.id)
}

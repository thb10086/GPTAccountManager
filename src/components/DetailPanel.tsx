import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  BadgeCheck,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  CloudDownload,
  Code2,
  Copy,
  CreditCard,
  Database,
  Eye,
  EyeOff,
  ExternalLink,
  FileJson2,
  Folder,
  Globe2,
  KeyRound,
  LoaderCircle,
  Link2,
  Mail,
  MessageSquareText,
  Pencil,
  RefreshCw,
  ShieldCheck,
  UserRound,
  UsersRound,
  Undo2,
} from 'lucide-react'
import { useAccountStore } from '../stores/account'
import { useSettingsStore } from '../stores/settings'
import type { AccountRecord, PaymentLinkPlan } from '../types'
import { cn, formatDate, formatRelativeTime, maskSecret } from '../lib/utils'
import { autoConvert, convertFromAccountRecord, batchConvertToSub2api, type ConversionResult, type ExportFormat } from '../lib/credential-converter'
import { ArchiveAccountDialog } from './ArchiveAccountDialog'

const CredentialConverter = lazy(() => import('./CredentialConverter').then((module) => ({ default: module.CredentialConverter })))
const RefundCenter = lazy(() => import('./RefundCenter').then((module) => ({ default: module.RefundCenter })))

type Tab = 'overview' | 'payment' | 'token' | 'credentials' | 'export' | 'cache' | 'refund'

const tabs: { id: Tab; label: string; icon: typeof UserRound }[] = [
  { id: 'overview', label: '概览', icon: UserRound },
  { id: 'payment', label: '支付链接', icon: CreditCard },
  { id: 'refund', label: '退款与记录', icon: Undo2 },
  { id: 'token', label: '充值资料', icon: FileJson2 },
  { id: 'credentials', label: '登录凭证', icon: KeyRound },
  { id: 'export', label: '导出与转换', icon: ArrowDownToLine },
  { id: 'cache', label: '账户数据', icon: Database },
]

const PAYMENT_LINK_PLANS: Array<{ id: PaymentLinkPlan; label: string; price: string; description: string }> = [
  { id: 'plus', label: 'ChatGPT Plus', price: '基础月付', description: '适合日常使用' },
  { id: 'pro_x5', label: 'ChatGPT Pro 5x', price: '5 倍额度', description: '适合高频使用' },
  { id: 'pro_x20', label: 'ChatGPT Pro 20x', price: '20 倍额度', description: '适合重度使用' },
]

export function DetailPanel() {
  const [activeTab, setActiveTab] = useState<Tab>('overview')
  const [busyByAccount, setBusyByAccount] = useState<Record<string, 'browser' | 'refresh'>>({})
  const [showEdit, setShowEdit] = useState(false)
  const [showArchive, setShowArchive] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const accounts = useAccountStore((state) => state.accounts)
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const refreshAccount = useAccountStore((state) => state.refreshAccount)
  const archiveAccount = useAccountStore((state) => state.archiveAccount)
  const restoreAccount = useAccountStore((state) => state.restoreAccount)
  const account = accounts.find((item) => item.id === selectedAccountId)
  const groups = useMemo(() => [...new Set(accounts.map((item) => item.group?.trim()).filter(Boolean) as string[])].sort(), [accounts])

  if (!account) return <WelcomeState />

  const handleOpenBrowser = async () => {
    if (account.status === 'archived') {
      toast.error('请先恢复归档账户，再打开登录浏览器')
      return
    }
    const targetId = account.id
    const targetEmail = account.email
    const cookie = account.credentials?.refreshCookie
    if (!cookie || !window.electronAPI) {
      toast.error('当前账户没有可用的 Session Cookie')
      return
    }
    setBusyByAccount((state) => ({ ...state, [targetId]: 'browser' }))
    try {
      const proxy = useSettingsStore.getState().importSettings.proxy
      const result = await window.electronAPI.openChatGPTBrowser(targetId, cookie, proxy)
      if (result.success) toast.success(`${targetEmail} 已打开独立登录窗口`)
      else toast.error(result.error || '浏览器打开失败')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '浏览器打开失败')
    } finally {
      setBusyByAccount((state) => {
        const next = { ...state }
        delete next[targetId]
        return next
      })
    }
  }

  const handleRefresh = async () => {
    if (account.status === 'archived') {
      toast.error('请先恢复归档账户，再重新获取信息')
      return
    }
    const targetId = account.id
    const targetEmail = account.email
    setBusyByAccount((state) => ({ ...state, [targetId]: 'refresh' }))
    try {
      const success = await refreshAccount(targetId)
      if (success) toast.success(`${targetEmail} 的凭证和信息已更新`)
      else {
        const latest = useAccountStore.getState().accounts.find((item) => item.id === targetId)
        toast.error(`${targetEmail} 刷新失败`, {
          description: latest?.error || '请查看账户状态中的详细原因',
          duration: 8000,
        })
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `${targetEmail} 刷新失败`)
    } finally {
      setBusyByAccount((state) => {
        const next = { ...state }
        delete next[targetId]
        return next
      })
    }
  }

  const copyRechargeToken = async () => {
    if (!account.rechargeToken) return
    await copyText(JSON.stringify(account.rechargeToken, null, 2), '充值 Token 已复制')
    setActiveTab('token')
  }

  const handleArchiveToggle = async () => {
    const targetId = account.id
    const targetEmail = account.email
    const restoring = account.status === 'archived'
    if (!restoring) {
      setShowArchive(true)
      return
    }
    setArchiving(true)
    try {
      const changed = await restoreAccount(targetId)
      if (!changed) throw new Error('恢复归档账户失败')
      toast.success(`${targetEmail} 已恢复到活跃列表`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '账户状态更新失败')
    } finally {
      setArchiving(false)
    }
  }

  const confirmArchive = async (metadata: { group?: string; note?: string }) => {
    const targetId = account.id
    const targetEmail = account.email
    setArchiving(true)
    try {
      const changed = await archiveAccount(targetId, metadata)
      if (!changed) throw new Error('归档账户失败')
      toast.success(`${targetEmail} 已归档，分类与备注已保存`)
      setShowArchive(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '账户状态更新失败')
    } finally {
      setArchiving(false)
    }
  }

  const isArchived = account.status === 'archived'

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="border-b border-border/80 bg-card px-5 pb-0 pt-5 xl:px-7">
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-white p-4">
          <div className="flex min-w-0 items-center gap-4">
            <div className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-blue-100 text-sm font-semibold text-blue-700">
              {(account.accountInfo?.name || account.email).slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-lg font-semibold tracking-tight text-slate-900">{account.displayName || account.accountInfo?.name || account.email.split('@')[0]}</h2>
                <PlanBadge plan={account.accountInfo?.planType} />
                <RegistrationBadge account={account} />
                {account.msClientId && account.msRefreshToken && (
                  <span className="shrink-0 whitespace-nowrap rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">微软 OAuth2 接码</span>
                )}
                {isArchived && <span className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-semibold text-slate-500"><Archive className="h-3 w-3" />已归档</span>}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{account.email}</span>
                {account.group && <><span className="text-slate-300">·</span><span className="flex items-center gap-1"><Folder className="h-3 w-3" />{account.group}</span></>}
                <span className="text-slate-300">·</span>
                <span className="flex items-center gap-1"><Clock3 className="h-3 w-3" />更新于 {formatRelativeTime(account.updatedAt)}</span>
              </div>
            </div>
          </div>

          <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
            <ActionButton icon={Pencil} label="编辑资料" onClick={() => setShowEdit(true)} />
            <ActionButton icon={isArchived ? ArchiveRestore : Archive} label={isArchived ? '恢复' : '归档'} onClick={() => void handleArchiveToggle()} loading={archiving} disabled={Boolean(busyByAccount[account.id])} title={isArchived ? '恢复到活跃列表' : '归档账户，保留全部本地数据'} />
            <ActionButton icon={RefreshCw} label="更新资料" onClick={() => void handleRefresh()} loading={busyByAccount[account.id] === 'refresh'} disabled={isArchived || Boolean(busyByAccount[account.id] && busyByAccount[account.id] !== 'refresh')} title={isArchived ? '请先恢复归档账户' : '更新登录状态与账户资料'} />
            <ActionButton icon={Globe2} label="打开账户" onClick={() => void handleOpenBrowser()} loading={busyByAccount[account.id] === 'browser'} primary disabled={isArchived || !account.credentials?.refreshCookie || Boolean(busyByAccount[account.id] && busyByAccount[account.id] !== 'browser')} />
          </div>
        </div>

        <nav className="mt-4 flex items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const Icon = tab.icon
            return (
              <button
                key={tab.id}
                className={cn(
                  'relative flex h-11 shrink-0 items-center gap-2 px-3 text-xs font-medium transition',
                  activeTab === tab.id ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                )}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
                {activeTab === tab.id && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-primary" />}
              </button>
            )
          })}
        </nav>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6 xl:px-7">
        <div className="mx-auto max-w-[1180px]">
          {account.status === 'error' && <ErrorBanner account={account} />}
          {account.status === 'expired' && <ExpiredBanner />}
          {isArchived && <ArchivedBanner archivedAt={account.archivedAt} />}
          {activeTab === 'overview' && <Overview key={account.id} account={account} />}
          {activeTab === 'payment' && <PaymentLinkPanel key={account.id} account={account} />}
          {activeTab === 'refund' && <Suspense fallback={<p className="text-sm text-slate-500">正在读取退款记录…</p>}><RefundCenter key={account.id} accountId={account.id} /></Suspense>}
          {activeTab === 'token' && <RechargeTokenPanel key={account.id} account={account} />}
          {activeTab === 'credentials' && <CredentialsPanel key={account.id} account={account} />}
          {activeTab === 'export' && <CredentialExportPanel key={account.id} account={account} />}
          {activeTab === 'cache' && <RawCachePanel key={account.id} account={account} />}
        </div>
      </div>
      {showEdit && <EditAccountDialog account={account} onClose={() => setShowEdit(false)} />}
      {showArchive && <ArchiveAccountDialog account={account} groups={groups} archiving={archiving} onCancel={() => setShowArchive(false)} onConfirm={(metadata) => void confirmArchive(metadata)} />}
    </div>
  )
}

function PaymentLinkPanel({ account }: { account: AccountRecord }) {
  const [creating, setCreating] = useState(false)
  const [selectedPlan, setSelectedPlan] = useState<PaymentLinkPlan>('plus')
  const createPaymentLink = useAccountStore((state) => state.createPaymentLink)
  const links = account.paymentLinks || []
  const selectedPlanInfo = PAYMENT_LINK_PLANS.find((plan) => plan.id === selectedPlan)!

  const generate = async () => {
    setCreating(true)
    try {
      const link = await createPaymentLink(account.id, { plan: selectedPlan, region: 'PH' })
      toast.success(`${paymentPlanLabel(link.plan)} 菲律宾区支付链接已生成`)
      if (link.warning) toast.warning(link.warning)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '支付链接生成失败')
    } finally {
      setCreating(false)
    }
  }

  const open = async (url: string) => {
    if (!window.electronAPI) return
    const result = await window.electronAPI.openExternal(url)
    if (!result.success) toast.error(result.error || '浏览器打开失败')
  }

  return (
    <div className="space-y-5">
      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="grid grid-cols-1 xl:grid-cols-[1fr_320px]">
          <div className="border-b border-border p-5 xl:border-b-0 xl:border-r">
            <div className="flex items-center gap-3">
              <div className="grid h-10 w-10 place-items-center rounded-lg bg-amber-50 text-amber-700 ring-1 ring-amber-200">
                <CreditCard className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-semibold">菲律宾区订阅支付</h3>
                <p className="mt-1 text-xs text-muted-foreground">选择规格后，为当前账户创建官方结账链接</p>
              </div>
            </div>
            <div className="mt-6 grid grid-cols-3 gap-3">
              {PAYMENT_LINK_PLANS.map((plan) => <button key={plan.id} className={cn('rounded-xl border p-3 text-left transition', selectedPlan === plan.id ? 'border-blue-400 bg-blue-50 ring-1 ring-blue-100' : 'border-border bg-white hover:border-blue-200')} onClick={() => setSelectedPlan(plan.id)}><div className="flex items-center justify-between"><span className="text-xs font-semibold text-slate-800">{plan.label}</span>{selectedPlan === plan.id && <Check className="h-3.5 w-3.5 text-blue-600" />}</div><p className="mt-2 text-[10px] font-medium text-blue-700">{plan.price}</p><p className="mt-1 text-[9px] text-muted-foreground">{plan.description}</p></button>)}
            </div>
            <dl className="mt-6 grid grid-cols-3 border-y border-border py-4">
              <PaymentSpec label="套餐" value={selectedPlanInfo.label} />
              <PaymentSpec label="地区" value="PH · Philippines" />
              <PaymentSpec label="币种" value="PHP" />
            </dl>
            <p className="mt-4 text-xs leading-5 text-muted-foreground">
              链接与当前账户绑定，生成后可复制给付款人，或直接在默认浏览器中打开。
            </p>
          </div>
          <div className="flex flex-col justify-between bg-slate-50 p-5">
            <div>
              <p className="text-xs font-semibold text-slate-800">生成规则</p>
              <ul className="mt-3 space-y-2 text-[11px] leading-5 text-muted-foreground">
                <li>每次生成一个新的支付会话</li>
                <li>建议生成后 30 分钟内使用</li>
                <li>仅创建订单，不会自动扣款</li>
                <li>升级套餐请前往“充值”模块选择</li>
              </ul>
            </div>
            <button
              className="mt-6 flex h-10 items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              disabled={creating || account.status === 'archived' || !account.credentials?.accessToken}
              onClick={() => void generate()}
            >
              {creating ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
              {creating ? '正在创建…' : `创建 ${selectedPlanInfo.label} 链接`}
            </button>
          </div>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold">链接记录</h3>
            <p className="mt-1 text-[11px] text-muted-foreground">保留最近 10 条，过期记录仅用于追溯</p>
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">{links.length} 条</span>
        </div>
        {links.length === 0 ? (
          <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">尚未生成支付链接</div>
        ) : (
          <div className="divide-y divide-border">
            {links.map((link, index) => {
              const expired = Boolean(link.expiresAt && Date.parse(link.expiresAt) < Date.now())
              return (
                <div key={`${link.id}-${index}`} className="grid grid-cols-[1fr_auto] items-center gap-5 px-5 py-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={cn('border px-1.5 py-0.5 text-[10px] font-medium', expired ? 'border-slate-200 text-slate-400' : 'border-emerald-200 bg-emerald-50 text-emerald-700')}>
                        {expired ? '已过期' : '可使用'}
                      </span>
                      <span className="text-xs font-medium">{paymentPlanLabel(link.plan)} · {link.region} / {link.currency}</span>
                      <span className="text-[10px] text-muted-foreground">{link.source === 'stripe_hosted' ? 'Stripe 托管页' : 'ChatGPT 支付页'}</span>
                    </div>
                    <p className="mt-2 truncate text-[11px] font-medium text-slate-500">支付地址 · {safeHostname(link.url)}</p>
                    <div className="mt-1.5 flex gap-4 text-[10px] text-muted-foreground">
                      <span>创建：{formatDate(link.createdAt)}</span>
                      <span>有效期：{formatDate(link.expiresAt)}</span>
                    </div>
                    {link.warning && <p className="mt-2 text-[10px] text-amber-700">支付服务返回了补充提示，请使用前确认链接状态。</p>}
                  </div>
                  <div className="flex gap-2">
                    <button className="flex h-8 items-center gap-1.5 rounded-lg border border-border px-3 text-[11px] font-medium hover:bg-secondary" onClick={() => void copyText(link.url, '支付链接已复制')}>
                      <Copy className="h-3.5 w-3.5" />复制链接
                    </button>
                    <button className="flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-[11px] font-medium text-white hover:bg-slate-800" onClick={() => void open(link.url)} disabled={expired}>
                      <ExternalLink className="h-3.5 w-3.5" />浏览器打开
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}

function PaymentSpec({ label, value }: { label: string; value: string }) {
  return <div className="px-3 first:pl-0"><dt className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</dt><dd className="mt-1.5 text-xs font-semibold text-slate-800">{value}</dd></div>
}

function paymentPlanLabel(plan: PaymentLinkPlan | string) {
  return PAYMENT_LINK_PLANS.find((item) => item.id === plan)?.label || plan
}

function Overview({ account }: { account: AccountRecord }) {
  const info = account.accountInfo
  if (!info) return <PendingOverview account={account} />
  const codexOnly = Boolean(account.credentials?.oauthAccessToken && !account.credentials.accessToken)
  const expiresSoon = info.expiresAt && Date.parse(info.expiresAt) - Date.now() < 24 * 60 * 60 * 1000

  return (
    <div className="space-y-5">
      <section className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Metric icon={BadgeCheck} label="当前套餐" value={(info.planType || 'free').toUpperCase()} tone="primary" />
        <Metric icon={ShieldCheck} label="邮箱状态" value={info.emailVerified ? '已验证' : '未验证'} tone={info.emailVerified ? 'success' : 'warning'} />
        <Metric icon={CalendarClock} label="访问凭证有效期" value={info.expiresAt ? formatRelativeTime(info.expiresAt) : '未知'} tone={expiresSoon ? 'warning' : 'default'} />
        <Metric icon={CloudDownload} label={codexOnly ? '凭证类型' : '资料状态'} value={codexOnly ? 'Codex OAuth' : '已有缓存'} sub={codexOnly ? '已通过 RT 刷新，可查询 Codex 额度' : '查看时不会重新请求'} />
      </section>

      <section className="rounded-2xl border border-border bg-card p-5 shadow-sm">
        <SectionTitle title="账户资料" subtitle="导入或更新时获取的数据" />
        <div className="mt-5 grid grid-cols-2 gap-x-10 gap-y-5">
          <InfoRow icon={Mail} label="登录邮箱" value={info.email || account.email} copy />
          <InfoRow icon={UserRound} label="显示名称" value={info.name || '未返回'} />
          <InfoRow icon={UserRound} label="用户标识" value={info.userId || '暂未获取'} mono copy />
          <InfoRow icon={UsersRound} label="账户标识" value={info.accountId || '暂未获取'} mono copy />
          <InfoRow icon={Clock3} label="登录资料生成时间" value={formatDate(info.issuedAt)} />
          <InfoRow icon={CalendarClock} label="访问凭证有效期" value={formatDate(info.expiresAt)} />
          <InfoRow icon={ShieldCheck} label="账号注册状态" value={registrationLabel(account)} />
          <InfoRow icon={Mail} label="接码 / 登录通道" value={account.msClientId && account.msRefreshToken ? '微软 OAuth2（Graph 优先 / IMAP 降级）' : (account.loginProvider === 'thirdparty' ? '第三方服务' : '应用内协议')} />
          {account.registeredAt && (
            <>
              <InfoRow icon={Clock3} label="自动注册完成时间" value={formatDate(account.registeredAt)} />
              <InfoRow icon={Folder} label="所属分组" value={account.group || '未分组'} />
            </>
          )}
        </div>
        {(account.displayName || account.group || account.note || account.archivedAt) && (
          <div className="mt-5 grid grid-cols-2 gap-3 border-t border-border pt-4">
            <CompactMetric label="账户别名" value={account.displayName || '—'} small />
            <CompactMetric label="所属分组" value={account.group || '未分组'} small />
            {account.archivedAt && <CompactMetric label="归档时间" value={formatDate(account.archivedAt)} small />}
            {account.note && (
              <div className="col-span-2 rounded-xl bg-secondary/60 p-3">
                <p className="text-[10px] text-muted-foreground">运营备注</p>
                <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-slate-700">{account.note}</p>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="grid grid-cols-2 gap-4">
        <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
          <SectionTitle title="功能准备度" subtitle="确认常用操作是否已经就绪" />
          <div className="mt-4 space-y-3">
            <Completeness label="Web 账户访问" ready={Boolean(account.credentials?.accessToken)} />
            <Completeness label="浏览器登录" ready={Boolean(account.credentials?.refreshCookie)} />
            {codexOnly && <Completeness label="Codex OAuth" ready />}
            <Completeness label="账户身份信息" ready={Boolean(info.userId && info.accountId)} />
            <Completeness label="充值资料" ready={Boolean(account.rechargeToken)} />
          </div>
        </div>
        <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
          <SectionTitle title="本次导入" subtitle="导入时间与服务用量记录" />
          <div className="mt-4 grid grid-cols-2 gap-3">
            <CompactMetric label="本次消耗" value={formatNumber(account.credentials?.billingInfo?.chargedCredits)} />
            <CompactMetric label="剩余额度" value={formatNumber(account.credentials?.billingInfo?.creditsBalance)} />
            <CompactMetric label="单次价格" value={formatNumber(account.credentials?.billingInfo?.unitPrice)} />
            <CompactMetric label="导入时间" value={formatDate(account.importedAt)} small />
          </div>
        </div>
      </section>

      {info.warnings && info.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
          <div className="flex gap-2"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><div><p className="font-semibold">部分资料暂未同步完整</p><p className="mt-1 text-amber-700">核心功能仍可继续使用；详细原因可在“账户数据”中查看。</p></div></div>
        </div>
      )}
    </div>
  )
}

function RechargeTokenPanel({ account }: { account: AccountRecord }) {
  const [copied, setCopied] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const token = account.rechargeToken
  const json = useMemo(() => token ? JSON.stringify(token, null, 2) : '', [token])

  if (!token) return <MissingData message="当前账户还没有可生成的充值 Token，请先重新获取凭证。" />

  const copy = async () => {
    const success = await copyText(json, '完整充值 Token 已复制')
    if (!success) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between rounded-xl border border-emerald-200 bg-emerald-50/50 p-5">
        <div className="flex gap-4">
          <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-emerald-100 text-emerald-700"><ShieldCheck className="h-5 w-5" /></div>
          <div>
          <h3 className="text-sm font-semibold text-slate-900">充值资料已就绪</h3>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">已根据当前账户在本地生成，可以直接复制到充值工具中使用。</p>
          <div className="mt-3 flex gap-2 text-[10px]"><span className="rounded-full bg-white px-2 py-1 text-slate-600 ring-1 ring-emerald-100">{token.account.planType || 'free'} 套餐</span><span className="rounded-full bg-white px-2 py-1 text-slate-600 ring-1 ring-emerald-100">有效至 {formatDate(token.expires)}</span></div>
          </div>
        </div>
        <button className="flex h-10 shrink-0 items-center gap-2 rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700" onClick={() => void copy()}>
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copied ? '已复制' : '复制充值资料'}
        </button>
      </div>

      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between px-5 py-4">
          <div><p className="text-xs font-semibold">资料预览</p><p className="mt-1 text-[10px] text-muted-foreground">敏感内容默认隐藏，可按需查看或复制</p></div>
          <button className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-[11px] font-medium hover:bg-secondary" onClick={() => setShowPreview((value) => !value)}>{showPreview ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}{showPreview ? '隐藏详细内容' : '查看详细内容'}</button>
        </div>
        {showPreview ? <pre className="max-h-[520px] overflow-auto border-t border-border bg-slate-950 p-5 font-mono text-[11px] leading-6 text-slate-300">{json}</pre> : <div className="border-t border-border bg-secondary/30 p-5"><div className="space-y-3 rounded-xl border border-dashed border-slate-200 bg-white p-4 font-mono text-[11px] text-slate-400"><p>{`{ "user": "${token.user.email}",`}</p><p>{`  "accessToken": "${maskSecret(token.accessToken)}",`}</p><p>{`  "sessionToken": "${maskSecret(token.sessionToken)}" }`}</p></div></div>}
      </section>
    </div>
  )
}

function CredentialsPanel({ account }: { account: AccountRecord }) {
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const credentials = account.credentials
  if (!credentials) return <MissingData />
  const values = [
    ['访问凭证', credentials.accessToken, '用于读取账户资料与创建支付链接'],
    ['登录会话', credentials.refreshCookie, '用于打开已登录账户与快速更新'],
    ['平台密钥', credentials.apiKey, '第三方服务可能提供的额外凭证'],
    ['GPT 注册/登录密码', account.openaiPassword || '', '协议自动注册或导入时保存的 OpenAI 登录密码'],
    ['微软 Client ID', account.msClientId || '', '微软邮箱 OAuth2 应用标识（自动接码）'],
    ['微软 Refresh Token', account.msRefreshToken || '', '微软邮箱 OAuth2 刷新令牌（取码时自动轮换并持久化）'],
  ] as const

  return (
    <div className="space-y-4">
      {values.map(([label, value, description]) => value && (
        <section key={label} className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm transition hover:shadow-md">
          <div className="flex items-center justify-between border-b border-border/70 px-5 py-4">
            <div className="flex items-center gap-3"><div className="grid h-9 w-9 place-items-center rounded-lg bg-blue-50 text-blue-700"><KeyRound className="h-4 w-4" /></div><div><p className="text-xs font-semibold">{label}</p><p className="mt-1 text-[10px] text-muted-foreground">{description}</p></div></div>
            <div className="flex gap-1">
              <IconButton icon={revealed[label] ? EyeOff : Eye} title={revealed[label] ? '隐藏' : '显示'} onClick={() => setRevealed((state) => ({ ...state, [label]: !state[label] }))} />
              <button className="flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3 text-[11px] font-medium text-white hover:bg-slate-800" onClick={() => void copyText(value, `${label}已复制`)}><Copy className="h-3.5 w-3.5" />复制</button>
            </div>
          </div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all bg-secondary/30 px-5 py-4 font-mono text-[11px] leading-6 text-slate-600">{revealed[label] ? value : maskSecret(value)}</pre>
        </section>
      ))}
    </div>
  )
}

function CredentialExportPanel({ account }: { account: AccountRecord }) {
  return <Suspense fallback={<div className="flex min-h-52 items-center justify-center gap-2 rounded-2xl border border-border bg-card text-xs text-muted-foreground"><LoaderCircle className="h-4 w-4 animate-spin" />正在打开转换工具…</div>}><CredentialConverter initialAccountId={account.id} compact /></Suspense>
}

// 保留旧组件实现一段版本周期，便于历史数据回归；生产界面统一使用上方共享工作区。
function LegacyCredentialExportPanel({ account }: { account: AccountRecord }) {
  const accounts = useAccountStore((state) => state.accounts)
  const [mode, setMode] = useState<'account' | 'manual'>('account')
  const [format, setFormat] = useState<ExportFormat>('cpa')
  const [manualInput, setManualInput] = useState('')
  const [copied, setCopied] = useState(false)

  // 从当前账户转换
  const accountResult = useMemo<ConversionResult | null>(
    () => convertFromAccountRecord(account),
    [account]
  )

  // 从手动输入转换
  const manualResult = useMemo<ConversionResult | null>(
    () => manualInput.trim() ? autoConvert(manualInput) : null,
    [manualInput]
  )

  const result = mode === 'account' ? accountResult : manualResult
  const currentJson = result ? result[format] : ''

  const copy = async (content: string, label: string) => {
    const success = await copyText(content, label)
    if (!success) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
  }

  const handleBatchExport = async () => {
    const available = accounts.filter(
      (item) => item.status !== 'archived' && item.credentials?.accessToken
    )
    if (!available.length) {
      toast.error('没有可导出的账户')
      return
    }
    const json = batchConvertToSub2api(available)
    await copyText(json, `已复制 ${available.length} 个账户的 sub2api 导入 JSON`)
  }

  const formatLabels: Record<ExportFormat, { name: string; desc: string }> = {
    cpa: { name: 'CPA', desc: 'CLIProxyAPI auth JSON' },
    sub2api: { name: 'sub2api', desc: '导入 sub2api 管理后台' },
    codex: { name: 'Codex auth.json', desc: 'Codex CLI 原生格式' },
  }

  return (
    <div className="space-y-5">
      {/* 模式切换 */}
      <section className="border border-border bg-card p-5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold">凭证格式转换</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              将 ChatGPT 凭证转换为 CPA / sub2api / Codex 可导入的 JSON 格式
            </p>
          </div>
          <div className="flex gap-1 rounded-lg bg-secondary p-1">
            <button
              className={cn(
                'rounded-md px-3 py-1.5 text-[11px] font-medium transition',
                mode === 'account' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              )}
              onClick={() => setMode('account')}
            >
              当前账户
            </button>
            <button
              className={cn(
                'rounded-md px-3 py-1.5 text-[11px] font-medium transition',
                mode === 'manual' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              )}
              onClick={() => setMode('manual')}
            >
              手动输入
            </button>
          </div>
        </div>

        {/* 手动输入区域 */}
        {mode === 'manual' && (
          <div className="mt-4">
            <label className="mb-2 block text-xs font-medium text-slate-600">
              粘贴 ChatGPT Web Session JSON、裸 Access Token 或其他已知格式
            </label>
            <textarea
              className="h-32 w-full resize-none rounded-lg border border-border bg-background p-3 font-mono text-[11px] leading-5 outline-none placeholder:text-slate-400 focus:border-primary/40 focus:ring-4 focus:ring-primary/5"
              placeholder={'{\n  "accessToken": "eyJ...",\n  "sessionToken": "eyJ...",\n  "user": { "email": "..." },\n  "account": { "id": "...", "planType": "plus" }\n}'}
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
            />
            {manualInput.trim() && !manualResult && (
              <p className="mt-2 text-[11px] text-red-600">
                无法识别输入格式。请粘贴 ChatGPT Web Session JSON、裸 JWT Access Token、CPA JSON 或 Codex auth.json。
              </p>
            )}
          </div>
        )}

        {/* 当前账户缺少凭证时的提示 */}
        {mode === 'account' && !accountResult && (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
            当前账户没有可用的 Access Token，请先重新获取凭证后再导出。
          </div>
        )}
      </section>

      {/* 输出格式选择 */}
      {result && (
        <>
          <section className="border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-5 py-4">
              <div className="flex items-center gap-3">
                {(Object.keys(formatLabels) as ExportFormat[]).map((key) => (
                  <button
                    key={key}
                    className={cn(
                      'rounded-lg border px-3 py-1.5 text-[11px] font-medium transition',
                      format === key
                        ? 'border-primary/30 bg-primary/5 text-primary'
                        : 'border-border text-muted-foreground hover:border-slate-300 hover:text-foreground'
                    )}
                    onClick={() => setFormat(key)}
                  >
                    {formatLabels[key].name}
                  </button>
                ))}
              </div>
              <button
                className="flex h-9 shrink-0 items-center gap-2 border border-slate-800 bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800"
                onClick={() => void copy(currentJson, `${formatLabels[format].name} JSON 已复制`)}
              >
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? '已复制' : '复制 JSON'}
              </button>
            </div>

            {/* 元信息 */}
            <div className="grid grid-cols-4 gap-4 border-b border-border px-5 py-3">
              <div>
                <p className="text-[10px] text-muted-foreground">邮箱</p>
                <p className="mt-0.5 truncate text-[11px] font-medium">{result.meta.email || '未知'}</p>
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground">账户 ID</p>
                <p className="mt-0.5 truncate font-mono text-[10px] font-medium">{result.meta.accountId || '未知'}</p>
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground">套餐</p>
                <p className="mt-0.5 text-[11px] font-semibold uppercase">{result.meta.planType}</p>
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground">Token 过期</p>
                <p className="mt-0.5 text-[11px] font-medium">{result.meta.expiresAt ? formatDate(result.meta.expiresAt) : '未知'}</p>
              </div>
            </div>

            {/* JSON 预览 */}
            <div className="overflow-hidden bg-slate-950">
              <div className="flex items-center justify-between border-b border-white/10 px-5 py-3 text-xs text-slate-300">
                <span className="flex items-center gap-2">
                  <Code2 className="h-3.5 w-3.5" />
                  {format === 'cpa' && 'auth.json (CPA)'}
                  {format === 'sub2api' && 'sub2api-import.json'}
                  {format === 'codex' && 'auth.json (Codex)'}
                </span>
                <span>{new Blob([currentJson]).size.toLocaleString()} bytes</span>
              </div>
              <pre className="max-h-[420px] overflow-auto p-5 font-mono text-[11px] leading-6 text-slate-300">
                {currentJson}
              </pre>
            </div>
          </section>

          {/* 注意事项 */}
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-800">
            <div className="flex gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <p className="font-semibold">注意事项</p>
                <ul className="mt-1 list-inside list-disc space-y-0.5 text-amber-700">
                  {result.meta.idTokenSynthetic && <li>id_token 为合成占位值（cpa_synthetic），不包含真实 OpenAI 签名</li>}
                  <li>Web Session 可快速续签 Access Token；只有 Session 失效后才需要重新登录</li>
                  <li>导出结果含敏感凭证，请勿发送给不受信任的人</li>
                </ul>
              </div>
            </div>
          </div>
        </>
      )}

      {/* 批量导出按钮 */}
      <section className="border border-border bg-card p-5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold">批量导出 sub2api</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              将所有可用账户合并导出为一个 sub2api 导入 JSON，可直接在 sub2api 管理后台导入
            </p>
          </div>
          <button
            className="flex h-9 items-center gap-2 border border-border bg-card px-4 text-xs font-medium hover:bg-secondary"
            onClick={() => void handleBatchExport()}
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
            批量导出全部账户
          </button>
        </div>
      </section>
    </div>
  )
}

function RawCachePanel({ account }: { account: AccountRecord }) {
  const cache = JSON.stringify({ accountInfo: account.accountInfo, billingInfo: account.credentials?.billingInfo, importedAt: account.importedAt, updatedAt: account.updatedAt }, null, 2)
  const info = account.accountInfo
  return (
    <div className="space-y-4">
      <div><h3 className="text-base font-semibold">账户数据</h3><p className="mt-1 text-xs text-muted-foreground">查看已保存在本机的身份、套餐与同步记录。</p></div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <DataSummary icon={UserRound} title="身份信息" rows={[["邮箱", info?.email || account.email], ["显示名称", info?.name || '暂未获取'], ["账户标识", info?.accountId || '暂未获取']]} />
        <DataSummary icon={BadgeCheck} title="套餐信息" rows={[["当前套餐", info?.planType || '未知'], ["邮箱状态", info?.emailVerified ? '已验证' : '未验证'], ["有效期", formatDate(info?.expiresAt)]]} />
        <DataSummary icon={RefreshCw} title="同步记录" rows={[["最近更新", formatDate(account.updatedAt)], ["首次导入", formatDate(account.importedAt)], ["数据状态", account.status === 'ready' ? '可正常使用' : statusFriendly(account.status)]]} />
      </div>
      <details className="group overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-4"><div><p className="text-xs font-semibold">高级数据</p><p className="mt-1 text-[10px] text-muted-foreground">用于排查数据字段，日常使用无需展开</p></div><ChevronDown className="h-4 w-4 text-muted-foreground transition group-open:rotate-180" /></summary>
        <div className="flex justify-end border-t border-border bg-secondary/40 px-4 py-2"><button className="flex h-8 items-center gap-2 rounded-lg border border-border bg-white px-3 text-[11px] font-medium hover:bg-secondary" onClick={() => void copyText(cache, '账户数据已复制')}><Copy className="h-3.5 w-3.5" />复制数据</button></div>
        <pre className="max-h-[480px] overflow-auto bg-slate-950 p-5 font-mono text-[11px] leading-6 text-slate-300">{cache}</pre>
      </details>
    </div>
  )
}

function DataSummary({ icon: Icon, title, rows }: { icon: typeof UserRound; title: string; rows: Array<[string, string]> }) {
  return <section className="rounded-xl border border-border bg-card p-5"><div className="flex items-center gap-3"><div className="grid h-9 w-9 place-items-center rounded-lg bg-blue-50 text-blue-600"><Icon className="h-4 w-4" /></div><h4 className="text-xs font-semibold">{title}</h4></div><div className="mt-4 space-y-3">{rows.map(([label, value]) => <div key={label} className="flex items-start justify-between gap-3 text-[11px]"><span className="text-muted-foreground">{label}</span><span className="max-w-[65%] truncate text-right font-medium text-slate-700">{value}</span></div>)}</div></section>
}

function WelcomeState() {
  return (
    <div className="flex h-full items-center justify-center overflow-y-auto bg-[#f6f7f9] p-10">
      <div className="w-full max-w-xl overflow-hidden rounded-xl border border-border bg-card">
        <div className="border-b border-border px-6 py-6 text-center">
          <div className="mx-auto grid h-11 w-11 place-items-center rounded-lg bg-blue-50 text-blue-600"><UsersRound className="h-5 w-5" /></div>
          <h2 className="mt-4 text-base font-semibold">选择一个账户开始</h2>
          <p className="mt-1 text-xs text-muted-foreground">账户详情、支付链接和充值资料都会显示在这里。</p>
        </div>
        <div className="divide-y divide-border">
          <WelcomeRow number="01" title="导入账户" text="添加账户后，资料和登录信息会保留在账户列表中。" />
          <WelcomeRow number="02" title="日常使用" text="查看账户资料、准备充值信息或直接打开账户。" />
          <WelcomeRow number="03" title="创建支付" text="为可用账户生成菲律宾区 Plus 支付链接。" />
        </div>
      </div>
    </div>
  )
}

function EditAccountDialog({ account, onClose }: { account: AccountRecord; onClose: () => void }) {
  const accounts = useAccountStore((state) => state.accounts)
  const updateAccountMetadata = useAccountStore((state) => state.updateAccountMetadata)
  const [displayName, setDisplayName] = useState(account.displayName || '')
  const [group, setGroup] = useState(account.group || '')
  const [note, setNote] = useState(account.note || '')
  const [password, setPassword] = useState('')
  const [mailboxPassword, setMailboxPassword] = useState('')
  const [openaiPassword, setOpenaiPassword] = useState('')
  const [msClientId, setMsClientId] = useState('')
  const [msRefreshToken, setMsRefreshToken] = useState('')
  const [saving, setSaving] = useState(false)
  const groups = [...new Set(accounts.map((item) => item.group?.trim()).filter(Boolean) as string[])].sort()

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, saving])

  const save = async () => {
    setSaving(true)
    await updateAccountMetadata(account.id, { displayName, group, note, password, mailboxPassword, openaiPassword, msClientId, msRefreshToken })
    setSaving(false)
    toast.success('账户资料已保存到本地')
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !saving && onClose()}>
      <div className="w-full max-w-[540px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" onMouseDown={(event) => event.stopPropagation()}>
        <div className="border-b border-border px-6 py-5">
          <h2 className="text-base font-semibold">编辑账户资料</h2>
          <p className="mt-1 text-xs text-muted-foreground">邮箱是账户唯一标识，不支持修改；其他运营信息仅保存在本机。</p>
        </div>
        <div className="space-y-4 px-6 py-5">
          <EditField label="登录邮箱" icon={Mail}>
            <input className="h-10 w-full cursor-not-allowed rounded-xl border border-border bg-secondary px-3 text-xs text-muted-foreground" value={account.email} disabled />
          </EditField>
          <EditField label="账户别名" icon={Pencil} hint="用于列表识别，不影响登录信息">
            <input className="h-10 w-full rounded-xl border border-border bg-background px-3 text-xs outline-none focus:border-primary/40 focus:ring-4 focus:ring-primary/5" placeholder={account.accountInfo?.name || '例如：测试账号 01'} value={displayName} onChange={(event) => setDisplayName(event.target.value)} autoFocus />
          </EditField>
          <EditField label="所属分组" icon={Folder}>
            <input className="h-10 w-full rounded-xl border border-border bg-background px-3 text-xs outline-none focus:border-primary/40 focus:ring-4 focus:ring-primary/5" placeholder="未分组" value={group} onChange={(event) => setGroup(event.target.value)} list="edit-account-groups" />
            <datalist id="edit-account-groups">{groups.map((item) => <option key={item} value={item} />)}</datalist>
          </EditField>
          <EditField label="运营备注" icon={MessageSquareText}>
            <textarea className="h-20 w-full resize-none rounded-xl border border-border bg-background p-3 text-xs leading-5 outline-none focus:border-primary/40 focus:ring-4 focus:ring-primary/5" placeholder="记录账户来源、用途或注意事项…" value={note} onChange={(event) => setNote(event.target.value)} />
          </EditField>
          <details className="group overflow-hidden rounded-xl border border-border bg-secondary/30">
            <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3"><span className="flex items-center gap-2 text-xs font-semibold text-slate-700"><KeyRound className="h-3.5 w-3.5 text-muted-foreground" />登录信息 <span className="font-normal text-muted-foreground">· 仅在需要更换密码时编辑</span></span><ChevronDown className="h-4 w-4 text-muted-foreground transition group-open:rotate-180" /></summary>
            <div className="space-y-4 border-t border-border bg-white p-4">
              <EditField label="主密码" icon={KeyRound} hint="兼容旧账户；留空保持不变"><input className="h-10 w-full rounded-xl border border-border bg-background px-3 text-xs outline-none focus:border-primary/40 focus:ring-4 focus:ring-primary/5" type="password" placeholder="不修改" value={password} onChange={(event) => setPassword(event.target.value)} /></EditField>
              <div className="grid grid-cols-2 gap-3"><EditField label="邮箱密码" icon={Mail} hint="用于接收登录验证码"><input className="h-10 w-full rounded-lg border border-border bg-background px-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" type="password" placeholder={account.mailboxPassword ? '已保存' : '未单独保存'} value={mailboxPassword} onChange={(event) => setMailboxPassword(event.target.value)} /></EditField><EditField label="GPT 密码" icon={KeyRound} hint="可选"><input className="h-10 w-full rounded-lg border border-border bg-background px-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" type="password" placeholder={account.openaiPassword ? '已保存' : '可以留空'} value={openaiPassword} onChange={(event) => setOpenaiPassword(event.target.value)} /></EditField></div>
              <div className="grid grid-cols-2 gap-3"><EditField label="微软 Client ID" icon={KeyRound} hint="Outlook OAuth2"><input className="h-10 w-full rounded-lg border border-border bg-background px-3 font-mono text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" placeholder={account.msClientId || '留空不变'} value={msClientId} onChange={(event) => setMsClientId(event.target.value)} /></EditField><EditField label="微软 Refresh Token" icon={KeyRound} hint="自动接码并轮换"><input className="h-10 w-full rounded-lg border border-border bg-background px-3 font-mono text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" type="password" placeholder={account.msRefreshToken ? '已保存（留空不变）' : '未配置'} value={msRefreshToken} onChange={(event) => setMsRefreshToken(event.target.value)} /></EditField></div>
            </div>
          </details>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onClose} disabled={saving}>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-50" onClick={() => void save()} disabled={saving}>{saving && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}保存修改</button>
        </div>
      </div>
    </div>
  )
}

function EditField({ label, icon: Icon, hint, children }: { label: string; icon: typeof UserRound; hint?: string; children: ReactNode }) {
  return <label className="block"><span className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-700"><Icon className="h-3.5 w-3.5 text-muted-foreground" />{label}{hint && <span className="font-normal text-muted-foreground">· {hint}</span>}</span>{children}</label>
}

function WelcomeRow({ number, title, text }: { number: string; title: string; text: string }) {
  return <div className="grid grid-cols-[42px_110px_1fr] items-center gap-3 px-6 py-4"><span className="font-mono text-[10px] text-slate-400">{number}</span><span className="text-xs font-semibold">{title}</span><span className="text-xs text-muted-foreground">{text}</span></div>
}

function ActionButton({ icon: Icon, label, onClick, loading, primary, disabled, title }: { icon: typeof UserRound; label: string; onClick: () => void; loading?: boolean; primary?: boolean; disabled?: boolean; title?: string }) {
  return <button className={cn('flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border px-3.5 text-[11px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45', primary ? 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700' : 'border-border bg-card text-slate-700 hover:border-slate-300 hover:bg-slate-50')} onClick={onClick} disabled={disabled || loading} title={title}>{loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Icon className="h-4 w-4" />}{label}</button>
}

function PlanBadge({ plan }: { plan?: string }) {
  const value = (plan || 'unknown').toLowerCase()
  const label = value === 'unknown' ? '待识别' : value.toUpperCase()
  return <span className={cn('shrink-0 whitespace-nowrap rounded border px-2 py-0.5 text-[10px] font-bold tracking-wide', value === 'plus' && 'border-blue-200 bg-blue-50 text-blue-700', value === 'pro' && 'border-amber-200 bg-amber-50 text-amber-700', value === 'free' && 'border-slate-200 bg-slate-50 text-slate-600', value === 'unknown' && 'border-slate-200 bg-slate-50 text-slate-500')}>{label}</span>
}

function Metric({ icon: Icon, label, value, sub, tone = 'default' }: { icon: typeof UserRound; label: string; value: string; sub?: string; tone?: 'default' | 'primary' | 'success' | 'warning' }) {
  return <div className="min-w-0 rounded-xl border border-border bg-card p-4"><div className="flex items-center gap-3"><div className={cn('grid h-9 w-9 place-items-center rounded-lg bg-slate-100 text-slate-500', tone === 'primary' && 'bg-blue-50 text-blue-600', tone === 'success' && 'bg-emerald-50 text-emerald-600', tone === 'warning' && 'bg-amber-50 text-amber-600')}><Icon className="h-4 w-4" /></div><div className="min-w-0"><p className="text-[10px] font-medium text-muted-foreground">{label}</p><p className="mt-1 truncate text-sm font-semibold">{value}</p></div></div>{sub && <p className="mt-3 truncate text-[10px] text-muted-foreground">{sub}</p>}</div>
}

function SectionTitle({ title, subtitle }: { title: string; subtitle: string }) {
  return <div><h3 className="text-sm font-semibold">{title}</h3><p className="mt-1 text-xs text-muted-foreground">{subtitle}</p></div>
}

function InfoRow({ icon: Icon, label, value, mono, copy }: { icon: typeof UserRound; label: string; value: string; mono?: boolean; copy?: boolean }) {
  return <div className="flex items-start gap-3"><div className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-secondary text-muted-foreground"><Icon className="h-3.5 w-3.5" /></div><div className="min-w-0 flex-1"><p className="text-[10px] text-muted-foreground">{label}</p><div className="mt-1 flex items-center gap-2"><p className={cn('truncate text-xs font-medium', mono && 'font-mono text-[11px]')}>{value}</p>{copy && value !== '未返回' && <button className="text-muted-foreground hover:text-primary" onClick={() => void copyText(value, `${label} 已复制`)} title={`复制${label}`} aria-label={`复制${label}`}><Copy className="h-3 w-3" /></button>}</div></div></div>
}

function Completeness({ label, ready }: { label: string; ready: boolean }) {
  return <div className="flex items-center justify-between"><span className="text-xs text-slate-600">{label}</span><span className={cn('flex items-center gap-1.5 text-[10px] font-semibold', ready ? 'text-emerald-600' : 'text-amber-600')}>{ready ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}{ready ? '已就绪' : '缺失'}</span></div>
}

function CompactMetric({ label, value, small }: { label: string; value: string; small?: boolean }) {
  return <div className="rounded-xl bg-secondary/60 p-3"><p className="text-[10px] text-muted-foreground">{label}</p><p className={cn('mt-1 font-semibold', small ? 'text-[10px]' : 'text-sm')}>{value}</p></div>
}

function IconButton({ icon: Icon, title, onClick }: { icon: typeof UserRound; title: string; onClick: () => void }) {
  return <button className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-secondary hover:text-foreground" onClick={onClick} title={title}><Icon className="h-4 w-4" /></button>
}

function registrationLabel(account: AccountRecord) {
  if (account.registrationStatus === 'newly_registered' || account.credentials?.newlyRegistered) {
    return '协议新注册 GPT 账号'
  }
  if (account.registrationStatus === 'existing') return '已有 GPT 账号（直接登录）'
  if (account.registrationStatus === 'unregistered') return '未注册 GPT（注册流程中断）'
  return account.credentials?.accessToken ? '已就绪（历史/Token 导入）' : '待检测'
}

function RegistrationBadge({ account }: { account: AccountRecord }) {
  if (account.registrationStatus === 'newly_registered' || account.credentials?.newlyRegistered) {
    return <span className="shrink-0 whitespace-nowrap rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">新注册</span>
  }
  if (account.registrationStatus === 'existing') {
    return <span className="shrink-0 whitespace-nowrap rounded-lg border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-700">已有 GPT</span>
  }
  if (account.registrationStatus === 'unregistered') {
    return <span className="shrink-0 whitespace-nowrap rounded-lg border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700">未完成注册</span>
  }
  return null
}

function stageFriendly(stage?: string) {
  const labels: Record<string, string> = {
    starting: '初始化任务',
    bootstrapping: '连接 OpenAI 登录页',
    connecting_mailbox: '连接微软/邮箱并建立基线',
    sending_otp: '触发 OpenAI 发送验证码',
    waiting_otp: '等待邮箱验证码到达',
    validating_otp: '校验邮箱验证码',
    registering_account: '创建新 GPT 账号密码',
    completing_profile: '提交新账号注册资料',
    establishing_session: '跟随回调建立会话',
    fetching_session: '提取 Access Token 与 Session',
    preparing_oauth: '补全 Codex OAuth 凭证',
  }
  return stage ? (labels[stage] || stage) : ''
}

function diagnoseAccountError(error?: string, stage?: string): { title: string; advice: string; tone: 'amber' | 'red' } {
  const text = error || ''
  if (/手机号|add-phone/i.test(text)) {
    return {
      title: '触发 OpenAI 手机号验证门禁',
      advice: '该出口 IP 或邮箱风险分偏高，OpenAI 要求绑定手机号（纯协议不可绕过）。建议更换干净住宅代理后重试其他邮箱。',
      tone: 'red',
    }
  }
  if (/Cloudflare|浏览器验证|人机验证|captcha|arkose/i.test(text)) {
    return {
      title: '触发 Cloudflare / 人机验证拦截',
      advice: '当前代理出口短时频率过高或节点不干净。建议降低 OpenAI 登录并发、等待 1–3 分钟或切换代理节点后重试。',
      tone: 'amber',
    }
  }
  if (/Refresh Token\s*(?:已失效|无效)|client_id\s*无效/i.test(text)) {
    return {
      title: '微软邮箱 OAuth2 令牌失效',
      advice: '该邮箱的 refresh_token 已被微软撤销/过期或 client_id 不匹配。请在“编辑资料”中更新微软令牌，或剔除此邮箱。',
      tone: 'red',
    }
  }
  if (/微软令牌刷新被限流|Graph\s*请求被限流|AADSTS50196|AADSTS90033/i.test(text)) {
    return {
      title: '微软接口临时限流',
      advice: '邮箱令牌本身有效，仅短时触发微软节流。稍等片刻点击“更新资料”即可恢复（已启用本地令牌缓存）。',
      tone: 'amber',
    }
  }
  if (/不支持\s*OpenAI|限制注册/i.test(text)) {
    return {
      title: '代理地区受限或 IP 禁止注册',
      advice: '当前出口 IP 所在地区不支持 OpenAI 或被限制新注册。请切换到美国、日本、新加坡等干净住宅节点后重试。',
      tone: 'red',
    }
  }
  if (/要求\s*GPT\s*密码|只提供邮箱密码|邮箱或密码错误/i.test(text)) {
    return {
      title: '该邮箱已注册且要求密码登录',
      advice: '该账号为传统密码型 GPT 账号，请在“编辑资料”中补充 GPT 登录密码后点击“更新资料”。',
      tone: 'amber',
    }
  }
  if (/等待\s*OTP\s*超时|未能从邮箱获取验证码/i.test(text)) {
    return {
      title: '等待邮箱验证码超时',
      advice: 'OpenAI 邮件可能延迟或被微软退信。请稍后点击“更新资料”重发验证码（程序已自动扫描收件箱与垃圾箱）。',
      tone: 'amber',
    }
  }
  if (/限流|429|风控/i.test(text)) {
    return {
      title: 'OpenAI 登录接口触发限流',
      advice: '单节点并发过高触发 OpenAI 频控。建议在设置中降低 OpenAI 并发或配置多行代理池轮询。',
      tone: 'amber',
    }
  }
  if (/网络连接失败|代理|curl\s*\d+|超时/i.test(text)) {
    return {
      title: '网络或代理连接异常',
      advice: '请前往“设置”点击“测试连接”确认本地/上游代理正常后再点击右上角“更新资料”。',
      tone: 'amber',
    }
  }
  if (/停用或封禁|deactivated|suspended/i.test(text)) {
    return {
      title: 'GPT 账号已被停用或封禁',
      advice: '该邮箱对应的 OpenAI 账号已不可用，建议归档隔离，避免后续进入充值队列。',
      tone: 'red',
    }
  }
  return {
    title: stage ? `在「${stageFriendly(stage)}」阶段中断` : '需要重新连接',
    advice: '可查看下方原始原因，确认代理与邮箱状态后点击右上角“更新资料”重试。',
    tone: 'amber',
  }
}

function ErrorBanner({ account }: { account: AccountRecord }) {
  const diag = diagnoseAccountError(account.error, account.lastErrorStage)
  const stageLabel = stageFriendly(account.lastErrorStage)
  const isRed = diag.tone === 'red'
  return (
    <div className={cn(
      'mb-5 flex items-start gap-3 rounded-xl border px-4 py-4 text-xs',
      isRed ? 'border-red-200 bg-red-50 text-red-900' : 'border-amber-200 bg-amber-50 text-amber-900'
    )}>
      <div className={cn(
        'grid h-8 w-8 shrink-0 place-items-center rounded-lg',
        isRed ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'
      )}>
        <AlertTriangle className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-semibold">{diag.title}</p>
          {stageLabel && (
            <span className={cn(
              'rounded px-1.5 py-0.5 text-[10px] font-medium',
              isRed ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-800'
            )}>
              阶段：{stageLabel}
            </span>
          )}
        </div>
        <p className={cn('mt-1 leading-5', isRed ? 'text-red-800' : 'text-amber-800')}>{diag.advice}</p>
        {account.error && (
          <details className="mt-2">
            <summary className={cn('cursor-pointer text-[10px] font-medium', isRed ? 'text-red-700' : 'text-amber-700')}>查看原始报错详情</summary>
            <p className={cn('mt-2 break-all rounded-lg bg-white/70 p-2 font-mono text-[10px]', isRed ? 'text-red-800' : 'text-amber-800')}>{account.error}</p>
          </details>
        )}
      </div>
    </div>
  )
}

function ExpiredBanner() {
  return <div className="mb-4 flex gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800"><Clock3 className="h-4 w-4 shrink-0" /><div><p className="font-semibold">访问凭证等待续签</p><p className="mt-1">账户本身并未到期；支付、充值等操作会先自动续签，失败时再点击“更新资料”。</p></div></div>
}

function ArchivedBanner({ archivedAt }: { archivedAt?: string }) {
  return <div className="mb-4 flex gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700"><Archive className="h-4 w-4 shrink-0 text-slate-500" /><div><p className="font-semibold">该账户已归档{archivedAt ? ` · ${formatDate(archivedAt)}` : ''}</p><p className="mt-1">历史资料和支付链接仍会保留；恢复后即可继续登录、更新资料或创建支付链接。</p></div></div>
}

function PendingOverview({ account }: { account: AccountRecord }) {
  return <div className="space-y-5">
    <section className="grid grid-cols-2 gap-4 xl:grid-cols-4">
      <Metric icon={BadgeCheck} label="当前套餐" value="待识别" tone="primary" />
      <Metric icon={ShieldCheck} label="账户状态" value={statusFriendly(account.status)} tone="warning" />
      <Metric icon={FileJson2} label="充值资料" value={account.rechargeToken ? '已准备' : '待生成'} />
      <Metric icon={CreditCard} label="支付记录" value={account.paymentLinks?.length ? `${account.paymentLinks.length} 条` : '暂无记录'} />
    </section>
    <section className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
        <SectionTitle title="已保存的账户资料" subtitle="基础资料仍保留在本机，不会因连接失败而丢失" />
        <div className="mt-5 space-y-4">
          <InfoRow icon={Mail} label="登录邮箱" value={account.email} copy />
          <InfoRow icon={Folder} label="所属分组" value={account.group || '未分组'} />
          <InfoRow icon={Clock3} label="导入时间" value={formatDate(account.importedAt)} />
        </div>
      </div>
      <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
        <SectionTitle title="下一步" subtitle="恢复连接后，系统会自动补齐下面的信息" />
        <div className="mt-5 space-y-3">
          <PendingStep number="01" title="更新资料" text="点击页面右上角“更新资料”重新连接账户" />
          <PendingStep number="02" title="自动保存" text="获取到的账户资料与凭证会加密写入本机" />
          <PendingStep number="03" title="继续使用" text="完成后即可登录账户、生成充值资料与支付链接" />
        </div>
      </div>
    </section>
  </div>
}

function PendingStep({ number, title, text }: { number: string; title: string; text: string }) {
  return <div className="grid grid-cols-[32px_82px_1fr] items-center gap-3 rounded-lg bg-secondary/50 px-3 py-3"><span className="font-mono text-[9px] text-blue-600">{number}</span><span className="text-[11px] font-semibold text-slate-700">{title}</span><span className="text-[10px] leading-4 text-muted-foreground">{text}</span></div>
}

function MissingData({ message = '当前账户资料尚未准备好，请点击右上角“更新资料”。' }: { message?: string }) {
  return <div className="grid min-h-56 place-items-center rounded-2xl border border-dashed border-border bg-card"><div className="max-w-sm px-6 text-center"><div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-secondary"><Database className="h-5 w-5 text-slate-400" /></div><p className="mt-3 text-xs font-medium text-slate-700">资料暂未准备好</p><p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">{message}</p></div></div>
}

function formatNumber(value?: number) {
  return typeof value === 'number' ? value.toLocaleString('zh-CN') : '—'
}

function safeHostname(rawUrl: string) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '')
  } catch {
    return '支付页面'
  }
}

function statusFriendly(status: AccountRecord['status']) {
  return {
    idle: '等待完善',
    importing: '正在连接',
    ready: '可正常使用',
    expired: '等待续签',
    error: '需要处理',
    archived: '已归档',
  }[status]
}

async function copyText(value: string, message: string) {
  try {
    if (window.electronAPI) {
      const result = await window.electronAPI.copyText(value)
      if (!result.success) throw new Error(result.error || '复制失败')
    } else {
      await navigator.clipboard.writeText(value)
    }
    toast.success(message, { id: 'clipboard-feedback' })
    return true
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '复制失败，请重试', { id: 'clipboard-feedback' })
    return false
  }
}

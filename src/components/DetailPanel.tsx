import { useEffect, useMemo, useState, type ReactNode } from 'react'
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
} from 'lucide-react'
import { useAccountStore } from '../stores/account'
import type { AccountRecord } from '../types'
import { cn, formatDate, formatRelativeTime, maskSecret } from '../lib/utils'
import { autoConvert, convertFromAccountRecord, batchConvertToSub2api, type ConversionResult, type ExportFormat } from '../lib/credential-converter'
import { CredentialConverter } from './CredentialConverter'

type Tab = 'overview' | 'payment' | 'token' | 'credentials' | 'export' | 'cache'

const tabs: { id: Tab; label: string; icon: typeof UserRound }[] = [
  { id: 'overview', label: '账户概览', icon: UserRound },
  { id: 'payment', label: '菲区支付', icon: CreditCard },
  { id: 'token', label: '充值 Token', icon: FileJson2 },
  { id: 'credentials', label: '登录凭证', icon: KeyRound },
  { id: 'export', label: '凭证导出', icon: ArrowDownToLine },
  { id: 'cache', label: '原始缓存', icon: Database },
]

export function DetailPanel() {
  const [activeTab, setActiveTab] = useState<Tab>('overview')
  const [busyByAccount, setBusyByAccount] = useState<Record<string, 'browser' | 'refresh'>>({})
  const [showEdit, setShowEdit] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const accounts = useAccountStore((state) => state.accounts)
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const refreshAccount = useAccountStore((state) => state.refreshAccount)
  const archiveAccount = useAccountStore((state) => state.archiveAccount)
  const restoreAccount = useAccountStore((state) => state.restoreAccount)
  const account = accounts.find((item) => item.id === selectedAccountId)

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
      const result = await window.electronAPI.openChatGPTBrowser(targetId, cookie)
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
      else toast.error(`${targetEmail} 刷新失败，请查看账户状态`)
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
    setArchiving(true)
    try {
      const changed = restoring
        ? await restoreAccount(targetId)
        : await archiveAccount(targetId)
      if (!changed) throw new Error(restoring ? '恢复归档账户失败' : '归档账户失败')
      toast.success(restoring
        ? `${targetEmail} 已恢复到活跃列表`
        : `${targetEmail} 已归档，可在左侧“归档”中恢复`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '账户状态更新失败')
    } finally {
      setArchiving(false)
    }
  }

  const isArchived = account.status === 'archived'

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="border-b border-border bg-card px-6 pb-0 pt-4">
        <div className="flex items-start justify-between gap-5">
          <div className="flex min-w-0 items-center gap-4">
            <div className="grid h-10 w-10 shrink-0 place-items-center bg-slate-200 text-sm font-semibold text-slate-700">
              {(account.accountInfo?.name || account.email).slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <h2 className="truncate text-base font-semibold tracking-tight">{account.displayName || account.accountInfo?.name || account.email.split('@')[0]}</h2>
                <PlanBadge plan={account.accountInfo?.planType} />
                {isArchived && <span className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-semibold text-slate-500"><Archive className="h-3 w-3" />已归档</span>}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{account.email}</span>
                {account.group && <><span className="text-slate-300">·</span><span className="flex items-center gap-1"><Folder className="h-3 w-3" />{account.group}</span></>}
                <span className="text-slate-300">·</span>
                <span className="flex items-center gap-1"><Database className="h-3 w-3" />缓存于 {formatRelativeTime(account.updatedAt)}</span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <ActionButton icon={Pencil} label="编辑" onClick={() => setShowEdit(true)} />
            <ActionButton icon={isArchived ? ArchiveRestore : Archive} label={isArchived ? '恢复' : '归档'} onClick={() => void handleArchiveToggle()} loading={archiving} disabled={Boolean(busyByAccount[account.id])} title={isArchived ? '恢复到活跃列表' : '归档账户，保留全部本地数据'} />
            <ActionButton icon={RefreshCw} label="刷新" onClick={() => void handleRefresh()} loading={busyByAccount[account.id] === 'refresh'} disabled={isArchived || Boolean(busyByAccount[account.id] && busyByAccount[account.id] !== 'refresh')} title={isArchived ? '请先恢复归档账户' : '将重新请求接口并覆盖本地缓存'} />
            <ActionButton icon={Globe2} label="登录" onClick={() => void handleOpenBrowser()} loading={busyByAccount[account.id] === 'browser'} primary disabled={isArchived || !account.credentials?.refreshCookie || Boolean(busyByAccount[account.id] && busyByAccount[account.id] !== 'browser')} />
            <ActionButton icon={CreditCard} label="菲区支付" onClick={() => setActiveTab('payment')} disabled={isArchived || !account.credentials?.accessToken} />
          </div>
        </div>

        <nav className="mt-5 flex items-center gap-1">
          {tabs.map((tab) => {
            const Icon = tab.icon
            return (
              <button
                key={tab.id}
                className={cn(
                  'relative flex h-10 items-center gap-2 px-3 text-xs font-medium transition',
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

      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-[1080px]">
          {account.status === 'error' && <ErrorBanner account={account} />}
          {account.status === 'expired' && <ExpiredBanner />}
          {isArchived && <ArchivedBanner />}
          {activeTab === 'overview' && <Overview key={account.id} account={account} />}
          {activeTab === 'payment' && <PaymentLinkPanel key={account.id} account={account} />}
          {activeTab === 'token' && <RechargeTokenPanel key={account.id} account={account} />}
          {activeTab === 'credentials' && <CredentialsPanel key={account.id} account={account} />}
          {activeTab === 'export' && <CredentialExportPanel key={account.id} account={account} />}
          {activeTab === 'cache' && <RawCachePanel key={account.id} account={account} />}
        </div>
      </div>
      {showEdit && <EditAccountDialog account={account} onClose={() => setShowEdit(false)} />}
    </div>
  )
}

function PaymentLinkPanel({ account }: { account: AccountRecord }) {
  const [creating, setCreating] = useState(false)
  const createPaymentLink = useAccountStore((state) => state.createPaymentLink)
  const links = account.paymentLinks || []

  const generate = async () => {
    setCreating(true)
    try {
      const link = await createPaymentLink(account.id)
      toast.success('菲律宾区支付链接已生成')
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
      <section className="border border-border bg-card">
        <div className="grid grid-cols-[1fr_320px]">
          <div className="border-r border-border p-5">
            <div className="flex items-center gap-3">
              <div className="grid h-9 w-9 place-items-center border border-border bg-secondary text-slate-700">
                <CreditCard className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-semibold">菲律宾区 Checkout</h3>
                <p className="mt-1 text-xs text-muted-foreground">创建新的 ChatGPT Plus 月付支付会话</p>
              </div>
            </div>
            <dl className="mt-6 grid grid-cols-3 border-y border-border py-4">
              <PaymentSpec label="套餐" value="ChatGPT Plus" />
              <PaymentSpec label="地区" value="PH · Philippines" />
              <PaymentSpec label="币种" value="PHP" />
            </dl>
            <p className="mt-4 text-xs leading-5 text-muted-foreground">
              系统先向 ChatGPT 创建 Checkout Session，再获取 Stripe 托管地址。链接包含账户专属会话，请勿发送给无关人员。
            </p>
          </div>
          <div className="flex flex-col justify-between bg-slate-50 p-5">
            <div>
              <p className="text-xs font-semibold text-slate-800">生成规则</p>
              <ul className="mt-3 space-y-2 text-[11px] leading-5 text-muted-foreground">
                <li>每次生成一个新的支付会话</li>
                <li>建议生成后 30 分钟内使用</li>
                <li>仅创建订单，不会自动扣款</li>
              </ul>
            </div>
            <button
              className="mt-6 flex h-10 items-center justify-center gap-2 bg-primary px-4 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
              disabled={creating || account.status === 'archived' || !account.credentials?.accessToken}
              onClick={() => void generate()}
            >
              {creating ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
              {creating ? '正在创建…' : '生成菲区支付链接'}
            </button>
          </div>
        </div>
      </section>

      <section className="border border-border bg-card">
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
                      <span className="text-xs font-medium">Plus · PH / PHP</span>
                      <span className="text-[10px] text-muted-foreground">{link.source === 'stripe_hosted' ? 'Stripe 托管页' : 'ChatGPT 支付页'}</span>
                    </div>
                    <p className="mt-2 truncate font-mono text-[11px] text-slate-500">{link.url}</p>
                    <div className="mt-1.5 flex gap-4 text-[10px] text-muted-foreground">
                      <span>创建：{formatDate(link.createdAt)}</span>
                      <span>有效期：{formatDate(link.expiresAt)}</span>
                    </div>
                    {link.warning && <p className="mt-2 text-[10px] text-amber-700">{link.warning}</p>}
                  </div>
                  <div className="flex gap-2">
                    <button className="flex h-8 items-center gap-1.5 border border-border px-3 text-[11px] font-medium hover:bg-secondary" onClick={() => void copyText(link.url, '支付链接已复制')}>
                      <Copy className="h-3.5 w-3.5" />复制链接
                    </button>
                    <button className="flex h-8 items-center gap-1.5 bg-slate-900 px-3 text-[11px] font-medium text-white hover:bg-slate-800" onClick={() => void open(link.url)} disabled={expired}>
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

function Overview({ account }: { account: AccountRecord }) {
  const info = account.accountInfo
  if (!info) return <MissingData />
  const expiresSoon = info.expiresAt && Date.parse(info.expiresAt) - Date.now() < 24 * 60 * 60 * 1000

  return (
    <div className="space-y-5">
      <section className="grid grid-cols-4 divide-x divide-border border border-border bg-card">
        <Metric icon={BadgeCheck} label="当前套餐" value={(info.planType || 'free').toUpperCase()} tone="primary" />
        <Metric icon={ShieldCheck} label="邮箱状态" value={info.emailVerified ? '已验证' : '未验证'} tone={info.emailVerified ? 'success' : 'warning'} />
        <Metric icon={CalendarClock} label="Token 有效期" value={info.expiresAt ? formatRelativeTime(info.expiresAt) : '未知'} tone={expiresSoon ? 'warning' : 'default'} />
        <Metric icon={CloudDownload} label="数据来源" value="本地缓存" sub="打开页面不会请求接口" />
      </section>

      <section className="border border-border bg-card p-5">
        <SectionTitle title="基础信息" subtitle="导入账户时获取并保存的快照" />
        <div className="mt-5 grid grid-cols-2 gap-x-10 gap-y-5">
          <InfoRow icon={Mail} label="登录邮箱" value={info.email || account.email} copy />
          <InfoRow icon={UserRound} label="显示名称" value={info.name || '未返回'} />
          <InfoRow icon={UserRound} label="用户 ID" value={info.userId || '未返回'} mono copy />
          <InfoRow icon={UsersRound} label="账户 ID" value={info.accountId || '未返回'} mono copy />
          <InfoRow icon={Clock3} label="Token 签发时间" value={formatDate(info.issuedAt)} />
          <InfoRow icon={CalendarClock} label="Token 过期时间" value={formatDate(info.expiresAt)} />
        </div>
        {(account.displayName || account.group || account.note) && (
          <div className="mt-5 grid grid-cols-2 gap-3 border-t border-border pt-4">
            <CompactMetric label="账户别名" value={account.displayName || '—'} small />
            <CompactMetric label="所属分组" value={account.group || '未分组'} small />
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
        <div className="border border-border bg-card p-5">
          <SectionTitle title="凭证完整度" subtitle="本地生成充值 Token 所需字段" />
          <div className="mt-4 space-y-3">
            <Completeness label="Access Token" ready={Boolean(account.credentials?.accessToken)} />
            <Completeness label="Session Cookie" ready={Boolean(account.credentials?.refreshCookie)} />
            <Completeness label="账户身份信息" ready={Boolean(info.userId && info.accountId)} />
            <Completeness label="充值 Token" ready={Boolean(account.rechargeToken)} />
          </div>
        </div>
        <div className="border border-border bg-card p-5">
          <SectionTitle title="导入服务计费" subtitle="本次获取凭证时返回的额度信息" />
          <div className="mt-4 grid grid-cols-2 gap-3">
            <CompactMetric label="本次消耗" value={formatNumber(account.credentials?.billingInfo?.chargedCredits)} />
            <CompactMetric label="剩余额度" value={formatNumber(account.credentials?.billingInfo?.creditsBalance)} />
            <CompactMetric label="接口单价" value={formatNumber(account.credentials?.billingInfo?.unitPrice)} />
            <CompactMetric label="导入时间" value={formatDate(account.importedAt)} small />
          </div>
        </div>
      </section>

      {info.warnings && info.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
          <div className="flex gap-2"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><div><p className="font-semibold">部分远端信息获取失败，已使用 Token 声明补全</p><p className="mt-1 text-amber-700">{info.warnings.join('；')}</p></div></div>
        </div>
      )}
    </div>
  )
}

function RechargeTokenPanel({ account }: { account: AccountRecord }) {
  const [copied, setCopied] = useState(false)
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
      <div className="flex items-start justify-between border border-border bg-card p-4">
        <div>
          <h3 className="text-sm font-semibold">充值 Token</h3>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">导入时已生成并加密保存。格式兼容现有充值项目，复制不会发起网络请求。</p>
        </div>
        <button className="flex h-9 shrink-0 items-center gap-2 border border-slate-800 bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800" onClick={() => void copy()}>
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copied ? '已复制' : '复制完整 JSON'}
        </button>
      </div>

      <section className="overflow-hidden border border-border bg-slate-950">
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-3 text-xs text-slate-300">
          <span className="flex items-center gap-2"><Code2 className="h-3.5 w-3.5" />session.json</span>
          <span>{new Blob([json]).size.toLocaleString()} bytes</span>
        </div>
        <pre className="max-h-[560px] overflow-auto p-5 font-mono text-[11px] leading-6 text-slate-300">{json}</pre>
      </section>
    </div>
  )
}

function CredentialsPanel({ account }: { account: AccountRecord }) {
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const credentials = account.credentials
  if (!credentials) return <MissingData />
  const values = [
    ['Access Token', credentials.accessToken],
    ['Session Cookie', credentials.refreshCookie],
    ['Platform API Key', credentials.apiKey],
  ] as const

  return (
    <div className="space-y-4">
      <div className="border border-border bg-secondary/40 px-4 py-3 text-xs leading-5 text-muted-foreground">
        这些凭证已随账户库加密保存。仅在你需要调试或接入其他工具时查看、复制，请勿发送给不受信任的人。
      </div>
      {values.map(([label, value]) => value && (
        <section key={label} className="overflow-hidden border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-5 py-3">
            <div className="flex items-center gap-2 text-xs font-semibold"><KeyRound className="h-3.5 w-3.5 text-muted-foreground" />{label}</div>
            <div className="flex gap-1">
              <IconButton icon={revealed[label] ? EyeOff : Eye} title={revealed[label] ? '隐藏' : '显示'} onClick={() => setRevealed((state) => ({ ...state, [label]: !state[label] }))} />
              <IconButton icon={Copy} title="复制" onClick={() => void copyText(value, `${label} 已复制`)} />
            </div>
          </div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all bg-secondary/30 px-5 py-4 font-mono text-[11px] leading-6 text-slate-600">{revealed[label] ? value : maskSecret(value)}</pre>
        </section>
      ))}
    </div>
  )
}

function CredentialExportPanel({ account }: { account: AccountRecord }) {
  return <CredentialConverter initialAccountId={account.id} compact />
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
                  <li>Web Session 不含 OAuth refresh_token，Access Token 过期后需重新登录获取</li>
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
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div><h3 className="text-sm font-semibold">原始账户快照</h3><p className="mt-1 text-xs text-muted-foreground">仅展示非凭证类缓存，便于排查字段。</p></div>
        <button className="flex h-9 items-center gap-2 border border-border bg-card px-4 text-xs font-medium hover:bg-secondary" onClick={() => void copyText(cache, '原始缓存已复制')}><Copy className="h-3.5 w-3.5" />复制缓存</button>
      </div>
      <pre className="max-h-[620px] overflow-auto border border-border bg-slate-950 p-5 font-mono text-[11px] leading-6 text-slate-300">{cache}</pre>
    </div>
  )
}

function WelcomeState() {
  return (
    <div className="flex h-full items-center justify-center overflow-y-auto p-10">
      <div className="w-full max-w-xl border border-border bg-card">
        <div className="border-b border-border px-6 py-5">
          <h2 className="text-base font-semibold">未选择账户</h2>
          <p className="mt-1 text-xs text-muted-foreground">从左侧选择账户，或先导入一批账户。</p>
        </div>
        <div className="divide-y divide-border">
          <WelcomeRow number="01" title="导入账户" text="获取凭证和账户快照，并写入本地加密存储。" />
          <WelcomeRow number="02" title="日常使用" text="查看缓存信息、生成充值 Token 或直接登录。" />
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
    await updateAccountMetadata(account.id, { displayName, group, note, password })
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
          <EditField label="更新密码" icon={KeyRound} hint="留空则保持原密码；修改后建议点击“重新获取”验证">
            <input className="h-10 w-full rounded-xl border border-border bg-background px-3 text-xs outline-none focus:border-primary/40 focus:ring-4 focus:ring-primary/5" type="password" placeholder="不修改" value={password} onChange={(event) => setPassword(event.target.value)} />
          </EditField>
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
  return <button className={cn('flex h-8 items-center gap-1.5 border px-3 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45', primary ? 'border-slate-900 bg-slate-900 text-white hover:bg-slate-800' : 'border-border bg-card text-slate-700 hover:bg-secondary')} onClick={onClick} disabled={disabled || loading} title={title}>{loading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}{label}</button>
}

function PlanBadge({ plan }: { plan?: string }) {
  const value = (plan || 'unknown').toLowerCase()
  return <span className={cn('rounded-lg border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide', value === 'plus' && 'border-violet-200 bg-violet-50 text-violet-700', value === 'pro' && 'border-amber-200 bg-amber-50 text-amber-700', value === 'free' && 'border-slate-200 bg-slate-50 text-slate-600', value === 'unknown' && 'border-slate-200 text-slate-400')}>{value}</span>
}

function Metric({ icon: Icon, label, value, sub, tone = 'default' }: { icon: typeof UserRound; label: string; value: string; sub?: string; tone?: 'default' | 'primary' | 'success' | 'warning' }) {
  return <div className="min-w-0 p-4"><div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"><Icon className={cn('h-3.5 w-3.5', tone === 'primary' && 'text-primary', tone === 'success' && 'text-emerald-600', tone === 'warning' && 'text-amber-600')} />{label}</div><p className="mt-2 truncate text-sm font-semibold">{value}</p>{sub && <p className="mt-1 truncate text-[10px] text-muted-foreground">{sub}</p>}</div>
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
  return <button className="grid h-7 w-7 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground" onClick={onClick} title={title}><Icon className="h-3.5 w-3.5" /></button>
}

function ErrorBanner({ account }: { account: AccountRecord }) {
  return <div className="mb-4 flex gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700"><AlertTriangle className="h-4 w-4 shrink-0" /><div><p className="font-semibold">账户导入未完成</p><p className="mt-1">{account.error || '请点击右上角“重新获取”重试。'}</p></div></div>
}

function ExpiredBanner() {
  return <div className="mb-4 flex gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800"><Clock3 className="h-4 w-4 shrink-0" /><div><p className="font-semibold">本地 Access Token 已过期</p><p className="mt-1">历史信息仍可查看，充值或登录前请重新获取凭证。</p></div></div>
}

function ArchivedBanner() {
  return <div className="mb-4 flex gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700"><Archive className="h-4 w-4 shrink-0 text-slate-500" /><div><p className="font-semibold">该账户已归档</p><p className="mt-1">本地凭证、缓存和支付链接仍会保留；恢复后即可重新登录、刷新或创建支付链接。</p></div></div>
}

function MissingData({ message = '当前账户暂无完整信息，请点击右上角“重新获取”。' }: { message?: string }) {
  return <div className="grid min-h-80 place-items-center rounded-2xl border border-dashed border-border bg-card"><div className="text-center"><Database className="mx-auto h-7 w-7 text-slate-300" /><p className="mt-3 text-xs text-muted-foreground">{message}</p></div></div>
}

function formatNumber(value?: number) {
  return typeof value === 'number' ? value.toLocaleString('zh-CN') : '—'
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

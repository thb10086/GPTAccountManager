import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Download,
  FileJson2,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
  UsersRound,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import { useAccountStore } from '../stores/account'
import { useSettingsStore } from '../stores/settings'
import { cn, formatDate } from '../lib/utils'
import {
  convertFromAccountRecord,
  convertFromSession,
  createCredentialExportFiles,
  parseCredentialBatch,
  type BatchConversionItem,
  type ConversionResult,
  type ExportFormat,
} from '../lib/credential-converter'
import type { AccountRecord, CredentialSessionResult } from '../types'

type SourceMode = 'library' | 'paste' | 'session'
type LibraryScope = 'available' | 'all' | 'archived' | 'group'

interface CredentialConverterProps {
  initialAccountId?: string
  compact?: boolean
}

const formats: Array<{ id: ExportFormat; label: string; description: string }> = [
  { id: 'cpa', label: 'CPA', description: '适合桌面端与代理工具' },
  { id: 'sub2api', label: 'sub2api', description: '适合多账户统一导入' },
  { id: 'codex', label: 'Codex', description: '适合 Codex CLI 使用' },
]

const sourceLabels: Record<SourceMode, { label: string; icon: typeof UsersRound }> = {
  library: { label: '账户库', icon: UsersRound },
  paste: { label: '粘贴资料', icon: ClipboardPaste },
  session: { label: 'Session 登录码', icon: KeyRound },
}

export function CredentialConverter({ initialAccountId, compact = false }: CredentialConverterProps) {
  const accounts = useAccountStore((state) => state.accounts)
  const saveSessionCredential = useAccountStore((state) => state.saveSessionCredential)
  const completeOAuthCredentials = useAccountStore((state) => state.completeOAuthCredentials)
  const [source, setSource] = useState<SourceMode>('library')
  const [scope, setScope] = useState<LibraryScope>(initialAccountId ? 'all' : 'available')
  const [group, setGroup] = useState('')
  const [query, setQuery] = useState('')
  // 进入独立转换页时默认选中当前可用账户，确保批量导出入口开箱可用；
  // 账户详情内嵌时仍只选中当前账户，避免改变单账户操作习惯。
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(
    initialAccountId
      ? [initialAccountId]
      : accounts.filter((account) => account.status === 'ready' && account.credentials?.accessToken).map((account) => account.id)
  ))
  const [manualInput, setManualInput] = useState('')
  const [sessionInput, setSessionInput] = useState('')
  const [sessionItems, setSessionItems] = useState<BatchConversionItem[]>([])
  const [resolvedSessions, setResolvedSessions] = useState<CredentialSessionResult[]>([])
  const [resolving, setResolving] = useState(false)
  const [savingSessions, setSavingSessions] = useState(false)
  const [format, setFormat] = useState<ExportFormat>('cpa')
  const [activeId, setActiveId] = useState('')
  const [copied, setCopied] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [completingOAuth, setCompletingOAuth] = useState(false)
  const [oauthProgress, setOAuthProgress] = useState({ current: 0, total: 0 })

  useEffect(() => {
    if (initialAccountId) setSelectedIds(new Set([initialAccountId]))
  }, [initialAccountId])

  const groups = useMemo(() => [...new Set(accounts.map((account) => account.group?.trim()).filter(Boolean) as string[])].sort(), [accounts])
  const scopedAccounts = useMemo(() => accounts.filter((account) => {
    if (scope === 'available' && (account.status !== 'ready' || !account.credentials?.accessToken)) return false
    if (scope === 'archived' && account.status !== 'archived') return false
    if (scope === 'all' && account.status === 'archived') return false
    if (scope === 'group' && account.group !== group) return false
    const keyword = query.trim().toLowerCase()
    return !keyword || `${account.email} ${account.displayName || ''} ${account.group || ''}`.toLowerCase().includes(keyword)
  }).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)), [accounts, group, query, scope])

  const libraryItems = useMemo<BatchConversionItem[]>(() => accounts
    .filter((account) => selectedIds.has(account.id))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
    .map((account) => {
      const result = convertFromAccountRecord(account)
      return {
        id: account.id,
        label: account.email,
        result,
        error: result ? account.credentials?.oauthError || undefined : '账户缺少有效的 Access Token',
      }
    }), [accounts, selectedIds])
  const pastedItems = useMemo(() => parseCredentialBatch(manualInput), [manualInput])
  const items = source === 'library' ? libraryItems : source === 'paste' ? pastedItems : sessionItems
  const successful = items.filter((item): item is BatchConversionItem & { result: ConversionResult } => Boolean(item.result))
  const current = successful.find((item) => item.id === activeId) || successful[0]

  useEffect(() => {
    if (successful.length && !successful.some((item) => item.id === activeId)) setActiveId(successful[0].id)
  }, [activeId, successful])

  const toggleAccount = (id: string) => setSelectedIds((previous) => {
    const next = new Set(previous)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const selectVisible = () => setSelectedIds((previous) => {
    const next = new Set(previous)
    const allSelected = scopedAccounts.length > 0 && scopedAccounts.every((account) => next.has(account.id))
    for (const account of scopedAccounts) allSelected ? next.delete(account.id) : next.add(account.id)
    return next
  })

  const resolveSessions = async () => {
    if (!window.electronAPI?.resolveSessionToken) {
      toast.error('请在桌面客户端中补全 Session Token')
      return
    }
    const tokens = sessionInput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    if (!tokens.length) {
      toast.error('请粘贴至少一个 Session Token')
      return
    }
    setResolving(true)
    setSessionItems([])
    setResolvedSessions([])
    const output: BatchConversionItem[] = new Array(tokens.length)
    const resolved: CredentialSessionResult[] = []
    const proxy = useSettingsStore.getState().importSettings.proxy
    let cursor = 0
    const worker = async () => {
      while (cursor < tokens.length) {
        const index = cursor++
        const response = await window.electronAPI!.resolveSessionToken(tokens[index], proxy)
        if (response.success && response.data) resolved.push(response.data)
        const result = response.success && response.data ? convertFromSession(response.data) : null
        output[index] = {
          id: `session-${index}`,
          label: result?.meta.email || `Session ${index + 1}`,
          result,
          error: result ? undefined : response.error || 'Session Token 无法补全',
        }
        setSessionItems([...output.filter(Boolean)])
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, tokens.length) }, () => worker()))
    setResolving(false)
    setResolvedSessions(resolved)
    const successCount = output.filter((item) => item?.result).length
    if (successCount) toast.success(`成功补全 ${successCount} 个 Session Token`)
    if (successCount < tokens.length) toast.error(`${tokens.length - successCount} 个 Session Token 补全失败`)
  }

  const saveResolvedSessions = async () => {
    if (!resolvedSessions.length) return
    setSavingSessions(true)
    try {
      for (const session of resolvedSessions) await saveSessionCredential(session)
      toast.success(`已将 ${resolvedSessions.length} 个账户保存到本地账户库`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存到账户库失败')
    } finally {
      setSavingSessions(false)
    }
  }

  const exportFiles = useMemo(() => createCredentialExportFiles(successful.map((item) => item.result), format), [format, successful])
  const blockedCount = successful.filter((item) => item.result.readiness[format].status === 'blocked').length
  const partialCount = successful.filter((item) => item.result.readiness[format].status === 'partial').length
  const incompleteOAuthIds = useMemo(() => accounts
    .filter((account) => {
      if (!selectedIds.has(account.id) || account.status === 'archived') return false
      const converted = convertFromAccountRecord(account)
      return !converted || converted.readiness.cpa.status !== 'ready'
    })
    .map((account) => account.id), [accounts, selectedIds])

  const completeSelectedOAuth = async () => {
    if (!incompleteOAuthIds.length) {
      toast.success('所选账户的 OAuth 凭证已完整')
      return
    }
    setCompletingOAuth(true)
    setOAuthProgress({ current: 0, total: incompleteOAuthIds.length })
    let succeeded = 0
    const failures: string[] = []
    try {
      // Mailbox waiters may run concurrently; the embedded engine separately
      // caps OpenAI bootstrap/OTP sends, so a slow mailbox never blocks the rest.
      const concurrency = Math.min(
        useSettingsStore.getState().importSettings.concurrency,
        incompleteOAuthIds.length
      )
      let cursor = 0
      const worker = async () => {
        while (cursor < incompleteOAuthIds.length) {
          const id = incompleteOAuthIds[cursor++]
          if (await completeOAuthCredentials(id)) {
            succeeded += 1
          } else {
            const latest = useAccountStore.getState().accounts.find((account) => account.id === id)
            failures.push(`${latest?.email || id}：${latest?.credentials?.oauthError || '纯协议 OAuth 补全失败'}`)
          }
          setOAuthProgress((value) => ({ ...value, current: value.current + 1 }))
        }
      }
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
      if (succeeded) toast.success(`已补全 ${succeeded} 个账户的 OAuth 凭证`)
      if (failures.length) {
        toast.error(failures.length === 1 ? failures[0] : `${failures.length} 个账户未能补全；首个原因：${failures[0]}`)
      }
    } finally {
      setCompletingOAuth(false)
    }
  }

  const copyResults = async () => {
    if (!exportFiles.length) {
      toast.error('没有符合当前格式要求的结果')
      return
    }
    const content = exportFiles.length === 1
      ? exportFiles[0].content
      : JSON.stringify(successful.filter((item) => item.result.readiness[format].status !== 'blocked').map((item) => JSON.parse(item.result[format])), null, 2)
    const ok = await copyText(content)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
    toast.success(exportFiles.length === 1 ? '转换结果已复制' : `已复制 ${exportFiles.length} 条转换结果`)
  }

  const downloadResults = async () => {
    if (!exportFiles.length) {
      toast.error('没有符合当前格式要求的结果')
      return
    }
    setExporting(true)
    try {
      if (window.electronAPI?.exportCredentialFiles) {
        const result = await window.electronAPI.exportCredentialFiles(exportFiles, `gpt-${format}-credentials`)
        if (!result.success) throw new Error(result.error || '保存文件失败')
        if (!result.data?.canceled) toast.success(`已导出 ${result.data?.count || exportFiles.length} 个文件`)
      } else {
        const file = exportFiles.length === 1
          ? exportFiles[0]
          : { name: `gpt-${format}-credentials.json`, content: JSON.stringify(successful.map((item) => JSON.parse(item.result[format])), null, 2) }
        const url = URL.createObjectURL(new Blob([file.content], { type: 'application/json' }))
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = file.name
        anchor.click()
        URL.revokeObjectURL(url)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导出失败')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className={cn('mx-auto w-full space-y-5', compact ? 'max-w-none' : 'max-w-[1320px]')}>
      {!compact && (
        <header className="flex items-end justify-between">
          <div>
            <p className="text-[11px] font-medium text-slate-500">格式转换与导出</p>
            <h1 className="mt-1.5 text-2xl font-semibold text-slate-950">凭证转换</h1>
            <p className="mt-2 text-sm text-muted-foreground">选择账户或粘贴凭证，转换后直接复制或保存。</p>
          </div>
        </header>
      )}

      {!compact && <div className="grid grid-cols-[1fr_auto_1fr_auto_1fr] items-center rounded-xl border border-border bg-white p-3"><WorkflowStep number="1" title="选择来源" text="账户库或手动粘贴" active /><ArrowRight className="h-4 w-4 text-slate-300" /><WorkflowStep number="2" title="选择格式" text="设置输出结构" active={successful.length > 0} /><ArrowRight className="h-4 w-4 text-slate-300" /><WorkflowStep number="3" title="导出结果" text="复制或保存文件" active={exportFiles.length > 0} /></div>}

      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex gap-1 rounded-xl bg-secondary p-1">
            {(Object.keys(sourceLabels) as SourceMode[]).map((id) => {
              const Icon = sourceLabels[id].icon
              return <button key={id} onClick={() => setSource(id)} className={cn('flex h-8 items-center gap-2 px-3 text-xs font-medium transition', source === id ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}><Icon className="h-3.5 w-3.5" />{sourceLabels[id].label}</button>
            })}
          </div>
          <p className="text-[11px] text-muted-foreground">支持账户库批量导出 CPA / sub2api / Codex、批量资料和 Session 登录码</p>
        </div>

        {source === 'library' && (
          <div className={cn('grid', compact ? 'grid-cols-1' : 'grid-cols-[320px_1fr]')}>
            <div className="border-r border-border bg-secondary/20 p-4">
              <div className="grid grid-cols-2 gap-2">
                {([
                  ['available', '当前可用'], ['all', '全部活跃'], ['archived', '归档'], ['group', '按分组'],
                ] as Array<[LibraryScope, string]>).map(([id, label]) => <button key={id} className={cn('h-8 rounded-lg border text-[11px] font-medium', scope === id ? 'border-primary bg-primary text-white shadow-sm' : 'border-border bg-white hover:bg-secondary')} onClick={() => setScope(id)}>{label}</button>)}
              </div>
              {scope === 'group' && <select className="mt-3 h-9 w-full border border-border bg-background px-2 text-xs" value={group} onChange={(event) => setGroup(event.target.value)}><option value="">选择分组</option>{groups.map((value) => <option key={value}>{value}</option>)}</select>}
              <label className="relative mt-3 block"><Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" /><input className="h-9 w-full border border-border bg-background pl-9 pr-3 text-xs outline-none focus:border-primary" placeholder="搜索账户" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
              <button className="mt-3 h-8 w-full border border-border text-[11px] font-medium hover:bg-secondary" onClick={selectVisible}>{scopedAccounts.length > 0 && scopedAccounts.every((account) => selectedIds.has(account.id)) ? '取消当前范围' : '选择当前范围'} · {scopedAccounts.length}</button>
            </div>
            <div className="max-h-64 overflow-auto divide-y divide-border">
              {scopedAccounts.length ? scopedAccounts.map((account) => <AccountChoice key={account.id} account={account} checked={selectedIds.has(account.id)} onToggle={() => toggleAccount(account.id)} />) : <Empty message="当前范围没有账户" />}
            </div>
          </div>
        )}

        {source === 'paste' && (
          <div className="p-5">
            <div className="mb-3 flex items-center justify-between"><div><p className="text-xs font-semibold">粘贴一条或多条凭证</p><p className="mt-1 text-[11px] text-muted-foreground">支持 JSON 数组、完整 sub2api JSON、逐行 Access Token，以及 邮箱----Access Token。</p></div>{manualInput && <button className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-red-600" onClick={() => setManualInput('')}><Trash2 className="h-3.5 w-3.5" />清空敏感输入</button>}</div>
            <textarea className="h-44 w-full resize-none rounded-xl border border-border bg-slate-950 p-4 font-mono text-[11px] leading-6 text-slate-200 outline-none focus:border-primary" value={manualInput} onChange={(event) => setManualInput(event.target.value)} placeholder={'粘贴账户资料或导出 JSON\n也可以每行粘贴一个访问凭证'} />
          </div>
        )}

        {source === 'session' && (
          <div className="p-5">
            <div className="mb-3"><p className="text-xs font-semibold">通过 Session 登录码补全账户资料</p><p className="mt-1 text-[11px] text-muted-foreground">每行一个登录码。系统只在本次操作中读取，不会自动保存到账户库。</p></div>
            <textarea className="h-32 w-full resize-none rounded-xl border border-border bg-background p-4 font-mono text-[11px] leading-6 outline-none focus:border-primary" value={sessionInput} onChange={(event) => setSessionInput(event.target.value)} placeholder="每行一个 Session 登录码" disabled={resolving} />
            <div className="mt-3 flex items-center justify-between"><p className="flex items-center gap-2 text-[11px] text-amber-700"><ShieldAlert className="h-3.5 w-3.5" />此步骤需要联网验证登录状态</p><div className="flex gap-2">{resolvedSessions.length > 0 && <button className="flex h-9 items-center gap-2 rounded-xl border border-border px-4 text-xs font-medium disabled:opacity-50" disabled={savingSessions} onClick={() => void saveResolvedSessions()}>{savingSessions ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <UsersRound className="h-4 w-4" />}保存到账户库</button>}<button className="flex h-9 items-center gap-2 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white disabled:opacity-50" disabled={resolving || !sessionInput.trim()} onClick={() => void resolveSessions()}>{resolving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}{resolving ? '正在检查' : '检查并转换'}</button></div></div>
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex gap-2">{formats.map((item) => <button key={item.id} className={cn('border px-3 py-2 text-left transition', format === item.id ? 'border-slate-900 bg-slate-900 text-white' : 'border-border hover:bg-secondary')} onClick={() => setFormat(item.id)}><span className="block text-xs font-semibold">{item.label}</span><span className={cn('mt-0.5 block text-[9px]', format === item.id ? 'text-slate-300' : 'text-muted-foreground')}>{item.description}</span></button>)}</div>
          <div className="flex items-center gap-2">{source === 'library' && (format === 'cpa' || format === 'sub2api') && incompleteOAuthIds.length > 0 && <button className="flex h-9 items-center gap-2 border border-amber-300 bg-amber-50 px-3 text-xs font-medium text-amber-800 disabled:opacity-40" disabled={completingOAuth} onClick={() => void completeSelectedOAuth()}>{completingOAuth ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}{completingOAuth ? `正在补全 ${oauthProgress.current}/${oauthProgress.total}` : `补全 OAuth · ${incompleteOAuthIds.length}`}</button>}<button className="flex h-9 items-center gap-2 border border-border px-3 text-xs font-medium disabled:opacity-40" disabled={!exportFiles.length} onClick={() => void copyResults()}>{copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}{copied ? '已复制' : `复制${format.toUpperCase()}${successful.length > 1 ? ` · ${successful.length}` : ''}`}</button><button className="flex h-9 items-center gap-2 bg-primary px-4 text-xs font-semibold text-white disabled:opacity-40" disabled={!exportFiles.length || exporting} onClick={() => void downloadResults()}>{exporting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}{format === 'sub2api' ? '导出 sub2api JSON' : format === 'cpa' ? '批量导出 CPA' : '导出 Codex auth.json'}</button></div>
        </div>

        <div className="grid grid-cols-4 divide-x divide-border border-b border-border bg-secondary/30">
          <Metric label="输入" value={String(items.length)} />
          <Metric label="可转换" value={String(successful.length - blockedCount)} tone="success" />
          <Metric label="有限可用" value={String(partialCount)} tone="warning" />
          <Metric label="阻止/失败" value={String(blockedCount + items.filter((item) => !item.result).length)} tone="danger" />
        </div>

        {!items.length ? <Empty message={source === 'library' ? '选择账户后查看转换结果' : '输入凭证后将在这里显示逐条校验结果'} /> : (
          <div className={cn('grid min-h-[360px]', compact ? 'grid-cols-[230px_1fr]' : 'grid-cols-[360px_1fr]')}>
            <div className="max-h-[520px] overflow-auto border-r border-border divide-y divide-border">
              {items.map((item) => {
                const readiness = item.result?.readiness[format]
                return <button key={item.id} onClick={() => item.result && setActiveId(item.id)} className={cn('flex w-full items-start gap-3 px-4 py-3 text-left', current?.id === item.id ? 'bg-blue-50' : 'hover:bg-secondary/60')}><StatusIcon status={!item.result ? 'blocked' : readiness!.status} /><span className="min-w-0 flex-1"><span className="block truncate text-xs font-semibold">{item.label}</span><span className="mt-1 block truncate text-[10px] text-muted-foreground">{item.error || readiness?.messages[0] || '字段完整，可以直接导出'}</span></span></button>
              })}
            </div>
            {current ? <ResultPreview result={current.result} format={format} /> : <Empty message="选择一条成功识别的凭证查看预览" />}
          </div>
        )}
      </section>
    </div>
  )
}

function AccountChoice({ account, checked, onToggle }: { account: AccountRecord; checked: boolean; onToggle: () => void }) {
  return <button className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-secondary/60" onClick={onToggle}><span className={cn('grid h-4 w-4 place-items-center border', checked ? 'border-primary bg-primary text-white' : 'border-slate-300')}>{checked && <Check className="h-3 w-3" />}</span><span className="min-w-0 flex-1"><span className="block truncate text-xs font-medium">{account.email}</span><span className="mt-0.5 block text-[10px] text-muted-foreground">{account.group || '未分组'} · {account.status === 'ready' ? '可用' : account.status === 'archived' ? '已归档' : account.status}</span></span></button>
}

function ResultPreview({ result, format }: { result: ConversionResult; format: ExportFormat }) {
  const readiness = result.readiness[format]
  return <div className="min-w-0">
    <div className="grid grid-cols-4 gap-4 border-b border-border px-5 py-4"><Meta label="邮箱" value={result.meta.email || '未知'} /><Meta label="账户 ID" value={result.meta.accountId || '缺失'} /><Meta label="套餐" value={result.meta.planType} /><Meta label="过期时间" value={result.meta.expiresAt ? formatDate(result.meta.expiresAt) : '未知'} /></div>
    {readiness.messages.length > 0 && <div className={cn('mx-5 mt-4 flex gap-2 border px-3 py-2 text-[11px]', readiness.status === 'blocked' ? 'border-red-200 bg-red-50 text-red-700' : 'border-amber-200 bg-amber-50 text-amber-800')}><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{readiness.messages.join('；')}</span></div>}
    <div className="m-5 overflow-hidden bg-slate-950"><div className="flex items-center justify-between border-b border-white/10 px-4 py-2 text-[10px] text-slate-400"><span className="flex items-center gap-2"><FileJson2 className="h-3.5 w-3.5" />{format === 'sub2api' ? 'sub2api-import.json' : 'auth.json'}</span><span>{new Blob([result[format]]).size.toLocaleString()} bytes</span></div><pre className="max-h-[330px] overflow-auto p-4 font-mono text-[10px] leading-5 text-slate-300">{result[format]}</pre></div>
  </div>
}

function StatusIcon({ status }: { status: 'ready' | 'partial' | 'blocked' }) {
  return status === 'ready' ? <CheckCircle2 className="mt-0.5 h-4 w-4 text-emerald-600" /> : status === 'partial' ? <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-600" /> : <XCircle className="mt-0.5 h-4 w-4 text-red-600" />
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: 'success' | 'warning' | 'danger' }) {
  return <div className="px-5 py-3"><p className="text-[10px] text-muted-foreground">{label}</p><p className={cn('mt-1 text-lg font-semibold tabular-nums', tone === 'success' && 'text-emerald-700', tone === 'warning' && 'text-amber-700', tone === 'danger' && 'text-red-700')}>{value}</p></div>
}

function WorkflowStep({ number, title, text, active }: { number: string; title: string; text: string; active?: boolean }) {
  return <div className="flex items-center gap-3 px-3"><span className={cn('grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-semibold', active ? 'bg-blue-600 text-white' : 'bg-secondary text-muted-foreground')}>{number}</span><span><span className="block text-xs font-semibold text-slate-800">{title}</span><span className="mt-0.5 block text-[10px] text-muted-foreground">{text}</span></span></div>
}

function Meta({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><p className="text-[10px] text-muted-foreground">{label}</p><p className="mt-1 truncate text-[11px] font-medium">{value}</p></div>
}

function Empty({ message }: { message: string }) {
  return <div className="grid min-h-40 place-items-center p-8"><p className="text-center text-xs text-muted-foreground">{message}</p></div>
}

async function copyText(content: string) {
  try {
    if (window.electronAPI) {
      const result = await window.electronAPI.copyText(content)
      if (!result.success) throw new Error(result.error || '复制失败')
    } else {
      await navigator.clipboard.writeText(content)
    }
    return true
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '复制失败')
    return false
  }
}

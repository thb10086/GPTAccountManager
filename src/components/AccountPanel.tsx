import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Download,
  Folder,
  LoaderCircle,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react'
import { useAccountStore } from '../stores/account'
import { useSettingsStore } from '../stores/settings'
import type { AccountExportScope, AccountRecord, AccountStatus } from '../types'
import { cn, formatRelativeTime } from '../lib/utils'

type Filter = 'active' | 'ready' | 'attention' | 'archived'

export function AccountPanel() {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('active')
  const [groupFilter, setGroupFilter] = useState('all')
  const [showImport, setShowImport] = useState(false)
  const [showExport, setShowExport] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<AccountRecord | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [showArchiveAll, setShowArchiveAll] = useState(false)
  const [archivingAll, setArchivingAll] = useState(false)
  const [archiveActionId, setArchiveActionId] = useState<string | null>(null)
  const [selectedArchivedIds, setSelectedArchivedIds] = useState<Set<string>>(new Set())
  const [pendingBatchDeleteIds, setPendingBatchDeleteIds] = useState<string[]>([])
  const accounts = useAccountStore((state) => state.accounts)
  const importProgress = useAccountStore((state) => state.importProgress)
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const selectAccount = useAccountStore((state) => state.selectAccount)
  const removeAccount = useAccountStore((state) => state.removeAccount)
  const removeAccounts = useAccountStore((state) => state.removeAccounts)
  const archiveAccount = useAccountStore((state) => state.archiveAccount)
  const restoreAccount = useAccountStore((state) => state.restoreAccount)
  const archiveAllAccounts = useAccountStore((state) => state.archiveAllAccounts)

  const activeCount = accounts.filter((account) => account.status !== 'archived').length
  const readyCount = accounts.filter((account) => account.status === 'ready').length
  const attentionCount = accounts.filter((account) => ['expired', 'error'].includes(account.status)).length
  const archivedCount = accounts.filter((account) => account.status === 'archived').length
  const groups = useMemo(
    () => [...new Set(accounts.map((account) => account.group?.trim()).filter(Boolean) as string[])].sort(),
    [accounts]
  )
  const visibleAccounts = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    return accounts.filter((account) => {
      const matchesSearch = !normalizedQuery ||
        account.email.toLowerCase().includes(normalizedQuery) ||
        account.displayName?.toLowerCase().includes(normalizedQuery) ||
        account.group?.toLowerCase().includes(normalizedQuery) ||
        account.note?.toLowerCase().includes(normalizedQuery) ||
        account.accountInfo?.name?.toLowerCase().includes(normalizedQuery) ||
        account.accountInfo?.accountId?.toLowerCase().includes(normalizedQuery)
      const matchesFilter = (filter === 'active' && account.status !== 'archived') ||
        (filter === 'ready' && account.status === 'ready') ||
        (filter === 'attention' && ['expired', 'error'].includes(account.status)) ||
        (filter === 'archived' && account.status === 'archived')
      const matchesGroup = groupFilter === 'all' || account.group === groupFilter
      return matchesSearch && matchesFilter && matchesGroup
    })
  }, [accounts, filter, groupFilter, query])
  const visibleArchivedIds = useMemo(
    () => visibleAccounts.filter((account) => account.status === 'archived').map((account) => account.id),
    [visibleAccounts]
  )
  const allVisibleArchivedSelected = visibleArchivedIds.length > 0 && visibleArchivedIds.every((id) => selectedArchivedIds.has(id))

  useEffect(() => {
    const archivedIds = new Set(accounts.filter((account) => account.status === 'archived').map((account) => account.id))
    setSelectedArchivedIds((current) => new Set([...current].filter((id) => archivedIds.has(id))))
  }, [accounts])

  useEffect(() => {
    setSelectedArchivedIds(new Set())
  }, [filter, groupFilter, query])

  useEffect(() => {
    if (visibleAccounts.some((account) => account.id === selectedAccountId)) return
    selectAccount(visibleAccounts[0]?.id || null)
  }, [selectedAccountId, selectAccount, visibleAccounts])

  const toggleArchivedSelection = (id: string) => {
    setSelectedArchivedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllVisibleArchived = () => {
    setSelectedArchivedIds((current) => {
      const next = new Set(current)
      if (allVisibleArchivedSelected) visibleArchivedIds.forEach((id) => next.delete(id))
      else visibleArchivedIds.forEach((id) => next.add(id))
      return next
    })
  }

  const handleDelete = async (account: AccountRecord) => {
    setPendingDelete(account)
  }

  const handleArchiveToggle = async (account: AccountRecord) => {
    if (account.status === 'importing') return
    setArchiveActionId(account.id)
    try {
      const restored = account.status === 'archived'
      const changed = restored
        ? await restoreAccount(account.id)
        : await archiveAccount(account.id)
      if (!changed) throw new Error(restored ? '恢复归档账户失败' : '归档账户失败')
      toast.success(restored
        ? `${account.email} 已恢复到活跃列表`
        : `${account.email} 已归档，可在“归档”中恢复`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '账户状态更新失败')
    } finally {
      setArchiveActionId(null)
    }
  }

  const confirmArchiveAll = async () => {
    setArchivingAll(true)
    try {
      const count = await archiveAllAccounts()
      if (!count) {
        toast.message('没有可归档的活跃账户')
        return
      }
      setFilter('archived')
      toast.success(`已归档 ${count} 个账户，可随时恢复`)
      setShowArchiveAll(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量归档失败')
    } finally {
      setArchivingAll(false)
    }
  }

  const handleExport = async (scope: AccountExportScope) => {
    if (!window.electronAPI) {
      toast.error('请在桌面客户端中导出 TXT')
      return
    }
    const scopedAccounts = accounts.filter((account) =>
      scope === 'all' ||
      (scope === 'available' && account.status === 'ready') ||
      (scope === 'archived' && account.status === 'archived')
    )
    if (!scopedAccounts.length) {
      toast.error(scope === 'available' ? '当前没有可用账户' : scope === 'archived' ? '当前没有归档账户' : '当前没有账户')
      return
    }
    setExporting(true)
    try {
      const orderedAccounts = [...scopedAccounts].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      const result = await window.electronAPI.exportAccountsText(orderedAccounts, scope)
      if (!result.success || !result.data) throw new Error(result.error || '导出 TXT 失败')
      if (result.data.canceled) return
      const scopeLabel = scope === 'all' ? '全部账户' : scope === 'available' ? '当前可用账户' : '归档账户'
      toast.success(`已按导入顺序导出 ${result.data.count} 个${scopeLabel}`)
      setShowExport(false)
      const missing = []
      if (result.data.missingPassword) missing.push(`${result.data.missingPassword} 个缺少密码`)
      if (result.data.missingAccessToken) missing.push(`${result.data.missingAccessToken} 个缺少 Access Token`)
      if (missing.length) toast.warning(`导出完成：${missing.join('，')}，对应字段已留空`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导出 TXT 失败')
    } finally {
      setExporting(false)
    }
  }

  const confirmDelete = async () => {
    if (!pendingDelete) return
    const account = pendingDelete
    setDeleting(true)
    try {
      await removeAccount(account.id)
      setPendingDelete(null)
      toast.success(account.status === 'archived' ? '归档账户已永久删除' : '账户已从本地永久删除')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '账户删除失败')
    } finally {
      setDeleting(false)
    }
  }

  const confirmBatchDelete = async () => {
    if (!pendingBatchDeleteIds.length) return
    setDeleting(true)
    try {
      const count = await removeAccounts(pendingBatchDeleteIds)
      setSelectedArchivedIds(new Set())
      setPendingBatchDeleteIds([])
      toast.success(`已永久删除 ${count} 个归档账户`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量删除失败')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border bg-card">
        <div className="flex items-center justify-between px-5 py-4">
          <div>
            <h1 className="text-sm font-semibold tracking-tight">账户</h1>
            <p className="mt-0.5 text-[10px] text-muted-foreground">GPT Account Manager</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              className="flex h-8 items-center gap-1.5 whitespace-nowrap border border-border bg-card px-3 text-[11px] font-medium text-slate-700 transition hover:border-slate-400 hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-45"
              onClick={() => setShowExport(true)}
              title="选择导出全部、可用或归档账户"
              disabled={!accounts.length || exporting}
            >
              {exporting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              导出
            </button>
            <button
              className="flex h-8 items-center gap-1.5 whitespace-nowrap border border-border bg-card px-3 text-[11px] font-medium text-slate-700 transition hover:border-slate-400 hover:bg-secondary"
              onClick={() => setShowImport(true)}
              title="导入账户"
            >
              {importProgress.running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              {importProgress.running ? `${importProgress.current}/${importProgress.total}` : '导入'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-4 border-t border-border">
          <Stat value={activeCount} label="活跃" active={filter === 'active'} onClick={() => setFilter('active')} />
          <Stat value={readyCount} label="可用" active={filter === 'ready'} onClick={() => setFilter('ready')} tone="success" />
          <Stat value={attentionCount} label="待处理" active={filter === 'attention'} onClick={() => setFilter('attention')} tone="warning" />
          <Stat value={archivedCount} label="归档" active={filter === 'archived'} onClick={() => setFilter('archived')} tone="muted" />
        </div>
      </div>

      <div className="px-3 py-3">
        <label className="relative block">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/70" />
          <input
            className="h-9 w-full border border-border bg-card pl-9 pr-9 text-xs outline-none transition placeholder:text-muted-foreground/70 focus:border-primary/50"
            placeholder="搜索邮箱、昵称或账户 ID"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={() => setQuery('')}
              title="清空搜索"
              aria-label="清空搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </label>
        {groups.length > 0 && (
          <label className="relative mt-2 block">
            <Folder className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70" />
            <select
              className="h-8 w-full appearance-none border border-border bg-card pl-9 pr-8 text-[11px] text-slate-600 outline-none focus:border-primary/50"
              value={groupFilter}
              onChange={(event) => setGroupFilter(event.target.value)}
            >
              <option value="all">全部分组</option>
              {groups.map((group) => <option key={group} value={group}>{group}</option>)}
            </select>
            <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          </label>
        )}
        {filter === 'archived' && archivedCount > 0 && (
          <div className="mt-2 flex h-9 items-center justify-between border border-border bg-card px-3 text-[10px]">
            <label className="flex cursor-pointer items-center gap-2 text-slate-600">
              <input
                className="h-3.5 w-3.5 accent-slate-700"
                type="checkbox"
                aria-label="全选当前归档结果"
                checked={allVisibleArchivedSelected}
                onChange={toggleAllVisibleArchived}
              />
              {selectedArchivedIds.size ? `已选 ${selectedArchivedIds.size}` : `当前 ${visibleArchivedIds.length} 个`}
            </label>
            <button
              className="flex items-center gap-1.5 font-semibold text-red-600 transition hover:text-red-700 disabled:cursor-not-allowed disabled:text-slate-300"
              disabled={!selectedArchivedIds.size || deleting}
              onClick={() => setPendingBatchDeleteIds([...selectedArchivedIds])}
            >
              <Trash2 className="h-3.5 w-3.5" />删除选中
            </button>
          </div>
        )}
        {filter === 'active' && activeCount > 0 && (
          <div className="mt-2 flex h-9 items-center justify-between border border-border bg-card px-3 text-[10px]">
            <span className="text-slate-500">共 {activeCount} 个活跃账户</span>
            <button
              className="flex items-center gap-1.5 font-semibold text-amber-700 transition hover:text-amber-800 disabled:cursor-not-allowed disabled:text-slate-300"
              onClick={() => setShowArchiveAll(true)}
              disabled={importProgress.running || archivingAll}
            >
              {archivingAll ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Archive className="h-3.5 w-3.5" />}归档全部
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-3 pb-4">
        {visibleAccounts.length ? (
          <div className="space-y-px">
            {visibleAccounts.map((account) => (
              <div
                key={account.id}
                className={cn(
                  'group relative flex w-full items-center gap-3 border-l-2 border-y-0 border-r-0 px-3 py-2.5 text-left transition',
                  selectedAccountId === account.id
                    ? 'border-l-primary bg-blue-50/70'
                    : 'border-l-transparent hover:bg-card'
                )}
              >
                {account.status === 'archived' && (
                  <input
                    className="h-3.5 w-3.5 shrink-0 accent-slate-700"
                    type="checkbox"
                    aria-label={`选择归档账户 ${account.email}`}
                    checked={selectedArchivedIds.has(account.id)}
                    onClick={(event) => event.stopPropagation()}
                    onChange={() => toggleArchivedSelection(account.id)}
                  />
                )}
                <button className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/30" onClick={() => selectAccount(account.id)}>
                  <AccountAvatar account={account} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate text-xs font-semibold text-foreground">{account.displayName || account.email}</p>
                      {account.accountInfo?.planType && (
                        <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-slate-500">
                          {account.accountInfo.planType}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                      <StatusDot status={account.status} />
                      <span>{statusLabel(account.status)}</span>
                      <span>·</span>
                      <span>{formatRelativeTime(account.updatedAt)}</span>
                    </div>
                    {(account.displayName || account.group) && (
                      <p className="mt-1 truncate text-[10px] text-muted-foreground/80">
                        {account.group ? `${account.group} · ` : ''}{account.email}
                      </p>
                    )}
                    {account.status === 'error' && account.error && (
                      <p className="mt-1 truncate text-[10px] text-destructive">{account.error}</p>
                    )}
                  </div>
                </button>
                <button
                  className="absolute right-10 top-2 grid h-7 w-7 place-items-center rounded-lg bg-card text-muted-foreground opacity-0 shadow-sm ring-1 ring-border transition hover:text-primary focus:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
                  onClick={() => void handleArchiveToggle(account)}
                  title={account.status === 'archived' ? '恢复账户' : '归档账户'}
                  aria-label={account.status === 'archived' ? '恢复账户' : '归档账户'}
                  disabled={account.status === 'importing' || archiveActionId === account.id}
                >
                  {archiveActionId === account.id
                    ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    : account.status === 'archived'
                      ? <ArchiveRestore className="h-3.5 w-3.5" />
                      : <Archive className="h-3.5 w-3.5" />}
                </button>
                <button
                  className="absolute right-2 top-2 grid h-7 w-7 place-items-center rounded-lg bg-card text-muted-foreground opacity-0 shadow-sm ring-1 ring-border transition hover:text-destructive focus:opacity-100 group-hover:opacity-100"
                  onClick={() => void handleDelete(account)}
                  title={account.status === 'archived' ? '永久删除归档账户' : '删除账户'}
                  aria-label={account.status === 'archived' ? `永久删除归档账户 ${account.email}` : `删除账户 ${account.email}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <EmptyList
            hasAccounts={accounts.length > 0}
            onImport={() => setShowImport(true)}
            archivedOnly={filter === 'active' && activeCount === 0 && archivedCount > 0 && !query && groupFilter === 'all'}
            onShowArchived={() => setFilter('archived')}
          />
        )}
      </div>

      {importProgress.running && (
        <button className="w-full border-t border-border bg-blue-50/60 px-4 py-3 text-left" onClick={() => setShowImport(true)}>
          <div className="flex items-center justify-between text-[10px]">
            <span className="flex items-center gap-2 font-medium text-primary"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />后台异步导入 · {importProgress.active} 项处理中</span>
            <span className="tabular-nums text-muted-foreground">{importProgress.current}/{importProgress.total}</span>
          </div>
          <div className="mt-2 h-1 overflow-hidden bg-blue-100">
            <div className="h-full bg-primary transition-all" style={{ width: `${importProgress.total ? importProgress.current / importProgress.total * 100 : 0}%` }} />
          </div>
        </button>
      )}

      <div className="border-t border-border px-4 py-3">
        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          凭证由系统安全存储加密，仅保存在本机
        </div>
      </div>

      {showImport && <ImportDialog onClose={() => setShowImport(false)} />}
      {showExport && (
        <ExportDialog
          total={accounts.length}
          available={readyCount}
          archived={archivedCount}
          exporting={exporting}
          onCancel={() => setShowExport(false)}
          onExport={(scope) => void handleExport(scope)}
        />
      )}
      {pendingDelete && (
        <DeleteAccountDialog
          account={pendingDelete}
          deleting={deleting}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}
      {showArchiveAll && (
        <ArchiveAllDialog
          count={activeCount}
          archiving={archivingAll}
          onCancel={() => setShowArchiveAll(false)}
          onConfirm={() => void confirmArchiveAll()}
        />
      )}
      {pendingBatchDeleteIds.length > 0 && (
        <DeleteArchivedBatchDialog
          count={pendingBatchDeleteIds.length}
          deleting={deleting}
          onCancel={() => setPendingBatchDeleteIds([])}
          onConfirm={() => void confirmBatchDelete()}
        />
      )}
    </div>
  )
}

function ExportDialog({ total, available, archived, exporting, onCancel, onExport }: { total: number; available: number; archived: number; exporting: boolean; onCancel: () => void; onExport: (scope: AccountExportScope) => void }) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !exporting) onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [exporting, onCancel])

  const options: Array<{ scope: AccountExportScope; title: string; description: string; count: number }> = [
    { scope: 'all', title: '全部账户', description: '跨越所有状态与 Tab，包含可用、待处理和归档账户', count: total },
    { scope: 'available', title: '当前可用', description: '仅导出状态为“缓存可用”的活跃账户', count: available },
    { scope: 'archived', title: '归档账户', description: '仅导出已归档账户，方便独立备份后清理', count: archived },
  ]

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !exporting && onCancel()}>
      <div className="w-full max-w-[500px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="export-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="border-b border-border px-6 py-5">
          <h2 id="export-title" className="text-base font-semibold">选择导出范围</h2>
          <p className="mt-1 text-xs text-muted-foreground">导出不受当前搜索、分组或 Tab 影响；TXT 每行固定为 邮箱、密码、Access Token。</p>
        </div>
        <div className="space-y-2 px-6 py-5">
          {options.map((option) => (
            <button
              key={option.scope}
              className="flex w-full items-center justify-between gap-4 rounded-xl border border-border px-4 py-3 text-left transition hover:border-primary/30 hover:bg-blue-50/40 disabled:cursor-not-allowed disabled:opacity-45"
              disabled={!option.count || exporting}
              onClick={() => onExport(option.scope)}
            >
              <span><span className="block text-xs font-semibold">{option.title}</span><span className="mt-1 block text-[10px] leading-4 text-muted-foreground">{option.description}</span></span>
              <span className="flex min-w-12 items-center justify-end gap-2 text-xs font-semibold tabular-nums text-slate-600">{exporting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}{option.count}</span>
            </button>
          ))}
        </div>
        <div className="flex justify-end border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={exporting}>取消</button>
        </div>
      </div>
    </div>
  )
}

function DeleteArchivedBatchDialog({ count, deleting, onCancel, onConfirm }: { count: number; deleting: boolean; onCancel: () => void; onConfirm: () => void }) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deleting) onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [deleting, onCancel])

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !deleting && onCancel()}>
      <div className="w-full max-w-[460px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="delete-archived-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="px-6 py-5">
          <div className="flex items-start gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-red-50 text-red-600"><Trash2 className="h-4 w-4" /></div>
            <div>
              <h2 id="delete-archived-title" className="text-sm font-semibold">永久删除选中的 {count} 个归档账户？</h2>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">这会物理删除本地账户记录、凭证、缓存、支付链接及对应浏览器会话，操作无法撤销。建议先使用“导出归档账户”备份。</p>
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={deleting} autoFocus>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-red-600 px-4 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50" onClick={onConfirm} disabled={deleting}>
            {deleting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}永久删除
          </button>
        </div>
      </div>
    </div>
  )
}

function ArchiveAllDialog({ count, archiving, onCancel, onConfirm }: { count: number; archiving: boolean; onCancel: () => void; onConfirm: () => void }) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !archiving) onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [archiving, onCancel])

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !archiving && onCancel()}>
      <div className="w-full max-w-[440px] rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="archive-all-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="px-6 py-5">
          <div className="flex items-start gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-amber-50 text-amber-700"><Archive className="h-4 w-4" /></div>
            <div>
              <h2 id="archive-all-title" className="text-sm font-semibold">归档全部活跃账户？</h2>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">将归档当前全部 {count} 个活跃账户。归档不会删除账户、凭证或历史支付链接，之后可在“归档”列表中逐个恢复。</p>
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={archiving} autoFocus>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-amber-600 px-4 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50" onClick={onConfirm} disabled={archiving}>
            {archiving && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}确认归档
          </button>
        </div>
      </div>
    </div>
  )
}

function DeleteAccountDialog({ account, deleting, onCancel, onConfirm }: { account: AccountRecord; deleting: boolean; onCancel: () => void; onConfirm: () => void }) {
  const archived = account.status === 'archived'
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deleting) onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [deleting, onCancel])

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !deleting && onCancel()}>
      <div className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="delete-account-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="px-6 py-5">
          <div className="flex items-start gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center bg-red-50 text-red-600"><Trash2 className="h-4 w-4" /></div>
            <div className="min-w-0">
              <h2 id="delete-account-title" className="text-sm font-semibold">{archived ? '永久删除这个归档账户？' : '永久删除这个账户？'}</h2>
              <p className="mt-2 break-all text-xs leading-5 text-muted-foreground">{account.email}</p>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">本地账户记录、凭证、缓存、支付链接和独立浏览器会话将被物理清理，此操作无法撤销。</p>
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={deleting} autoFocus>取消</button>
          <button className="flex h-9 items-center gap-2 bg-red-600 px-4 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50" onClick={onConfirm} disabled={deleting}>
            {deleting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}永久删除
          </button>
        </div>
      </div>
    </div>
  )
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const [raw, setRaw] = useState('')
  const [group, setGroup] = useState('')
  const importAccounts = useAccountStore((state) => state.importAccounts)
  const cancelImport = useAccountStore((state) => state.cancelImport)
  const progress = useAccountStore((state) => state.importProgress)
  const accounts = useAccountStore((state) => state.accounts)
  const importSettings = useSettingsStore((state) => state.importSettings)
  const existingGroups = [...new Set(accounts.map((account) => account.group?.trim()).filter(Boolean) as string[])].sort()
  const importPreview = useMemo(() => summarizeImportInput(raw), [raw])
  const validCount = importPreview.valid

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const handleImport = async () => {
    if (!validCount) {
      toast.error('没有识别到有效账户，请检查格式')
      return
    }
    const result = await importAccounts(raw, group)
    if (result.succeeded) toast.success(`成功导入 ${result.succeeded} 个账户`)
    if (result.failed) toast.error(`${result.failed} 个账户导入失败，可在列表中查看原因`)
    if (!result.failed) onClose()
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={onClose}>
      <div className="w-full max-w-[620px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" onMouseDown={(event) => event.stopPropagation()}>
        <div className="flex items-start justify-between border-b border-border px-6 py-5">
          <div>
            <h2 className="text-base font-semibold">批量导入账户</h2>
            <p className="mt-1 text-xs text-muted-foreground">异步并发获取凭证与账户信息，可隐藏窗口在后台继续。</p>
          </div>
          <button className="rounded-lg p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground" onClick={onClose} title={progress.running ? '隐藏到后台' : '关闭'}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-6 py-5">
          <div className="rounded-xl border border-blue-100 bg-blue-50 px-4 py-3 text-xs leading-5 text-blue-700">
            <span className="font-semibold">支持格式：</span>每行一个 <code className="rounded bg-white/80 px-1 py-0.5">email----password</code>。当前按每批 {importSettings.batchSize} 个、{importSettings.concurrency} 批并发执行；临时失败最多重试 {importSettings.retryCount} 次。
          </div>
          <div>
            <label className="mb-2 block text-xs font-semibold text-slate-700">导入到分组 <span className="font-normal text-muted-foreground">（可选）</span></label>
            <div className="relative">
              <Folder className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                className="h-10 w-full rounded-xl border border-border bg-background pl-10 pr-3 text-xs outline-none focus:border-primary/40 focus:ring-4 focus:ring-primary/5"
                placeholder="例如：测试账户、Plus 账户"
                value={group}
                onChange={(event) => setGroup(event.target.value)}
                list="existing-account-groups"
                disabled={progress.running}
              />
              <datalist id="existing-account-groups">
                {existingGroups.map((item) => <option key={item} value={item} />)}
              </datalist>
            </div>
            {existingGroups.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {existingGroups.map((item) => (
                  <button key={item} className={cn('rounded-lg border px-2 py-1 text-[10px]', group === item ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-secondary')} onClick={() => setGroup(item)}>{item}</button>
                ))}
              </div>
            )}
          </div>
          <textarea
            className="h-52 w-full resize-none rounded-xl border border-border bg-background p-4 font-mono text-xs leading-6 outline-none transition placeholder:font-sans placeholder:text-muted-foreground/60 focus:border-primary/40 focus:ring-4 focus:ring-primary/5"
            placeholder={'alice@example.com----password123\nbob@example.com----password456'}
            value={raw}
            onChange={(event) => setRaw(event.target.value)}
            disabled={progress.running}
            autoFocus
          />

          {progress.total > 0 && (
            <div className="rounded-xl border border-border bg-secondary/50 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-2 font-medium">
                  {progress.running ? <LoaderCircle className="h-4 w-4 animate-spin text-primary" /> : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                  {progress.running
                    ? `第 ${progress.round || 1}/${progress.totalRounds || 1} 轮 · ${progress.active} 个账户处理中`
                    : progress.canceled ? '导入已取消' : '本轮导入已完成'}
                </span>
                <span className="tabular-nums text-muted-foreground">{progress.current}/{progress.total}</span>
              </div>
              <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-200">
                <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${progress.total ? progress.current / progress.total * 100 : 0}%` }} />
              </div>
              <div className="mt-3 flex gap-4 text-[10px] text-muted-foreground">
                <span>成功 <strong className="text-emerald-700">{progress.succeeded}</strong></span>
                <span>跳过 <strong className="text-slate-700">{progress.skipped}</strong></span>
                <span>失败 <strong className={progress.failed ? 'text-red-600' : 'text-slate-700'}>{progress.failed}</strong></span>
                {progress.retried > 0 && <span>自动重试 <strong className="text-amber-700">{progress.retried}</strong></span>}
                {progress.running && <span>并发 {progress.concurrency} 批 · 每批 {progress.batchSize}</span>}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-secondary/40 px-6 py-4">
          <div className="text-xs text-muted-foreground">
            已识别 <span className="font-semibold text-foreground">{validCount}</span> 个有效账户
            {importPreview.duplicates > 0 && <span className="ml-2 text-amber-700">重复 {importPreview.duplicates}</span>}
            {importPreview.invalid > 0 && <span className="ml-2 text-red-600">格式错误 {importPreview.invalid}</span>}
          </div>
          <div className="flex gap-2">
            {progress.running && <button className="h-9 border border-red-200 px-4 text-xs font-medium text-red-600 hover:bg-red-50" onClick={() => void cancelImport()}>立即取消</button>}
            <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary" onClick={onClose}>{progress.running ? '后台运行' : '取消'}</button>
            <button
              className="flex h-9 items-center gap-2 rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-sm transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => void handleImport()}
              disabled={!validCount || progress.running}
            >
              {progress.running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
              {progress.running ? '导入中' : progress.failed && validCount ? '重试失败项' : '开始导入'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function summarizeImportInput(raw: string) {
  const emails = new Set<string>()
  let invalid = 0
  let duplicates = 0
  for (const original of raw.split(/\r?\n/)) {
    const line = original.trim()
    if (!line) continue
    const delimiter = line.includes('----') ? '----' : line.includes('\t') ? '\t' : ''
    if (!delimiter) {
      invalid += 1
      continue
    }
    const index = line.indexOf(delimiter)
    const email = line.slice(0, index).trim().toLowerCase()
    const password = line.slice(index + delimiter.length).trim()
    if (!/^\S+@\S+\.\S+$/.test(email) || !password) {
      invalid += 1
      continue
    }
    if (emails.has(email)) duplicates += 1
    emails.add(email)
  }
  return { valid: emails.size, invalid, duplicates }
}

function Stat({ value, label, active, onClick, tone = 'default' }: { value: number; label: string; active: boolean; onClick: () => void; tone?: 'default' | 'success' | 'warning' | 'muted' }) {
  return (
    <button className={cn('border-r border-border px-3 py-2.5 text-left transition last:border-r-0', active ? 'bg-blue-50 text-primary' : 'bg-card hover:bg-secondary')} onClick={onClick}>
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-[10px] text-muted-foreground">{label}</div>
        <div className={cn('text-sm font-semibold tabular-nums text-slate-700', tone === 'success' && value > 0 && 'text-emerald-700', tone === 'warning' && value > 0 && 'text-amber-700', tone === 'muted' && value > 0 && 'text-slate-500')}>{value}</div>
      </div>
    </button>
  )
}

function AccountAvatar({ account }: { account: AccountRecord }) {
  const letter = (account.displayName || account.accountInfo?.name || account.email).slice(0, 1).toUpperCase()
  return <div className="grid h-8 w-8 shrink-0 place-items-center bg-slate-200 text-[11px] font-semibold text-slate-700">{letter}</div>
}

function StatusDot({ status }: { status: AccountStatus }) {
  if (status === 'archived') return <Archive className="h-3 w-3 text-slate-400" />
  if (status === 'importing') return <LoaderCircle className="h-3 w-3 animate-spin text-primary" />
  if (status === 'ready') return <CheckCircle2 className="h-3 w-3 text-emerald-600" />
  if (status === 'expired') return <Clock3 className="h-3 w-3 text-amber-600" />
  if (status === 'error') return <AlertCircle className="h-3 w-3 text-destructive" />
  return <ChevronDown className="h-3 w-3 text-muted-foreground" />
}

function statusLabel(status: AccountStatus) {
  return { idle: '待导入', importing: '获取中', ready: '缓存可用', expired: '凭证已过期', error: '导入失败', archived: '已归档' }[status]
}

function EmptyList({ hasAccounts, onImport, archivedOnly, onShowArchived }: { hasAccounts: boolean; onImport: () => void; archivedOnly?: boolean; onShowArchived?: () => void }) {
  return (
    <div className="flex h-full min-h-64 flex-col items-center justify-center px-8 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-2xl bg-secondary text-muted-foreground">
        {hasAccounts ? <Search className="h-5 w-5" /> : <UploadCloud className="h-5 w-5" />}
      </div>
      <p className="mt-3 text-xs font-medium">{archivedOnly ? '所有账户均已归档' : hasAccounts ? '没有匹配的账户' : '还没有导入账户'}</p>
      <p className="mt-1 text-[11px] leading-5 text-muted-foreground">{archivedOnly ? '归档账户仍安全保存在本地，可随时恢复使用。' : hasAccounts ? '试试更换关键词或筛选条件' : '导入后即可查看缓存信息、复制充值 Token 和直接登录。'}</p>
      {archivedOnly && onShowArchived && <button className="mt-4 rounded-xl border border-border bg-card px-4 py-2 text-xs font-semibold hover:bg-secondary" onClick={onShowArchived}>查看归档账户</button>}
      {!hasAccounts && <button className="mt-4 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground" onClick={onImport}>导入第一个账户</button>}
    </div>
  )
}

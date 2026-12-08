import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Download,
  FileText,
  Folder,
  FolderInput,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react'
import { useAccountStore } from '../stores/account'
import { useSettingsStore } from '../stores/settings'
import type { AccountExportFormat, AccountExportScope, AccountImportProgressItem, AccountRecord, AccountStatus, CodexUsage, DatabaseAccountListResult, TokenImportProgressItem } from '../types'
import { cn, formatRelativeTime } from '../lib/utils'
import { parseAccountLine } from '../lib/account-parser'
import { summarizeTokenImport } from '../lib/token-import'
import { buildAccountSearchIndex, filterAccountRecords, paginateAccounts, summarizeAccounts, type AccountListFilter } from '../lib/account-query'
import { ArchiveAccountDialog } from './ArchiveAccountDialog'

const ACCOUNT_PAGE_SIZE = 50
const EMPTY_ACCOUNTS: AccountRecord[] = []

export function AccountPanel() {
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [page, setPage] = useState(1)
  const [filter, setFilter] = useState<AccountListFilter>('active')
  const [groupFilter, setGroupFilter] = useState('all')
  const [showImport, setShowImport] = useState(false)
  const [showExport, setShowExport] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<AccountRecord | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [showArchiveAll, setShowArchiveAll] = useState(false)
  const [showBatchArchive, setShowBatchArchive] = useState(false)
  const [archivingAll, setArchivingAll] = useState(false)
  const [archivingBatch, setArchivingBatch] = useState(false)
  const [archiveActionId, setArchiveActionId] = useState<string | null>(null)
  const [pendingArchive, setPendingArchive] = useState<AccountRecord | null>(null)
  const [usageRefreshingIds, setUsageRefreshingIds] = useState<Set<string>>(new Set())
  const [resetConsumingIds, setResetConsumingIds] = useState<Set<string>>(new Set())
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [loadingFilteredIds, setLoadingFilteredIds] = useState(false)
  const [pendingBatchDeleteIds, setPendingBatchDeleteIds] = useState<string[]>([])
  const [pendingRefreshIds, setPendingRefreshIds] = useState<string[]>([])
  const [batchRefresh, setBatchRefresh] = useState({ running: false, total: 0, completed: 0, succeeded: 0, failed: 0 })
  const batchRefreshCancelRequested = useRef(false)
  const [showGroupDialog, setShowGroupDialog] = useState(false)
  const [databaseList, setDatabaseList] = useState<DatabaseAccountListResult | null>(null)
  const accounts = useAccountStore((state) => state.accounts)
  const importProgress = useAccountStore((state) => state.importProgress)
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const selectAccount = useAccountStore((state) => state.selectAccount)
  const removeAccount = useAccountStore((state) => state.removeAccount)
  const removeAccounts = useAccountStore((state) => state.removeAccounts)
  const archiveAccount = useAccountStore((state) => state.archiveAccount)
  const archiveAccounts = useAccountStore((state) => state.archiveAccounts)
  const restoreAccount = useAccountStore((state) => state.restoreAccount)
  const restoreAccounts = useAccountStore((state) => state.restoreAccounts)
  const archiveAllAccounts = useAccountStore((state) => state.archiveAllAccounts)
  const refreshAccount = useAccountStore((state) => state.refreshAccount)
  const refreshCodexUsage = useAccountStore((state) => state.refreshCodexUsage)
  const consumeCodexResetCredit = useAccountStore((state) => state.consumeCodexResetCredit)
  const updateAccountGroup = useAccountStore((state) => state.updateAccountGroup)
  const databasePaging = Boolean(window.electronAPI?.listAccounts)
  const fallbackAccounts = databasePaging ? EMPTY_ACCOUNTS : accounts

  const localSummary = useMemo(
    () => summarizeAccounts(fallbackAccounts),
    [fallbackAccounts]
  )
  const localGroups = useMemo(
    () => [...new Set(fallbackAccounts.map((account) => account.group?.trim()).filter(Boolean) as string[])].sort(),
    [fallbackAccounts]
  )
  const accountSearchIndex = useMemo(() => buildAccountSearchIndex(fallbackAccounts), [fallbackAccounts])
  const visibleAccounts = useMemo(
    () => filterAccountRecords(fallbackAccounts, accountSearchIndex, deferredQuery, filter, groupFilter),
    [accountSearchIndex, fallbackAccounts, deferredQuery, filter, groupFilter]
  )
  const localPagination = useMemo(
    () => paginateAccounts(visibleAccounts, page, ACCOUNT_PAGE_SIZE),
    [page, visibleAccounts]
  )
  const activeCount = databaseList?.summary.active ?? localSummary.activeCount
  const readyCount = databaseList?.summary.ready ?? localSummary.readyCount
  const attentionCount = databaseList?.summary.attention ?? localSummary.attentionCount
  const archivedCount = databaseList?.summary.archived ?? localSummary.archivedCount
  const groups = databaseList?.groups ?? localGroups
  const pagedAccounts = databaseList?.items ?? localPagination.items
  const currentPage = databaseList?.page ?? localPagination.currentPage
  const totalPages = databaseList?.totalPages ?? localPagination.totalPages
  const pageStart = (currentPage - 1) * ACCOUNT_PAGE_SIZE
  const visibleCount = databaseList?.total ?? visibleAccounts.length
  const visibleSelectableIds = useMemo(
    () => pagedAccounts.filter((account) => account.status !== 'importing').map((account) => account.id),
    [pagedAccounts]
  )
  const allVisibleSelected = visibleSelectableIds.length > 0 && visibleSelectableIds.every((id) => selectedIds.has(id))

  useEffect(() => {
    setSelectedIds(new Set())
    setPage(1)
  }, [filter, groupFilter, query])

  useEffect(() => {
    if (!window.electronAPI?.listAccounts) {
      setDatabaseList(null)
      return
    }
    let canceled = false
    const timer = window.setTimeout(async () => {
      const result = await window.electronAPI!.listAccounts({
        page,
        pageSize: ACCOUNT_PAGE_SIZE,
        search: deferredQuery,
        filter,
        group: groupFilter,
      })
      if (!canceled && result.success && result.data) setDatabaseList(result.data)
    }, batchRefresh.running || importProgress.running ? 450 : deferredQuery ? 120 : 0)
    return () => {
      canceled = true
      window.clearTimeout(timer)
    }
  }, [accounts, batchRefresh.running, deferredQuery, filter, groupFilter, importProgress.running, page])

  useEffect(() => {
    if (pagedAccounts.some((account) => account.id === selectedAccountId)) return
    selectAccount(pagedAccounts[0]?.id || null)
  }, [pagedAccounts, selectedAccountId, selectAccount])

  const toggleSelection = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllVisible = () => {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (allVisibleSelected) visibleSelectableIds.forEach((id) => next.delete(id))
      else visibleSelectableIds.forEach((id) => next.add(id))
      return next
    })
  }

  const loadFilteredIds = async (targetFilter: AccountListFilter) => {
    if (!window.electronAPI?.listAccountIds) {
      return filterAccountRecords(accounts, buildAccountSearchIndex(accounts), deferredQuery, targetFilter, groupFilter)
        .filter((account) => account.status !== 'importing')
        .map((account) => account.id)
    }
    const result = await window.electronAPI.listAccountIds({
      search: deferredQuery,
      filter: targetFilter,
      group: groupFilter,
    })
    if (!result.success || !result.data) throw new Error(result.error || '读取账户列表失败')
    return result.data
  }

  const selectAllFiltered = async () => {
    setLoadingFilteredIds(true)
    try {
      setSelectedIds(new Set(await loadFilteredIds(filter)))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '全选账户失败')
    } finally {
      setLoadingFilteredIds(false)
    }
  }

  const refreshAllAttention = async () => {
    setLoadingFilteredIds(true)
    try {
      const ids = await loadFilteredIds('attention')
      if (!ids.length) {
        toast.info('当前没有需要重新提交的账户')
        return
      }
      setPendingRefreshIds(ids)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '读取待处理账户失败')
    } finally {
      setLoadingFilteredIds(false)
    }
  }

  const handleDelete = async (account: AccountRecord) => {
    setPendingDelete(account)
  }

  const handleArchiveToggle = async (account: AccountRecord) => {
    if (account.status === 'importing') return
    if (account.status !== 'archived') {
      setPendingArchive(account)
      return
    }
    setArchiveActionId(account.id)
    try {
      const changed = await restoreAccount(account.id)
      if (!changed) throw new Error('恢复归档账户失败')
      toast.success(`${account.email} 已恢复到活跃列表`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '账户状态更新失败')
    } finally {
      setArchiveActionId(null)
    }
  }

  const confirmSingleArchive = async (metadata: { group?: string; note?: string }) => {
    if (!pendingArchive) return
    const account = pendingArchive
    setArchiveActionId(account.id)
    try {
      const changed = await archiveAccount(account.id, metadata)
      if (!changed) throw new Error('归档账户失败')
      setPendingArchive(null)
      toast.success(`${account.email} 已归档，分类与备注已保存`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '归档账户失败')
    } finally {
      setArchiveActionId(null)
    }
  }

  const handleUsageRefresh = async (account: AccountRecord) => {
    if (account.status === 'archived' || usageRefreshingIds.has(account.id)) return
    setUsageRefreshingIds((current) => new Set(current).add(account.id))
    try {
      const ok = await refreshCodexUsage(account.id)
      if (ok) toast.success(`${account.email} 的 Codex 额度已更新`)
      else {
        const latest = useAccountStore.getState().accounts.find((item) => item.id === account.id)
        toast.error(latest?.codexUsage?.error || 'Codex 额度查询失败')
      }
    } finally {
      setUsageRefreshingIds((current) => {
        const next = new Set(current)
        next.delete(account.id)
        return next
      })
    }
  }

  const handleResetConsume = async (account: AccountRecord) => {
    const availableCount = account.codexUsage?.resetCredits?.availableCount ?? 0
    if (availableCount <= 0 || resetConsumingIds.has(account.id)) return
    const confirmed = window.confirm(`将使用 ${account.email} 的 1 次 Codex 重置次数，并刷新 5 小时与 7 天额度。是否继续？`)
    if (!confirmed) return
    setResetConsumingIds((current) => new Set(current).add(account.id))
    try {
      const creditId = account.codexUsage?.resetCredits?.credits?.find((credit) => credit.status === 'available')?.id
      const ok = await consumeCodexResetCredit(account.id, creditId)
      if (ok) toast.success(`${account.email} 的重置次数已使用，额度已刷新`)
      else {
        const latest = useAccountStore.getState().accounts.find((item) => item.id === account.id)
        toast.error(latest?.codexUsage?.error || '使用 Codex 重置次数失败')
      }
    } finally {
      setResetConsumingIds((current) => {
        const next = new Set(current)
        next.delete(account.id)
        return next
      })
    }
  }

  const confirmArchiveAllWithMetadata = async (metadata: { group?: string; note?: string }) => {
    setArchivingAll(true)
    try {
      const count = await archiveAllAccounts(metadata)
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

  const confirmBatchArchiveWithMetadata = async (metadata: { group?: string; note?: string }) => {
    const ids = [...selectedIds]
    if (!ids.length) return
    setArchivingBatch(true)
    try {
      const count = await archiveAccounts(ids, metadata)
      setSelectedIds(new Set())
      setShowBatchArchive(false)
      if (count) toast.success(`已归档 ${count} 个账户，资料与历史记录均已保留`)
      else toast.message('选中的账户已无可归档项')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量归档失败')
    } finally {
      setArchivingBatch(false)
    }
  }

  const startBatchRefresh = async () => {
    const eligibleIds = new Set(useAccountStore.getState().accounts
      .filter((account) => account.status !== 'archived' && account.status !== 'importing')
      .map((account) => account.id))
    const ids = pendingRefreshIds.filter((id) => eligibleIds.has(id))
    setPendingRefreshIds([])
    if (!ids.length) return
    const configured = useSettingsStore.getState().importSettings.concurrency
    const concurrency = Math.max(1, Math.min(configured || 1, 10, ids.length))
    batchRefreshCancelRequested.current = false
    setBatchRefresh({ running: true, total: ids.length, completed: 0, succeeded: 0, failed: 0 })
    let cursor = 0
    let succeededCount = 0
    let failedCount = 0
    const worker = async () => {
      while (cursor < ids.length) {
        if (batchRefreshCancelRequested.current) break
        const id = ids[cursor++]
        let succeeded = false
        try {
          succeeded = await refreshAccount(id)
        } catch {
          succeeded = false
        }
        if (succeeded) succeededCount += 1
        else failedCount += 1
        setBatchRefresh((current) => ({
          ...current,
          completed: current.completed + 1,
          succeeded: current.succeeded + (succeeded ? 1 : 0),
          failed: current.failed + (succeeded ? 0 : 1),
        }))
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    const completed = succeededCount + failedCount
    const cancelled = batchRefreshCancelRequested.current
    setBatchRefresh({ running: false, total: ids.length, completed, succeeded: succeededCount, failed: failedCount })
    setSelectedIds(new Set())
    if (cancelled) toast.message(`已停止后续任务，完成 ${completed} 个，未开始 ${ids.length - completed} 个`)
    else if (failedCount) toast.warning(`批量刷新完成，${succeededCount} 个成功，${failedCount} 个仍需处理`)
    else toast.success(`已刷新 ${ids.length} 个账户的凭证和资料`)
  }

  const confirmBatchGroup = async (group: string) => {
    const count = await updateAccountGroup([...selectedIds], group)
    setShowGroupDialog(false)
    setSelectedIds(new Set())
    toast.success(group.trim() ? `已将 ${count} 个账户移动到“${group.trim()}”` : `已将 ${count} 个账户设为未分组`)
  }

  const restoreSelected = async () => {
    const count = await restoreAccounts([...selectedIds])
    setSelectedIds(new Set())
    toast.success(`已恢复 ${count} 个归档账户`)
  }

  const handleExport = async (scope: AccountExportScope, format: AccountExportFormat) => {
    if (!window.electronAPI) {
      toast.error('请在桌面客户端中导出 TXT')
      return
    }
    const scopeCount = scope === 'selected'
      ? selectedIds.size
      : scope === 'filtered'
        ? visibleCount
      : scope === 'all'
        ? (databaseList?.summary.total ?? accounts.length)
        : scope === 'available'
          ? readyCount
          : archivedCount
    if (!scopeCount) {
      toast.error(scope === 'selected' ? '请先选择要导出的账户' : scope === 'filtered' ? '当前筛选结果为空' : scope === 'available' ? '当前没有可用账户' : scope === 'archived' ? '当前没有归档账户' : '当前没有账户')
      return
    }
    setExporting(true)
    try {
      const result = await window.electronAPI.exportAccountsText(
        scope,
        format,
        scope === 'selected' ? [...selectedIds] : undefined,
        scope === 'filtered' ? { search: deferredQuery, filter, group: groupFilter } : undefined,
      )
      if (!result.success || !result.data) throw new Error(result.error || '导出 TXT 失败')
      if (result.data.canceled) return
      const scopeLabel = scope === 'all' ? '全部账户' : scope === 'available' ? '当前可用账户' : scope === 'archived' ? '归档账户' : scope === 'filtered' ? '当前筛选结果' : '选中账户'
      const formatLabel = format === 'codex_rt' ? 'Codex RT' : 'Access Token'
      toast.success(`已按导入顺序导出 ${result.data.count} 个${scopeLabel}（${formatLabel}）`)
      setShowExport(false)
      const missing = []
      if (result.data.missingPassword) missing.push(`${result.data.missingPassword} 个缺少密码`)
      if (format === 'access_token' && result.data.missingAccessToken) missing.push(`${result.data.missingAccessToken} 个缺少 Access Token`)
      if (format === 'codex_rt' && result.data.missingCodexRefreshToken) missing.push(`${result.data.missingCodexRefreshToken} 个缺少 Codex RT`)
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
      setSelectedIds((current) => {
        if (!current.has(account.id)) return current
        const next = new Set(current)
        next.delete(account.id)
        return next
      })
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
      setSelectedIds(new Set())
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
      <div className="border-b border-border/80 bg-card px-4 pb-4 pt-5">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-semibold text-slate-900">账户</h1>
            <p className="mt-1 text-[11px] text-muted-foreground">{activeCount} 个使用中，{attentionCount} 个待处理</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              className="flex h-9 items-center gap-1.5 rounded-lg border border-border bg-white px-3 text-[11px] font-medium text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
              onClick={() => setShowExport(true)}
              title="选择导出全部、可用或归档账户"
              disabled={!(databaseList?.summary.total ?? accounts.length) || exporting}
            >
              {exporting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              <span>导出</span>
            </button>
            <button
              className="flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-blue-600 px-3 text-[11px] font-semibold text-white transition-colors hover:bg-blue-700"
              onClick={() => setShowImport(true)}
              title="导入账户"
            >
              {importProgress.running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              {importProgress.running ? `${importProgress.current}/${importProgress.total}` : '导入账户'}
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-4 gap-1 rounded-xl bg-secondary/70 p-1">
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
            className="h-10 w-full rounded-lg border border-border bg-white pl-9 pr-9 text-xs outline-none transition placeholder:text-muted-foreground/70 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
            placeholder="搜索账户名称或邮箱"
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
              className="h-9 w-full appearance-none rounded-xl border border-border bg-white pl-9 pr-8 text-[11px] text-slate-600 shadow-sm outline-none focus:border-primary/50"
              value={groupFilter}
              onChange={(event) => setGroupFilter(event.target.value)}
            >
              <option value="all">全部分组</option>
              {groups.map((group) => <option key={group} value={group}>{group}</option>)}
            </select>
            <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          </label>
        )}
        {visibleSelectableIds.length > 0 && (
          <div className="mt-2 rounded-xl border border-border bg-white px-3 py-2 text-[10px]">
            <div className="flex min-h-6 items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-slate-600">
              <input
                className="h-3.5 w-3.5 accent-slate-700"
                type="checkbox"
                aria-label="全选本页账户"
                checked={allVisibleSelected}
                onChange={toggleAllVisible}
              />
              {selectedIds.size ? `已选 ${selectedIds.size}` : `本页 ${visibleSelectableIds.length} 个`}
            </label>
              {visibleCount > visibleSelectableIds.length && <button className="font-semibold text-blue-700 hover:text-blue-800 disabled:text-slate-300" disabled={loadingFilteredIds} onClick={() => void selectAllFiltered()}>{loadingFilteredIds ? '正在读取…' : `全选当前结果 ${visibleCount}`}</button>}
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
              <button className="flex items-center gap-1 whitespace-nowrap font-semibold text-slate-600 hover:text-slate-900 disabled:text-slate-300" disabled={!selectedIds.size || batchRefresh.running} onClick={() => setShowGroupDialog(true)}><FolderInput className="h-3.5 w-3.5" />移动分组</button>
              <div className="flex items-center gap-3">
              {filter === 'archived' ? (
                <><button className="flex items-center gap-1.5 whitespace-nowrap font-semibold text-blue-700 transition hover:text-blue-800 disabled:text-slate-300" disabled={!selectedIds.size || deleting} onClick={() => void restoreSelected()}><ArchiveRestore className="h-3.5 w-3.5" />恢复选中</button><button className="flex items-center gap-1.5 whitespace-nowrap font-semibold text-red-600 transition hover:text-red-700 disabled:cursor-not-allowed disabled:text-slate-300" disabled={!selectedIds.size || deleting} onClick={() => setPendingBatchDeleteIds([...selectedIds])}><Trash2 className="h-3.5 w-3.5" />删除选中</button></>
              ) : (
                <><button className="flex items-center gap-1.5 whitespace-nowrap font-semibold text-amber-700 transition hover:text-amber-800 disabled:cursor-not-allowed disabled:text-slate-300" disabled={!selectedIds.size || batchRefresh.running || archivingBatch} onClick={() => setShowBatchArchive(true)}><Archive className="h-3.5 w-3.5" />归档选中</button><button className="flex items-center gap-1.5 whitespace-nowrap font-semibold text-blue-700 transition hover:text-blue-800 disabled:cursor-not-allowed disabled:text-slate-300" disabled={!selectedIds.size || batchRefresh.running || archivingBatch} onClick={() => setPendingRefreshIds([...selectedIds])}><RefreshCw className="h-3.5 w-3.5" />刷新凭证</button></>
              )}
              </div>
            </div>
          </div>
        )}
        {filter === 'attention' && visibleCount > 0 && (
          <button className="mt-2 flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-amber-600 text-[11px] font-semibold text-white shadow-sm transition hover:bg-amber-700 disabled:opacity-50" disabled={batchRefresh.running || loadingFilteredIds} onClick={() => void refreshAllAttention()}>
            {batchRefresh.running || loadingFilteredIds ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {loadingFilteredIds ? '正在准备待处理账户…' : `一键重提当前待处理 ${visibleCount} 个`}
          </button>
        )}
        {filter === 'active' && activeCount > 0 && (
          <div className="mt-2 flex h-9 items-center justify-between rounded-xl border border-border bg-white px-3 text-[10px]">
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
        {pagedAccounts.length ? (
          <div className="space-y-1.5">
            {pagedAccounts.map((account) => {
              const hasCodexToken = Boolean(account.credentials?.oauthAccessToken)
              const hasResetCredits = hasCodexToken && (account.codexUsage?.resetCredits?.availableCount ?? 0) > 0
              const titleRightPad = hasResetCredits ? 'pr-[126px]' : hasCodexToken ? 'pr-[94px]' : 'pr-[64px]'
              const hasBadges = Boolean(
                account.accountInfo?.planType
                || account.registrationStatus === 'newly_registered'
                || account.credentials?.newlyRegistered
                || account.registrationStatus === 'existing'
                || account.registrationStatus === 'unregistered'
                || (account.msClientId && account.msRefreshToken)
                || (account.credentials?.oauthRefreshToken && !account.credentials.accessToken)
              )
              return (
              <div
                key={account.id}
                className={cn(
                  'group relative flex w-full items-start gap-2.5 rounded-xl border px-3 py-3 text-left transition-[border-color,background-color,box-shadow] duration-150',
                  selectedAccountId === account.id
                    ? 'border-blue-200 bg-blue-50/90 shadow-sm'
                    : selectedIds.has(account.id)
                      ? 'border-blue-300 bg-blue-50/60 shadow-[0_1px_3px_rgba(37,99,235,0.08)]'
                      : 'border-transparent hover:border-slate-200 hover:bg-white'
                )}
              >
                <input
                  className="mt-2.5 h-3.5 w-3.5 shrink-0 accent-slate-700"
                  type="checkbox"
                  aria-label={`选择账户 ${account.email}`}
                  checked={selectedIds.has(account.id)}
                  disabled={account.status === 'importing'}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() => toggleSelection(account.id)}
                />
                <button className="flex min-w-0 flex-1 items-start gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/30" onClick={() => selectAccount(account.id)}>
                  <AccountAvatar account={account} />
                  <div className="min-w-0 flex-1">
                    <div className={cn('min-w-0', titleRightPad)}>
                      <p className="truncate text-[12px] font-semibold leading-5 text-slate-900" title={account.displayName || account.email}>
                        {account.displayName || account.email}
                      </p>
                    </div>
                    {hasBadges && (
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {account.accountInfo?.planType && (
                          <span className={cn('shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none', ['plus', 'pro'].includes(account.accountInfo.planType.toLowerCase()) ? 'bg-blue-100 text-blue-700' : 'bg-slate-200/70 text-slate-600')}>
                            {account.accountInfo.planType}
                          </span>
                        )}
                        {(account.registrationStatus === 'newly_registered' || account.credentials?.newlyRegistered) && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-emerald-100 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-emerald-700" title="本次由协议自动完成 GPT 新账号注册">新注册</span>
                        )}
                        {account.registrationStatus === 'existing' && !account.credentials?.newlyRegistered && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-sky-100 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-sky-700" title="导入时该邮箱已存在 GPT 账号，已直接登录">已有GPT</span>
                        )}
                        {account.registrationStatus === 'unregistered' && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-amber-700" title="检测到未注册 GPT，但注册中途被中断，可查看详情后重试">未完成注册</span>
                        )}
                        {account.msClientId && account.msRefreshToken && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-indigo-50 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-indigo-700 ring-1 ring-indigo-200/70" title="微软 OAuth2 自动接码（Graph / IMAP XOAUTH2）">微软</span>
                        )}
                        {account.credentials?.oauthRefreshToken && !account.credentials.accessToken && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-violet-100 px-1.5 py-0.5 text-[9px] font-semibold uppercase leading-none text-violet-700" title="已通过 Codex OAuth Refresh Token 导入">RT</span>
                        )}
                      </div>
                    )}
                    <div className="mt-1.5 flex items-center gap-1.5 whitespace-nowrap text-[10px] text-muted-foreground">
                      <StatusDot status={account.status} />
                      <span>{statusLabel(account.status)}</span>
                      <span>·</span>
                      <span>{formatRelativeTime(account.updatedAt)}</span>
                    </div>
                    {(account.displayName || account.group) && (
                      <p className="mt-1 truncate text-[10px] text-muted-foreground/80" title={account.email}>
                        {account.group ? `${account.group} · ` : ''}{account.email}
                      </p>
                    )}
                    {account.status === 'archived' && account.note && <p className="mt-1 truncate text-[10px] text-amber-700" title={account.note}>{account.note.split('\n').at(-1)}</p>}
                    {account.credentials?.oauthAccessToken && (
                      <CodexUsageSummary usage={account.codexUsage} />
                    )}
                  </div>
                </button>
                <div className="absolute right-2.5 top-2.5 flex items-center gap-1">
                  {hasResetCredits && (
                    <button
                      className="grid h-7 w-7 place-items-center rounded-lg bg-white/95 text-amber-600 opacity-85 shadow-sm ring-1 ring-amber-200 transition hover:bg-amber-50 hover:opacity-100 focus:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
                      onClick={() => void handleResetConsume(account)}
                      title={`使用 1 次重置（剩余 ${account.codexUsage?.resetCredits?.availableCount} 次）`}
                      aria-label={`使用 ${account.email} 的 1 次 Codex 重置`}
                      disabled={resetConsumingIds.has(account.id) || account.status === 'importing'}
                    >
                      {resetConsumingIds.has(account.id) ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                    </button>
                  )}
                  {hasCodexToken && (
                    <button
                      className="grid h-7 w-7 place-items-center rounded-lg bg-white/95 text-slate-500 opacity-75 shadow-sm ring-1 ring-slate-200 transition hover:bg-blue-50 hover:text-blue-700 hover:opacity-100 focus:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
                      onClick={() => void handleUsageRefresh(account)}
                      title="刷新 Codex 5 小时 / 7 天额度"
                      aria-label={`刷新 ${account.email} 的 Codex 额度`}
                      disabled={usageRefreshingIds.has(account.id) || account.status === 'importing'}
                    >
                      {usageRefreshingIds.has(account.id) ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    </button>
                  )}
                  <button
                    className="grid h-7 w-7 place-items-center rounded-lg bg-white/95 text-slate-500 opacity-75 shadow-sm ring-1 ring-slate-200 transition hover:bg-blue-50 hover:text-blue-700 hover:opacity-100 focus:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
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
                    className="grid h-7 w-7 place-items-center rounded-lg bg-white/95 text-slate-500 opacity-75 shadow-sm ring-1 ring-slate-200 transition hover:bg-red-50 hover:text-red-600 hover:opacity-100 focus:opacity-100"
                    onClick={() => void handleDelete(account)}
                    title={account.status === 'archived' ? '永久删除归档账户' : '删除账户'}
                    aria-label={account.status === 'archived' ? `永久删除归档账户 ${account.email}` : `删除账户 ${account.email}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              )
            })}
          </div>
        ) : (
          <EmptyList
            hasAccounts={(databaseList?.summary.total ?? accounts.length) > 0}
            onImport={() => setShowImport(true)}
            archivedOnly={filter === 'active' && activeCount === 0 && archivedCount > 0 && !query && groupFilter === 'all'}
            onShowArchived={() => setFilter('archived')}
          />
        )}
      </div>

      {visibleCount > ACCOUNT_PAGE_SIZE && (
        <div className="flex h-12 shrink-0 items-center justify-between border-t border-border bg-white px-4 text-[11px] text-slate-600">
          <span>第 {pageStart + 1}–{Math.min(pageStart + ACCOUNT_PAGE_SIZE, visibleCount)} 个，共 {visibleCount} 个</span>
          <div className="flex items-center gap-2">
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40" disabled={currentPage <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))} title="上一页" aria-label="上一页"><ChevronLeft className="h-4 w-4" /></button>
            <span className="min-w-16 text-center font-medium tabular-nums">{currentPage} / {totalPages}</span>
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-border bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40" disabled={currentPage >= totalPages} onClick={() => setPage((value) => Math.min(totalPages, value + 1))} title="下一页" aria-label="下一页"><ChevronRight className="h-4 w-4" /></button>
          </div>
        </div>
      )}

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

      {(batchRefresh.running || batchRefresh.completed > 0) && (
        <div className="border-t border-border bg-amber-50/80 px-4 py-3">
          <div className="flex items-center justify-between text-[10px]">
            <span className="flex items-center gap-2 font-semibold text-amber-800">{batchRefresh.running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}{batchRefresh.running ? '正在批量刷新凭证' : '最近一次批量刷新完成'}</span>
            <span className="flex items-center gap-3 tabular-nums text-amber-800"><span>{batchRefresh.completed}/{batchRefresh.total} · 成功 {batchRefresh.succeeded} · 失败 {batchRefresh.failed}</span>{batchRefresh.running && <button className="rounded-md border border-amber-300 bg-white px-2 py-1 font-semibold hover:bg-amber-100" onClick={() => { batchRefreshCancelRequested.current = true }}>停止后续</button>}</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-amber-100"><div className="h-full rounded-full bg-amber-500 transition-all" style={{ width: `${batchRefresh.total ? batchRefresh.completed / batchRefresh.total * 100 : 0}%` }} /></div>
        </div>
      )}

      {showImport && <ImportDialog onClose={() => setShowImport(false)} />}
      {showExport && (
        <ExportDialog
          total={databaseList?.summary.total ?? accounts.length}
          available={readyCount}
          archived={archivedCount}
          selected={selectedIds.size}
          filtered={visibleCount}
          exporting={exporting}
          onCancel={() => setShowExport(false)}
          onExport={(scope, format) => void handleExport(scope, format)}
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
          groups={groups}
          archiving={archivingAll}
          onCancel={() => setShowArchiveAll(false)}
          onConfirm={(metadata) => void confirmArchiveAllWithMetadata(metadata)}
        />
      )}
      {showBatchArchive && <BatchArchiveDialog count={selectedIds.size} groups={groups} archiving={archivingBatch} onCancel={() => setShowBatchArchive(false)} onConfirm={(metadata) => void confirmBatchArchiveWithMetadata(metadata)} />}
      {pendingArchive && <ArchiveAccountDialog account={pendingArchive} groups={groups} archiving={archiveActionId === pendingArchive.id} onCancel={() => setPendingArchive(null)} onConfirm={(metadata) => void confirmSingleArchive(metadata)} />}
      {pendingRefreshIds.length > 0 && <BatchRefreshDialog count={pendingRefreshIds.length} concurrency={Math.max(1, Math.min(useSettingsStore.getState().importSettings.concurrency || 1, 10))} onCancel={() => setPendingRefreshIds([])} onConfirm={() => void startBatchRefresh()} />}
      {showGroupDialog && <BatchGroupDialog count={selectedIds.size} groups={groups} onCancel={() => setShowGroupDialog(false)} onConfirm={(group) => void confirmBatchGroup(group)} />}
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

function ExportDialog({ total, available, archived, selected, filtered, exporting, onCancel, onExport }: { total: number; available: number; archived: number; selected: number; filtered: number; exporting: boolean; onCancel: () => void; onExport: (scope: AccountExportScope, format: AccountExportFormat) => void }) {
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
    { scope: 'filtered', title: '当前筛选结果', description: '按当前搜索、状态和分组筛选，跨页导出全部结果', count: filtered },
    { scope: 'selected', title: '选中账户', description: '只导出你勾选的账户，支持跨页选择和“全选当前结果”', count: selected },
  ]

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !exporting && onCancel()}>
      <div className="w-full max-w-[500px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="export-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="border-b border-border px-6 py-5">
          <h2 id="export-title" className="text-base font-semibold">选择导出范围</h2>
          <p className="mt-1 text-xs text-muted-foreground">可导出全部、当前筛选结果或跨页选中的账户；支持 Access Token 与 Codex RT 两种格式。</p>
        </div>
        <div className="space-y-2 px-6 py-5">
          {options.map((option) => (
            <div
              key={option.scope}
              className="flex w-full items-center justify-between gap-4 rounded-xl border border-border px-4 py-3 text-left transition hover:border-primary/30 hover:bg-blue-50/40"
            >
              <span className="min-w-0"><span className="block text-xs font-semibold">{option.title}</span><span className="mt-1 block text-[10px] leading-4 text-muted-foreground">{option.description}</span></span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="text-[11px] font-semibold tabular-nums text-slate-500">{option.count} 个</span>
                <span className="flex gap-1.5">
                  <button className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-white px-2.5 text-[10px] font-medium text-slate-700 hover:border-primary/40 hover:text-primary disabled:cursor-not-allowed disabled:opacity-45" disabled={!option.count || exporting} onClick={(event) => { event.stopPropagation(); onExport(option.scope, 'access_token') }}>
                    {exporting ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}Access Token
                  </button>
                  <button className="inline-flex h-8 items-center gap-1 rounded-lg bg-slate-900 px-2.5 text-[10px] font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-45" disabled={!option.count || exporting} onClick={(event) => { event.stopPropagation(); onExport(option.scope, 'codex_rt') }}>
                    {exporting ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <FileText className="h-3 w-3" />}Codex RT
                  </button>
                </span>
              </span>
            </div>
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
  const [confirmed, setConfirmed] = useState(false)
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
          <label className="mt-5 flex cursor-pointer items-start gap-3 rounded-xl border border-red-100 bg-red-50/60 p-3 text-[11px] leading-5 text-red-800">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-red-600" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我已了解这些资料和独立浏览器会话将无法恢复。</span>
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={deleting} autoFocus>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-red-600 px-4 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50" onClick={onConfirm} disabled={deleting || !confirmed}>
            {deleting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}永久删除
          </button>
        </div>
      </div>
    </div>
  )
}

function ArchiveAllDialog({ count, groups, archiving, onCancel, onConfirm }: { count: number; groups: string[]; archiving: boolean; onCancel: () => void; onConfirm: (metadata: { group?: string; note?: string }) => void }) {
  const [group, setGroup] = useState('')
  const [note, setNote] = useState('')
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
              <p className="mt-2 text-xs leading-5 text-muted-foreground">将归档当前全部 {count} 个活跃账户。归档不会删除账户、凭证或历史支付链接。</p>
            </div>
          </div>
          <div className="mt-5 space-y-4">
            <label className="block"><span className="mb-2 block text-xs font-semibold text-slate-700">统一归档分类 / 客户 <span className="font-normal text-muted-foreground">（可选）</span></span><input className="h-10 w-full rounded-xl border border-border bg-white px-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={group} onChange={(event) => setGroup(event.target.value)} placeholder="留空则保留各账户原分组" list="archive-all-groups" /><datalist id="archive-all-groups">{groups.map((item) => <option key={item} value={item} />)}</datalist></label>
            <label className="block"><span className="mb-2 block text-xs font-semibold text-slate-700">统一归档备注 <span className="font-normal text-muted-foreground">（可选）</span></span><textarea className="h-20 w-full resize-none rounded-xl border border-border bg-white p-3 text-xs leading-5 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={note} onChange={(event) => setNote(event.target.value)} placeholder="会追加到每个账户现有备注后面" /></label>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={archiving} autoFocus>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-amber-600 px-4 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50" onClick={() => onConfirm({ group, note })} disabled={archiving}>
            {archiving && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}确认归档
          </button>
        </div>
      </div>
    </div>
  )
}

function BatchArchiveDialog({ count, groups, archiving, onCancel, onConfirm }: { count: number; groups: string[]; archiving: boolean; onCancel: () => void; onConfirm: (metadata: { group?: string; note?: string }) => void }) {
  const [group, setGroup] = useState('')
  const [note, setNote] = useState('')
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !archiving) onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [archiving, onCancel])

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !archiving && onCancel()}>
      <div className="w-full max-w-[460px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="batch-archive-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="border-b border-border px-6 py-5"><div className="flex items-start gap-3"><div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-amber-50 text-amber-700"><Archive className="h-4 w-4" /></div><div className="min-w-0"><h2 id="batch-archive-title" className="text-sm font-semibold">归档选中的 {count} 个账户</h2><p className="mt-1 text-xs leading-5 text-muted-foreground">账户资料、凭证和充值记录都会保留，之后可以在“归档”中恢复。</p></div></div></div>
        <div className="space-y-4 px-6 py-5">
          <label className="block"><span className="mb-2 block text-xs font-semibold text-slate-700">统一归档分类 / 客户 <span className="font-normal text-muted-foreground">（可选）</span></span><input className="h-10 w-full rounded-xl border border-border bg-white px-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={group} onChange={(event) => setGroup(event.target.value)} placeholder="留空则保留各账户原分组" list="batch-archive-groups" autoFocus /><datalist id="batch-archive-groups">{groups.map((item) => <option key={item} value={item} />)}</datalist></label>
          <label className="block"><span className="mb-2 block text-xs font-semibold text-slate-700">统一归档备注 <span className="font-normal text-muted-foreground">（可选）</span></span><textarea className="h-20 w-full resize-none rounded-xl border border-border bg-white p-3 text-xs leading-5 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：客户 A · 2026 年 9 月批次" /></label>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4"><button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={archiving}>取消</button><button className="flex h-9 items-center gap-2 rounded-xl bg-amber-600 px-4 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50" onClick={() => onConfirm({ group, note })} disabled={archiving}>{archiving && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}确认归档</button></div>
      </div>
    </div>
  )
}

function BatchRefreshDialog({ count, concurrency, onCancel, onConfirm }: { count: number; concurrency: number; onCancel: () => void; onConfirm: () => void }) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => event.key === 'Escape' && onCancel()
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onCancel])
  return <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={onCancel}><div className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}><div className="px-6 py-5"><div className="flex items-start gap-3"><div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-blue-50 text-blue-700"><RefreshCw className="h-4 w-4" /></div><div><h2 className="text-sm font-semibold">刷新 {count} 个账户的凭证？</h2><p className="mt-2 text-xs leading-5 text-muted-foreground">系统会按最多 {concurrency} 个并发自动处理，并实时保存每个结果。失效会话可能重新登录并读取邮箱验证码。</p></div></div></div><div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4"><button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary" onClick={onCancel}>取消</button><button className="flex h-9 items-center gap-2 rounded-xl bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700" onClick={onConfirm}><RefreshCw className="h-3.5 w-3.5" />开始刷新</button></div></div></div>
}

function BatchGroupDialog({ count, groups, onCancel, onConfirm }: { count: number; groups: string[]; onCancel: () => void; onConfirm: (group: string) => void }) {
  const [group, setGroup] = useState('')
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => event.key === 'Escape' && onCancel()
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onCancel])
  return <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={onCancel}><div className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}><div className="px-6 py-5"><div className="flex items-start gap-3"><div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-violet-50 text-violet-700"><FolderInput className="h-4 w-4" /></div><div><h2 className="text-sm font-semibold">移动 {count} 个账户到分组</h2><p className="mt-1 text-xs text-muted-foreground">可选择已有分组，也可以直接输入一个新分组。</p></div></div><label className="mt-5 block"><span className="mb-2 block text-xs font-semibold text-slate-700">目标分组</span><input className="h-10 w-full rounded-xl border border-border bg-white px-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" placeholder="输入分组名称；留空设为未分组" value={group} onChange={(event) => setGroup(event.target.value)} list="batch-account-groups" autoFocus /><datalist id="batch-account-groups">{groups.map((item) => <option key={item} value={item} />)}</datalist></label></div><div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4"><button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary" onClick={onCancel}>取消</button><button className="h-9 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-700" onClick={() => onConfirm(group)}>保存分组</button></div></div></div>
}

function DeleteAccountDialog({ account, deleting, onCancel, onConfirm }: { account: AccountRecord; deleting: boolean; onCancel: () => void; onConfirm: () => void }) {
  const archived = account.status === 'archived'
  const [confirmed, setConfirmed] = useState(false)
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
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-red-50 text-red-600"><Trash2 className="h-4 w-4" /></div>
            <div className="min-w-0">
              <h2 id="delete-account-title" className="text-sm font-semibold">{archived ? '永久删除这个归档账户？' : '永久删除这个账户？'}</h2>
              <p className="mt-2 break-all text-xs leading-5 text-muted-foreground">{account.email}</p>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">本地账户记录、凭证、缓存、支付链接和独立浏览器会话将被物理清理，此操作无法撤销。</p>
            </div>
          </div>
          <label className="mt-5 flex cursor-pointer items-start gap-3 rounded-xl border border-red-100 bg-red-50/60 p-3 text-[11px] leading-5 text-red-800">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-red-600" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我已了解这个账户的本地资料将无法恢复。</span>
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={deleting} autoFocus>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-red-600 px-4 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50" onClick={onConfirm} disabled={deleting || !confirmed}>
            {deleting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}永久删除
          </button>
        </div>
      </div>
    </div>
  )
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState<'account' | 'rt' | 'token'>('account')
  const [raw, setRaw] = useState('')
  const [fileName, setFileName] = useState('')
  const [group, setGroup] = useState('')
  const [includeOAuth, setIncludeOAuth] = useState(false)
  const [taskFilter, setTaskFilter] = useState<'all' | 'running' | 'failed' | 'succeeded'>('all')
  const importAccounts = useAccountStore((state) => state.importAccounts)
  const importCodexRefreshTokens = useAccountStore((state) => state.importCodexRefreshTokens)
  const importTokens = useAccountStore((state) => state.importTokens)
  const cancelImport = useAccountStore((state) => state.cancelImport)
  const progress = useAccountStore((state) => state.importProgress)
  const accounts = useAccountStore((state) => state.accounts)
  const importSettings = useSettingsStore((state) => state.importSettings)
  const deferredRaw = useDeferredValue(raw)
  const existingGroups = [...new Set(accounts.map((account) => account.group?.trim()).filter(Boolean) as string[])].sort()
  const importPreview = useMemo(() => mode === 'account' ? summarizeImportInputPreview(deferredRaw) : mode === 'rt' ? summarizeCodexRtInputPreview(deferredRaw) : summarizeTokenImport(deferredRaw), [mode, deferredRaw])
  const validCount = importPreview.valid
  const msOAuthCount = 'msOAuth' in importPreview && typeof importPreview.msOAuth === 'number' ? importPreview.msOAuth : 0
  const accountTaskItems = progress.accountItems || []
  const accountTaskCounts = useMemo(() => accountTaskItems.reduce((counts, item) => {
    if (item.status === 'queued') counts.queued += 1
    else if (item.status === 'running') counts.running += 1
    else if (item.status === 'succeeded') counts.succeeded += 1
    else counts.failed += 1
    return counts
  }, { queued: 0, running: 0, succeeded: 0, failed: 0 }), [accountTaskItems])
  const visibleAccountTaskItems = useMemo(
    () => selectVisibleImportTasks(accountTaskItems, taskFilter, 120),
    [accountTaskItems, taskFilter]
  )

  useEffect(() => {
    if (!progress.running) return
    if (progress.mode === 'codex_rt') setMode('rt')
    else if (progress.tokenItems?.length) setMode('token')
    else if (progress.accountItems?.length) setMode('account')
  }, [progress.running, progress.mode, progress.tokenItems, progress.accountItems])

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
    try {
      const result = mode === 'account'
        ? await importAccounts(raw, group, includeOAuth)
        : mode === 'rt'
          ? await importCodexRefreshTokens(raw, group)
          : await importTokens(raw, group)
      if (result.succeeded) toast.success(`成功导入 ${result.succeeded} 个账户`)
      if (result.failed) toast.error(`${result.failed} 个账户导入失败，可在列表中查看原因`)
      if (includeOAuth && result.oauthSucceeded) toast.success(`${result.oauthSucceeded} 个账户已取得可自动刷新的 OAuth 凭证`)
      if (includeOAuth && result.oauthFailed) toast.warning(`${result.oauthFailed} 个账户遇到手机号或授权确认，已跳过且不会阻塞导入`)
      // OAuth readiness is a downstream capability, not an account-import failure.
      // Do not keep the import modal open when Web login succeeded.
      if (!result.failed) onClose()
    } catch (error) {
      toast.error('导入准备失败', { description: error instanceof Error ? error.message : '请重新选择文件后再试' })
    }
  }

  const loadTokenFile = async (file?: File) => {
    if (!file) return
    if (!/\.(?:txt|csv|tsv)$/i.test(file.name)) {
      toast.error('请选择 TXT、CSV 或 TSV 文件')
      return
    }
    if (file.size > 20 * 1024 * 1024) {
      toast.error('文件不能超过 20 MB')
      return
    }
    try {
      setRaw(await file.text())
      setFileName(file.name)
      toast.success(`已读取 ${file.name}`)
    } catch {
      toast.error('文件读取失败，请重新选择')
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={onClose}>
      <div className="flex max-h-[calc(100vh-48px)] w-full max-w-[620px] flex-col overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" onMouseDown={(event) => event.stopPropagation()}>
        <div className="flex shrink-0 items-start justify-between border-b border-border px-6 py-5">
          <div>
            <h2 className="text-base font-semibold">导入账户</h2>
            <p className="mt-1 text-xs text-muted-foreground">使用账号密码或 Token 添加账户，任务可在后台继续。</p>
          </div>
          <button className="rounded-lg p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground" onClick={onClose} title={progress.running ? '隐藏到后台' : '关闭'}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto px-6 py-5">
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-secondary p-1">
            <button className={cn('h-9 rounded-lg text-xs font-semibold transition', mode === 'account' ? 'bg-white text-slate-900 shadow-sm' : 'text-muted-foreground')} disabled={progress.running} onClick={() => { setMode('account'); setRaw(''); setFileName('') }}>账号密码导入</button>
            <button className={cn('h-9 rounded-lg text-xs font-semibold transition', mode === 'rt' ? 'bg-white text-slate-900 shadow-sm' : 'text-muted-foreground')} disabled={progress.running} onClick={() => { setMode('rt'); setRaw(''); setFileName('') }}>Codex RT 导入</button>
            <button className={cn('h-9 rounded-lg text-xs font-semibold transition', mode === 'token' ? 'bg-white text-slate-900 shadow-sm' : 'text-muted-foreground')} disabled={progress.running} onClick={() => { setMode('token'); setRaw(''); setFileName('') }}>Token 导入</button>
          </div>
          {!progress.running && <><div className="rounded-lg border border-blue-100 bg-blue-50/70 px-4 py-3 text-xs leading-5 text-blue-800">
            {mode === 'account' ? <><span className="font-semibold">每行一个账户：</span><code className="rounded bg-white/80 px-1 py-0.5">邮箱----邮箱密码</code>，或微软邮箱四段式 <code className="rounded bg-white/80 px-1 py-0.5">邮箱----密码----client_id----refresh_token</code>（自动通过微软 OAuth2 接码，未注册 GPT 的账号会自动完成注册）。当前使用<span className="font-semibold">{importSettings.loginMethod === 'local' ? '应用内登录' : '第三方登录'}</span>。</> : mode === 'rt' ? <><span className="font-semibold">每行一个 Codex RT：</span><code className="rounded bg-white/80 px-1 py-0.5">邮箱----邮箱密码----GPT密码----codex_rt</code>。也兼容附件中的 5 段/扩展字段格式，只读取 RT，直接刷新 OAuth 凭证，不触发邮箱验证码登录。</> : <><span className="font-semibold">自动识别 Token：</span>Access Token 直接读取资料；Web Session Token 会先换取 Access Token。无需填写邮箱，验证成功后自动获取。</>} 最多同时处理 {importSettings.concurrency} 个任务，网络波动时自动重试 {importSettings.retryCount} 次。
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
          {mode === 'account' && importSettings.loginMethod === 'local' && (
            <label className={cn('flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition', includeOAuth ? 'border-blue-300 bg-blue-50/60' : 'border-border bg-background hover:bg-secondary/40', progress.running && 'pointer-events-none opacity-60')}>
              <input className="mt-0.5 h-4 w-4 accent-blue-600" type="checkbox" checked={includeOAuth} disabled={progress.running} onChange={(event) => setIncludeOAuth(event.target.checked)} />
              <span className="min-w-0"><span className="block text-xs font-semibold text-slate-800">导入时尝试获取 Codex OAuth <span className="font-normal text-muted-foreground">（可选）</span></span><span className="mt-1 block text-[10px] leading-5 text-muted-foreground">批量充值 Pro 的常规流程无需勾选：先自动获取 Web Session，充值成功后系统会再次自动取邮箱 OTP 并准备 sub2api/Codex 导出凭证。此选项仅用于导入时提前尝试，全程不会弹窗。</span></span>
            </label>
          )}
          {(mode === 'token' || mode === 'rt') && <label className={cn('flex cursor-pointer items-center justify-between rounded-xl border border-dashed px-4 py-3 transition hover:border-blue-300 hover:bg-blue-50/40', progress.running && 'pointer-events-none opacity-50')}>
            <span className="flex items-center gap-3"><span className="grid h-9 w-9 rounded-lg bg-blue-50 text-blue-600 place-items-center"><FileText className="h-4 w-4" /></span><span><span className="block text-xs font-semibold text-slate-700">选择 {mode === 'rt' ? 'Codex RT' : 'Token'} 文件</span><span className="mt-0.5 block text-[10px] text-muted-foreground">TXT 每行一个；CSV/TSV 支持对应格式列</span></span></span>
            <span className="max-w-48 truncate text-[10px] font-medium text-blue-600">{fileName || '选择文件'}</span>
            <input className="hidden" type="file" accept=".txt,.csv,.tsv,text/plain,text/csv" disabled={progress.running} onChange={(event) => void loadTokenFile(event.target.files?.[0])} />
          </label>}
          <textarea
            className="h-52 w-full resize-none rounded-xl border border-border bg-background p-4 font-mono text-xs leading-6 outline-none transition placeholder:font-sans placeholder:text-muted-foreground/60 focus:border-primary/40 focus:ring-4 focus:ring-primary/5"
            placeholder={mode === 'account' ? 'alice@example.com----邮箱密码\nbob@example.com----GPT密码----邮箱密码\ncarol@outlook.com----邮箱密码----client_id----refresh_token' : mode === 'rt' ? 'alice@example.com----邮箱密码----GPT密码----rt.1....\n也可粘贴附件中的完整导出行' : '每行粘贴一个 Access Token 或 Web Session Token'}
            value={raw}
            onChange={(event) => setRaw(event.target.value)}
            disabled={progress.running}
            autoFocus
          />
          </>}

          {progress.total > 0 && (
            <div className="rounded-xl border border-border bg-secondary/50 p-4">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-2 font-medium">
                  {progress.running ? <LoaderCircle className="h-4 w-4 animate-spin text-primary" /> : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                    {progress.running
                      ? progress.stage === 'parsing' ? '正在解析并校验导入内容' : `滚动队列运行中 · ${progress.active} 个账户处理中`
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
                {progress.running && <span>{importSettings.loginMethod === 'local' ? `OpenAI 登录 ${importSettings.openaiConcurrency} 个 · 邮箱等待 ${progress.concurrency} 个` : `同时提交 ${progress.concurrency} 个任务 · 每轮最多 ${progress.batchSize} 个`}</span>}
              </div>
              {progress.oauthRequested && progress.stage === 'oauth' && <div className="mt-3 rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-[10px] text-blue-800">OAuth 自动尝试：{progress.oauthCurrent || 0}/{progress.oauthTotal || 0} · 已获取 {progress.oauthSucceeded || 0} · 需人工条件 {progress.oauthFailed || 0}</div>}
              {mode === 'account' && accountTaskItems.length ? <div className="mt-3 overflow-hidden rounded-xl border border-slate-200 bg-white">
                <div className="grid grid-cols-4 divide-x divide-slate-100 border-b border-slate-100 bg-slate-50/80">
                  <TaskCount label="等待" value={accountTaskCounts.queued} tone="slate" />
                  <TaskCount label="进行中" value={accountTaskCounts.running} tone="blue" />
                  <TaskCount label="已完成" value={accountTaskCounts.succeeded} tone="green" />
                  <TaskCount label="需处理" value={accountTaskCounts.failed} tone="red" />
                </div>
                <div className="flex items-center gap-1 border-b border-slate-100 px-3 py-2">
                  {([
                    ['all', '全部'],
                    ['running', '进行中'],
                    ['failed', '异常'],
                    ['succeeded', '已完成'],
                  ] as const).map(([value, label]) => <button key={value} className={cn('rounded-md px-2.5 py-1 text-[10px] font-medium transition', taskFilter === value ? 'bg-slate-900 text-white' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800')} onClick={() => setTaskFilter(value)}>{label}</button>)}
                  <span className="ml-auto text-[9px] text-slate-400">完成一项即保存一项</span>
                </div>
                <div className="max-h-52 divide-y divide-slate-100 overflow-y-auto">
                  {visibleAccountTaskItems.map((item) => <AccountImportTaskRow key={item.id} item={item} />)}
                  {!visibleAccountTaskItems.length && <div className="px-3 py-7 text-center text-[10px] text-slate-400">当前筛选下没有任务</div>}
                </div>
                {accountTaskItems.length > 120 && <div className="border-t border-slate-100 px-3 py-1.5 text-center text-[9px] text-slate-400">为保持界面流畅，当前最多展示 120 项；统计与后台任务不受影响</div>}
              </div> : null}
              {mode !== 'account' && progress.tokenItems?.length ? <div className="mt-3 max-h-28 space-y-1 overflow-y-auto border-t border-border/70 pt-3">
                {progress.tokenItems.map((item) => <div key={item.id} className="flex items-center justify-between gap-3 text-[10px]"><span className="min-w-0 truncate text-slate-600">{item.email || item.label}</span><span className={cn('shrink-0 font-semibold', item.status === 'succeeded' && 'text-emerald-700', item.status === 'failed' && 'text-red-600', item.status === 'resolving' && 'text-blue-600', item.status === 'skipped' && 'text-slate-500')} title={item.error}>{tokenImportStatusLabel(item.status)}</span></div>)}
              </div> : null}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-border bg-secondary/40 px-6 py-4">
          <div className="text-xs text-muted-foreground">
            已识别 <span className="font-semibold text-foreground">{validCount}</span> 个有效{mode === 'account' ? '账户' : ' Token'}
            {mode === 'account' && msOAuthCount > 0 && <span className="ml-2 text-blue-700">微软 OAuth2 {msOAuthCount}</span>}
            {importPreview.duplicates > 0 && <span className="ml-2 text-amber-700">重复 {importPreview.duplicates}</span>}
            {importPreview.invalid > 0 && <span className="ml-2 text-red-600">格式错误 {importPreview.invalid}</span>}
          </div>
          <div className="flex gap-2">
            {progress.running && <button className="h-9 rounded-xl border border-red-200 px-4 text-xs font-medium text-red-600 hover:bg-red-50" onClick={() => void cancelImport()}>立即取消</button>}
            <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary" onClick={onClose}>{progress.running ? '后台运行' : '取消'}</button>
            <button
              className="flex h-9 items-center gap-2 rounded-xl bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-sm transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => void handleImport()}
              disabled={!validCount || progress.running}
            >
              {progress.running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
              {progress.running ? '导入中' : progress.failed && validCount ? '重新导入' : mode === 'token' ? (validCount ? `导入 ${validCount} 个 Token` : '开始导入') : mode === 'rt' ? (validCount ? `刷新并导入 ${validCount} 个 RT` : '开始导入') : '开始导入'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function tokenImportStatusLabel(status: TokenImportProgressItem['status']) {
  return { queued: '等待', resolving: '正在获取资料', succeeded: '已导入', failed: '失败', skipped: '已存在', cancelled: '已取消' }[status]
}

function TaskCount({ label, value, tone }: { label: string; value: number; tone: 'slate' | 'blue' | 'green' | 'red' }) {
  const colors = {
    slate: 'text-slate-700',
    blue: 'text-blue-700',
    green: 'text-emerald-700',
    red: 'text-red-600',
  }
  return <div className="px-3 py-2 text-center"><strong className={cn('block text-sm tabular-nums', colors[tone])}>{value}</strong><span className="mt-0.5 block text-[9px] text-slate-400">{label}</span></div>
}

function AccountImportTaskRow({ item }: { item: AccountImportProgressItem }) {
  const running = item.status === 'running'
  const failed = item.status === 'failed' || item.status === 'canceled'
  return <div className="flex min-h-11 items-center gap-3 px-3 py-2">
    <span className={cn(
      'grid h-6 w-6 shrink-0 place-items-center rounded-full',
      running && 'bg-blue-50 text-blue-600',
      item.status === 'queued' && 'bg-slate-100 text-slate-400',
      item.status === 'succeeded' && 'bg-emerald-50 text-emerald-600',
      failed && 'bg-red-50 text-red-600',
    )}>
      {running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : item.status === 'succeeded' ? <CheckCircle2 className="h-3.5 w-3.5" /> : failed ? <AlertCircle className="h-3.5 w-3.5" /> : <Clock3 className="h-3.5 w-3.5" />}
    </span>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-2"><span className="truncate text-[10px] font-medium text-slate-700">{item.email}</span>{item.attempt > 1 && <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[8px] font-semibold text-amber-700">第 {item.attempt} 次</span>}</div>
      <p className={cn('mt-0.5 truncate text-[9px]', failed ? 'text-red-500' : 'text-slate-400')} title={item.error || item.detail}>{item.error || item.detail || '等待任务调度'}</p>
    </div>
    <div className="shrink-0 text-right"><span className={cn('block text-[9px] font-semibold', running ? 'text-blue-600' : failed ? 'text-red-600' : item.status === 'succeeded' ? 'text-emerald-700' : 'text-slate-500')}>{accountImportStageLabel(item)}</span><span className="mt-0.5 block text-[8px] tabular-nums text-slate-400">{formatTaskDuration(item.elapsedMs)}</span></div>
  </div>
}

function accountImportStageLabel(item: AccountImportProgressItem) {
  if (item.status === 'succeeded') return '已保存'
  if (item.status === 'failed') return '失败'
  if (item.status === 'canceled') return '已取消'
  const labels: Record<string, string> = {
    queued: '等待开始',
    retry_wait: '等待重试',
    bootstrapping: '连接 OpenAI',
    connecting_mailbox: '连接邮箱',
    registering_account: '注册 GPT 账号',
    completing_profile: '填写注册资料',
    sending_otp: '发送验证码',
    waiting_otp: '等待邮件',
    validating_otp: '验证验证码',
    establishing_session: '建立会话',
    fetching_session: '读取凭证',
    preparing_oauth: '准备 OAuth',
    running: '处理中',
  }
  return labels[item.stage] || '处理中'
}

function selectVisibleImportTasks(
  items: AccountImportProgressItem[],
  filter: 'all' | 'running' | 'failed' | 'succeeded',
  limit: number
) {
  const buckets: AccountImportProgressItem[][] = [[], [], [], []]
  for (const item of items) {
    const matches = filter === 'all'
      || (filter === 'running' && (item.status === 'running' || item.status === 'queued'))
      || (filter === 'failed' && (item.status === 'failed' || item.status === 'canceled'))
      || item.status === filter
    if (!matches) continue
    const priority = item.status === 'running' ? 0 : item.status === 'queued' ? 1 : item.status === 'succeeded' ? 3 : 2
    if (buckets[priority].length < limit) buckets[priority].push(item)
  }
  return buckets.flat().slice(0, limit)
}

function formatTaskDuration(milliseconds: number) {
  if (!milliseconds) return '—'
  if (milliseconds < 1_000) return `${milliseconds}ms`
  return `${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`
}

function summarizeImportInput(raw: string) {
  const emails = new Set<string>()
  const msOAuthEmails = new Set<string>()
  let invalid = 0
  let duplicates = 0
  for (const original of raw.split(/\r?\n/)) {
    if (!original.trim()) continue
    const parsed = parseAccountLine(original)
    if (!parsed) {
      invalid += 1
      continue
    }
    if (emails.has(parsed.email)) duplicates += 1
    emails.add(parsed.email)
    if (parsed.msClientId && parsed.msRefreshToken) msOAuthEmails.add(parsed.email)
  }
  return { valid: emails.size, invalid, duplicates, msOAuth: msOAuthEmails.size }
}

function summarizeImportInputPreview(raw: string) {
  if (raw.length < 128_000) return summarizeImportInput(raw)
  // Exact validation and de-duplication runs in the parser worker when import
  // starts. For a large textarea, avoid allocating one string per line on each
  // keystroke just to render the footer preview.
  let lines = raw.trim() ? 1 : 0
  for (let index = 0; index < raw.length; index += 1) {
    if (raw.charCodeAt(index) === 10) lines += 1
  }
  return { valid: lines, invalid: 0, duplicates: 0, msOAuth: 0 }
}

function summarizeCodexRtInputPreview(raw: string) {
  const emails = new Set<string>()
  let invalid = 0
  let duplicates = 0
  for (const original of raw.split(/\r?\n/)) {
    if (!original.trim()) continue
    const parsed = parseAccountLine(original)
    if (!parsed?.oauthRefreshToken) {
      invalid += 1
      continue
    }
    if (emails.has(parsed.email)) duplicates += 1
    emails.add(parsed.email)
  }
  return { valid: emails.size, invalid, duplicates }
}

function Stat({ value, label, active, onClick, tone = 'default' }: { value: number; label: string; active: boolean; onClick: () => void; tone?: 'default' | 'success' | 'warning' | 'muted' }) {
  return (
    <button className={cn('rounded-lg px-2 py-2 text-center transition', active ? 'bg-white text-primary shadow-sm ring-1 ring-slate-200/80' : 'text-muted-foreground hover:text-foreground')} onClick={onClick}>
      <div className={cn('text-sm font-semibold tabular-nums text-slate-700', active && 'text-primary', tone === 'success' && value > 0 && 'text-emerald-700', tone === 'warning' && value > 0 && 'text-amber-700', tone === 'muted' && value > 0 && 'text-slate-500')}>{value}</div>
      <div className="mt-0.5 text-[9px]">{label}</div>
    </button>
  )
}

function AccountAvatar({ account }: { account: AccountRecord }) {
  const letter = (account.displayName || account.accountInfo?.name || account.email).slice(0, 1).toUpperCase()
  return <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-blue-100 text-[11px] font-semibold text-blue-700">{letter}</div>
}

function CodexUsageSummary({ usage }: { usage?: CodexUsage }) {
  if (!usage) {
    return (
      <div className="mt-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[9px] font-semibold tracking-wide text-slate-600">Codex 额度 · 已用</span>
          <span className="rounded-full bg-white px-1.5 py-0.5 text-[8px] font-medium text-slate-400 ring-1 ring-slate-200">未查询</span>
        </div>
        <p className="mt-1 truncate text-[8px] text-slate-400">点击右侧刷新查看 5 小时 / 7 天额度</p>
      </div>
    )
  }
  if (usage.error) {
    return (
      <div className="mt-2 rounded-xl border border-amber-200 bg-amber-50/70 px-2.5 py-2" title={usage.error}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[9px] font-semibold text-amber-800">Codex 额度 · 已用</span>
          <span className="rounded-full bg-white/80 px-1.5 py-0.5 text-[8px] font-medium text-amber-700 ring-1 ring-amber-200">查询失败</span>
        </div>
        <p className="mt-1 truncate text-[8px] text-amber-700">点击右侧刷新重试 · 可用重置 {usage.resetCredits ? `${usage.resetCredits.availableCount} 次` : '未返回'}</p>
      </div>
    )
  }
  return (
    <div className="mt-2 w-full rounded-xl border border-slate-200/90 bg-white/90 p-2 shadow-[0_2px_8px_rgba(15,23,42,0.04)]">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[9px] font-semibold tracking-wide text-slate-600">Codex 额度 · 已用</span>
        {usage.fetchedAt && <span className="truncate text-[8px] text-slate-400">更新于 {formatUsageFetchedAt(usage.fetchedAt)}</span>}
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <CodexUsageWindow label="5 小时" window={usage.fiveHour} emptyLabel={usage.planType === 'pro' ? '该套餐未提供' : '接口未返回'} />
        <CodexUsageWindow label="7 天" window={usage.sevenDay} emptyLabel="接口未返回" />
      </div>
      <div className="mt-1.5 flex min-w-0 items-center justify-between gap-2 border-t border-slate-100 pt-1.5 text-[8px]">
        <span className="truncate text-slate-500">可用重置次数</span>
        <span className={cn('shrink-0 font-semibold tabular-nums', (usage.resetCredits?.availableCount ?? 0) > 0 ? 'text-amber-700' : 'text-slate-400')}>
          {usage.resetCredits ? `${usage.resetCredits.availableCount} 次` : '未返回'}
        </span>
      </div>
    </div>
  )
}

function CodexUsageWindow({ label, window, emptyLabel }: { label: string; window?: CodexUsage['fiveHour']; emptyLabel: string }) {
  const used = window?.usedPercent ?? (window?.remainingPercent === undefined ? undefined : 100 - window.remainingPercent)
  const hasValue = used !== undefined
  const width = hasValue ? Math.max(0, Math.min(100, used)) : 0
  return (
    <div className="min-w-0 rounded-lg bg-slate-50 px-2 py-1.5">
      <div className="flex items-center justify-between gap-1">
        <span className="truncate text-[9px] font-medium text-slate-600">{label}</span>
        <span className={cn('shrink-0 text-[10px] font-bold tabular-nums', usageTone(used))}>{hasValue ? formatPercent(used) : emptyLabel}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-label={`${label}已用额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={hasValue ? Math.round(width) : undefined}>
        <span className={cn('block h-full rounded-full transition-[width] duration-500', usageBarTone(used))} style={{ width: `${width}%` }} />
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-1 text-[8px] text-slate-400" title={formatResetLabel(window)}>
        <Clock3 className="h-2.5 w-2.5 shrink-0" />
        <span className="truncate">{formatResetLabel(window)}</span>
      </div>
    </div>
  )
}

function formatPercent(value: number | undefined) {
  return value === undefined ? '--' : `${Math.round(value)}%`
}

function usageTone(value: number | undefined) {
  if (value === undefined) return 'text-slate-500'
  if (value >= 90) return 'text-red-600'
  if (value >= 70) return 'text-amber-700'
  return 'text-emerald-700'
}

function usageBarTone(value: number | undefined) {
  if (value === undefined) return 'bg-slate-300'
  if (value >= 90) return 'bg-red-500'
  if (value >= 70) return 'bg-amber-500'
  return 'bg-emerald-500'
}

function formatResetLabel(window?: CodexUsage['fiveHour']) {
  if (window?.resetAt) {
    const date = new Date(window.resetAt)
    if (Number.isFinite(date.getTime())) {
      return `重置 ${date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
    }
  }
  const seconds = window?.resetAfterSeconds
  if (seconds !== undefined && Number.isFinite(seconds)) {
    const minutes = Math.max(1, Math.round(seconds / 60))
    if (minutes < 60) return `${minutes} 分钟后重置`
    const hours = Math.round(minutes / 60)
    return `${hours} 小时后重置`
  }
  return '重置时间未知'
}

function formatUsageFetchedAt(value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '刚刚'
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function StatusDot({ status }: { status: AccountStatus }) {
  if (status === 'archived') return <Archive className="h-3.5 w-3.5 text-slate-500" />
  if (status === 'importing') return <LoaderCircle className="h-3.5 w-3.5 animate-spin text-primary" />
  if (status === 'ready') return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
  if (status === 'expired') return <Clock3 className="h-3.5 w-3.5 text-amber-600" />
  if (status === 'error') return <AlertCircle className="h-3.5 w-3.5 text-destructive" />
  return <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
}

function statusLabel(status: AccountStatus) {
  return { idle: '待完善', importing: '正在连接', ready: '可正常使用', expired: '等待续签', error: '需要处理', archived: '已归档' }[status]
}

function EmptyList({ hasAccounts, onImport, archivedOnly, onShowArchived }: { hasAccounts: boolean; onImport: () => void; archivedOnly?: boolean; onShowArchived?: () => void }) {
  return (
    <div className="flex h-full min-h-64 flex-col items-center justify-center px-8 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-2xl bg-secondary text-muted-foreground">
        {hasAccounts ? <Search className="h-5 w-5" /> : <UploadCloud className="h-5 w-5" />}
      </div>
      <p className="mt-3 text-xs font-medium">{archivedOnly ? '所有账户均已归档' : hasAccounts ? '没有匹配的账户' : '还没有导入账户'}</p>
      <p className="mt-1 text-[11px] leading-5 text-muted-foreground">{archivedOnly ? '归档账户可随时恢复使用。' : hasAccounts ? '试试更换关键词或筛选条件' : '导入后即可查看资料、复制充值 Token 和直接登录。'}</p>
      {archivedOnly && onShowArchived && <button className="mt-4 rounded-xl border border-border bg-card px-4 py-2 text-xs font-semibold hover:bg-secondary" onClick={onShowArchived}>查看归档账户</button>}
      {!hasAccounts && <button className="mt-4 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground" onClick={onImport}>导入第一个账户</button>}
    </div>
  )
}

import { useEffect, useState } from 'react'
import { Activity, ChevronDown, Clock3, Cloud, Database, HardDrive, LoaderCircle, LockKeyhole, RefreshCw, RotateCw, Server, ShieldCheck, Wifi } from 'lucide-react'
import { toast } from 'sonner'
import type { DiagnosticCheck, SystemDiagnostics } from '../types'
import { cn, formatDate } from '../lib/utils'
import { useSettingsStore } from '../stores/settings'
import { useAccountStore } from '../stores/account'

export function DiagnosticsPanel() {
  const settings = useSettingsStore((state) => state.importSettings)
  const hydrateAccounts = useAccountStore((state) => state.hydrate)
  const [data, setData] = useState<SystemDiagnostics | null>(null)
  const [running, setRunning] = useState(false)
  const [repairing, setRepairing] = useState(false)

  const run = async () => {
    if (!window.electronAPI?.runDiagnostics) {
      toast.error('运行状态仅在桌面客户端可用')
      return
    }
    setRunning(true)
    const result = await window.electronAPI.runDiagnostics({ method: settings.loginMethod, proxy: settings.proxy, concurrency: settings.concurrency })
    setRunning(false)
    if (!result.success || !result.data) {
      toast.error(result.error || '检查失败，请稍后重试')
      return
    }
    setData(result.data)
    if (result.data.checks.every((check) => check.ok) && result.data.database.state === 'ready') toast.success('所有服务运行正常')
  }

  useEffect(() => { void run() }, [])

  const repairDatabase = async () => {
    if (!window.electronAPI?.repairDatabase) return
    setRepairing(true)
    const result = await window.electronAPI.repairDatabase()
    setRepairing(false)
    if (!result.success || !result.data) {
      toast.error('数据库自动恢复失败', { description: result.error || '请展开详情查看原因' })
      if (result.data) setData((current) => current ? { ...current, database: result.data! } : current)
      return
    }
    setData((current) => current ? { ...current, database: result.data! } : current)
    await hydrateAccounts()
    toast.success('账户数据库已经恢复')
  }

  const allHealthy = Boolean(data && data.database.state === 'ready' && data.checks.every((check) => check.ok))
  const issues = data ? data.checks.filter((check) => !check.ok).length + (data.database.state === 'ready' ? 0 : 1) : 0

  return <div className="mx-auto max-w-[1180px] space-y-5 pb-12">
    <header className="flex items-end justify-between"><div><p className="text-[11px] font-medium text-slate-500">服务与网络</p><h1 className="mt-1.5 text-2xl font-semibold text-slate-950">运行状态</h1><p className="mt-2 text-sm text-muted-foreground">检查账户服务、网络和数据保存状态。</p></div><div className="text-right"><p className="text-[10px] text-muted-foreground">{data ? `${data.appVersion} · ${friendlyPlatform(data.platform)}` : '正在读取客户端信息'}</p></div></header>

    <section className={cn('flex items-center justify-between rounded-xl border bg-white p-5', !data || running ? 'border-blue-200' : allHealthy ? 'border-emerald-200' : 'border-amber-200')}>
      <div className="flex items-center gap-4"><div className={cn('grid h-11 w-11 place-items-center rounded-full', !data || running ? 'bg-blue-50 text-blue-600' : allHealthy ? 'bg-emerald-50 text-emerald-600' : 'bg-amber-50 text-amber-700')}>{running ? <LoaderCircle className="h-5 w-5 animate-spin" /> : allHealthy ? <ShieldCheck className="h-5 w-5" /> : <Activity className="h-5 w-5" />}</div><div><h2 className="text-base font-semibold text-slate-900">{running ? '正在检查' : !data ? '尚未检查' : allHealthy ? '各项服务正常' : `${issues} 项需要处理`}</h2><p className="mt-1 text-xs text-muted-foreground">{running ? '通常几秒内完成' : allHealthy ? '可以正常导入和管理账户' : '查看下方详情并按提示处理'}</p></div></div>
      <div className="flex items-center gap-5"><span className="flex items-center gap-2 text-[10px] text-muted-foreground"><Clock3 className="h-3.5 w-3.5" />{data?.checkedAt ? `上次检查 ${formatDate(data.checkedAt)}` : '尚未完成检查'}</span><button className="flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50" onClick={() => void run()} disabled={running}>{running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}{running ? '检查中' : '重新检测'}</button></div>
    </section>

    <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {(data?.checks || []).map((check) => <ServiceCard key={check.id} check={check} />)}
      <DatabaseCard state={data?.database.state} count={data?.database.accountCount} error={data?.database.error} repairing={repairing} onRepair={() => void repairDatabase()} />
    </section>

    <section className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_390px]">
      <div className="rounded-xl border border-border bg-card p-5"><div className="flex items-center gap-3"><div className="grid h-9 w-9 place-items-center rounded-lg bg-blue-50 text-blue-600"><Wifi className="h-4 w-4" /></div><div><h3 className="text-sm font-semibold">无法导入时</h3><p className="mt-1 text-[11px] text-muted-foreground">按顺序检查网络和代理。</p></div></div><div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3"><Guidance icon={Wifi} title="检查网络" text="确认网络可以访问 ChatGPT" /><Guidance icon={Cloud} title="检查代理" text="确认代理地址和节点可用" /><Guidance icon={RotateCw} title="重新检测" text="调整后再次运行检查" /></div></div>
      <div className="rounded-xl border border-border bg-card p-5"><div className="flex items-center gap-3"><div className="grid h-9 w-9 place-items-center rounded-lg bg-slate-100 text-slate-600"><HardDrive className="h-4 w-4" /></div><div><h3 className="text-sm font-semibold">本机环境</h3><p className="mt-1 text-[11px] text-muted-foreground">版本和数据状态</p></div></div><dl className="mt-5 space-y-3 text-[11px]"><InfoLine label="客户端版本" value={data?.appVersion || '读取中'} /><InfoLine label="运行平台" value={data ? friendlyPlatform(data.platform) : '读取中'} /><InfoLine label="账户数据" value={data?.database.state === 'ready' ? `${data.database.accountCount || 0} 个账户已保存` : '暂时不可用'} good={data?.database.state === 'ready'} /></dl></div>
    </section>
  </div>
}

function ServiceCard({ check }: { check: DiagnosticCheck }) {
  const Icon = check.id === 'login-service' ? Server : check.id === 'chatgpt-session' ? LockKeyhole : Cloud
  const title = check.id === 'login-service' ? '账户服务' : check.name
  return <article className="overflow-hidden rounded-xl border border-border bg-card"><div className="p-5"><div className="flex items-center justify-between"><div className={cn('grid h-9 w-9 place-items-center rounded-lg', check.ok ? 'bg-emerald-50 text-emerald-600' : 'bg-amber-50 text-amber-700')}><Icon className="h-4 w-4" /></div><span className={cn('rounded px-2 py-1 text-[9px] font-semibold', check.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700')}>{check.ok ? '正常' : '需检查'}</span></div><h3 className="mt-4 text-sm font-semibold">{title}</h3><p className={cn('mt-2 text-xs font-medium', check.ok ? 'text-emerald-700' : 'text-amber-800')}>{check.ok ? '连接正常' : '暂时不可用'}</p><p className="mt-1 text-[10px] leading-4 text-muted-foreground">{check.ok ? friendlyCheckDescription(check.id) : '展开详情查看原因'}</p></div><details className="group border-t border-border bg-slate-50"><summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-[10px] text-muted-foreground"><span>{typeof check.latencyMs === 'number' ? `响应 ${check.latencyMs} ms` : '查看详情'}</span><ChevronDown className="h-3.5 w-3.5 transition group-open:rotate-180" /></summary><div className="border-t border-border px-4 py-3 text-[10px] leading-5 text-slate-600"><p>{check.detail}</p>{check.status && <p>HTTP {check.status}</p>}</div></details></article>
}

function DatabaseCard({ state, count, error, repairing, onRepair }: { state?: string; count?: number; error?: string; repairing: boolean; onRepair: () => void }) {
  const ok = state === 'ready'
  return <article className="overflow-hidden rounded-xl border border-border bg-card"><div className="p-5"><div className="flex items-center justify-between"><div className={cn('grid h-9 w-9 place-items-center rounded-lg', ok ? 'bg-emerald-50 text-emerald-600' : 'bg-amber-50 text-amber-700')}><Database className="h-4 w-4" /></div><span className={cn('rounded px-2 py-1 text-[9px] font-semibold', ok ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700')}>{ok ? '正常' : repairing ? '修复中' : '需检查'}</span></div><h3 className="mt-4 text-sm font-semibold">账户数据库</h3><p className={cn('mt-2 text-xs font-medium', ok ? 'text-emerald-700' : 'text-amber-800')}>{ok ? '保存正常' : repairing ? '正在自动恢复' : '暂时不可用'}</p><p className="mt-1 line-clamp-2 text-[10px] leading-4 text-muted-foreground" title={error}>{ok ? `已保存 ${count || 0} 个账户` : error || '可以尝试自动恢复，无需重启客户端'}</p>{!ok && <button className="mt-3 flex h-8 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-[10px] font-semibold text-white hover:bg-amber-700 disabled:opacity-50" disabled={repairing} onClick={onRepair}>{repairing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RotateCw className="h-3.5 w-3.5" />}{repairing ? '正在修复' : '自动修复'}</button>}</div><div className="border-t border-border bg-slate-50 px-4 py-3 text-[10px] text-muted-foreground">异常断开后自动检测并重连</div></article>
}

function Guidance({ icon: Icon, title, text }: { icon: typeof Wifi; title: string; text: string }) { return <div className="rounded-xl border border-border bg-secondary/30 p-4"><Icon className="h-4 w-4 text-primary" /><p className="mt-3 text-xs font-semibold">{title}</p><p className="mt-1 text-[10px] leading-4 text-muted-foreground">{text}</p></div> }
function InfoLine({ label, value, good }: { label: string; value: string; good?: boolean }) { return <div className="flex items-center justify-between"><dt className="text-muted-foreground">{label}</dt><dd className={cn('font-medium text-slate-700', good && 'text-emerald-700')}>{value}</dd></div> }
function friendlyPlatform(value: string) { return value.replace('win32', 'Windows').replace('x64', '64 位') }
function friendlyCheckDescription(id: string) { return id === 'login-service' ? '账户服务已启动。' : id === 'chatgpt-session' ? '客户端可以访问会话接口。' : '网络探测通过；完整登录仍需验证账户与登录流程。' }

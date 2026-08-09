import { useEffect, useState } from 'react'
import { Activity, CheckCircle2, Clock3, Database, HardDrive, LoaderCircle, RefreshCw, ShieldCheck, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import type { SystemDiagnostics } from '../types'
import { cn, formatDate } from '../lib/utils'

export function DiagnosticsPanel() {
  const [data, setData] = useState<SystemDiagnostics | null>(null)
  const [running, setRunning] = useState(false)

  const run = async () => {
    if (!window.electronAPI?.runDiagnostics) {
      toast.error('系统诊断仅在桌面客户端可用')
      return
    }
    setRunning(true)
    const result = await window.electronAPI.runDiagnostics()
    setRunning(false)
    if (!result.success || !result.data) {
      toast.error(result.error || '诊断失败')
      return
    }
    setData(result.data)
    if (result.data.checks.every((check) => check.ok)) toast.success('网络与本机环境检查通过')
  }

  useEffect(() => { void run() }, [])

  return <div className="mx-auto max-w-[1080px] space-y-5">
    <header className="flex items-end justify-between"><div><p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-primary">Health center</p><h1 className="mt-2 text-2xl font-semibold tracking-tight">系统诊断</h1><p className="mt-2 text-sm text-muted-foreground">快速定位安装后请求失败、代理、DNS、证书和服务端异常。</p></div><button className="flex h-10 items-center gap-2 bg-slate-900 px-4 text-xs font-semibold text-white disabled:opacity-50" onClick={() => void run()} disabled={running}>{running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}{running ? '检测中' : '重新检测'}</button></header>

    <section className="grid grid-cols-3 divide-x divide-border border border-border bg-card">
      <Info icon={HardDrive} label="客户端版本" value={data?.appVersion || '读取中…'} />
      <Info icon={Activity} label="运行环境" value={data?.platform || '读取中…'} />
      <Info icon={ShieldCheck} label="本地凭证加密" value={data ? data.encryptionAvailable ? '系统加密可用' : '系统加密不可用' : '读取中…'} tone={data?.encryptionAvailable ? 'success' : undefined} />
    </section>

    <section className="border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-5 py-4"><div><h2 className="text-sm font-semibold">网络服务</h2><p className="mt-1 text-xs text-muted-foreground">检测只验证连通性，不会提交账户密码或凭证。</p></div>{data?.checkedAt && <span className="flex items-center gap-2 text-[10px] text-muted-foreground"><Clock3 className="h-3.5 w-3.5" />{formatDate(data.checkedAt)}</span>}</div>
      <div className="divide-y divide-border">
        {running && !data ? <div className="grid min-h-48 place-items-center"><LoaderCircle className="h-6 w-6 animate-spin text-primary" /></div> : data?.checks.map((check) => <div key={check.id} className="grid grid-cols-[32px_1fr_100px_120px] items-center gap-3 px-5 py-4">{check.ok ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <XCircle className="h-4 w-4 text-red-600" />}<div><p className="text-xs font-semibold">{check.name}</p><p className={cn('mt-1 text-[10px]', check.ok ? 'text-muted-foreground' : 'text-red-600')}>{check.detail}</p></div><span className="text-right text-[11px] tabular-nums text-muted-foreground">{check.status ? `HTTP ${check.status}` : '—'}</span><span className="text-right text-[11px] tabular-nums text-muted-foreground">{typeof check.latencyMs === 'number' ? `${check.latencyMs} ms` : '—'}</span></div>)}
      </div>
    </section>

    <section className="border border-blue-100 bg-blue-50 px-5 py-4"><div className="flex gap-3"><Database className="mt-0.5 h-4 w-4 text-blue-700" /><div><p className="text-xs font-semibold text-blue-900">出现 fetch failed 时</p><p className="mt-1 text-[11px] leading-5 text-blue-800">先运行本页检测。DNS、系统代理或证书失败会显示具体原因；服务可达但账户请求失败时，再检查 API Key、Token 是否过期以及上游 HTTP 状态。</p></div></div></section>
  </div>
}

function Info({ icon: Icon, label, value, tone }: { icon: typeof Activity; label: string; value: string; tone?: 'success' }) {
  return <div className="flex items-center gap-3 p-5"><div className={cn('grid h-9 w-9 place-items-center bg-secondary text-muted-foreground', tone === 'success' && 'bg-emerald-50 text-emerald-700')}><Icon className="h-4 w-4" /></div><div><p className="text-[10px] text-muted-foreground">{label}</p><p className="mt-1 text-xs font-semibold">{value}</p></div></div>
}

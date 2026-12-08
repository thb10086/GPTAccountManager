import { lazy, Suspense, useEffect, useState } from 'react'
import { Activity, CreditCard, KeyRound, Layers3, LoaderCircle, Settings, UsersRound, Undo2 } from 'lucide-react'
import { Toaster } from 'sonner'
import { AccountPanel } from './components/AccountPanel'
import { DetailPanel } from './components/DetailPanel'
import { useAccountStore } from './stores/account'
import { useSettingsStore } from './stores/settings'
import { useRechargeQueueStore } from './stores/recharge-queue'
import { cn } from './lib/utils'

const RechargeCenter = lazy(() => import('./components/RechargeCenter').then((module) => ({ default: module.RechargeCenter })))
const RefundCenter = lazy(() => import('./components/RefundCenter').then((module) => ({ default: module.RefundCenter })))
const CredentialConverter = lazy(() => import('./components/CredentialConverter').then((module) => ({ default: module.CredentialConverter })))
const DiagnosticsPanel = lazy(() => import('./components/DiagnosticsPanel').then((module) => ({ default: module.DiagnosticsPanel })))
const SettingsPanel = lazy(() => import('./components/SettingsPanel').then((module) => ({ default: module.SettingsPanel })))

type ModuleId = 'accounts' | 'recharge' | 'refund' | 'converter' | 'diagnostics' | 'settings'

const modules: Array<{ id: ModuleId; label: string; description: string; icon: typeof UsersRound }> = [
  { id: 'accounts', label: '账户', description: '查看和管理账户', icon: UsersRound },
  { id: 'recharge', label: '充值', description: '套餐与批量充值', icon: CreditCard },
  { id: 'refund', label: '退款', description: '定时退款与处理记录', icon: Undo2 },
  { id: 'converter', label: '转换', description: '整理和导出凭证', icon: KeyRound },
  { id: 'diagnostics', label: '状态', description: '检查服务与网络', icon: Activity },
  { id: 'settings', label: '设置', description: '登录和导入选项', icon: Settings },
]

export default function App() {
  const hydrated = useAccountStore((state) => state.hydrated)
  const hydrate = useAccountStore((state) => state.hydrate)
  const hydrateSettings = useSettingsStore((state) => state.hydrate)
  const hydrateRechargeQueue = useRechargeQueueStore((state) => state.hydrate)
  const accounts = useAccountStore((state) => state.accounts)
  const [activeModule, setActiveModule] = useState<ModuleId>('accounts')

  useEffect(() => {
    // Profile-enrichment recovery needs the persisted proxy/concurrency values.
    // Settings is a single indexed row, so load it before scheduling account work.
    void hydrateSettings().then(() => hydrate()).then(() => hydrateRechargeQueue())
  }, [hydrate, hydrateSettings, hydrateRechargeQueue])

  useEffect(() => window.electronAPI?.onRefundAccountInfo?.(({ accountId, accountInfo, credentials }) => {
    // Apply the authoritative refreshed profile to current renderer state so a
    // later ordinary account save cannot restore the old subscription label.
    void useAccountStore.getState().updateAccountInfo(accountId, accountInfo, credentials).catch(() => {
      // Main process has already persisted this snapshot; normal save retry recovers.
    })
  }), [])

  if (!hydrated) {
    return <div className="grid h-screen place-items-center bg-[#f6f7f9]"><div className="flex flex-col items-center gap-4"><div className="grid h-11 w-11 place-items-center rounded-xl bg-blue-600 text-white"><Layers3 className="h-5 w-5" /></div><div className="flex items-center gap-2 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin text-blue-600" />正在打开账户管理器</div></div></div>
  }

  return (
    <div className="consumer-shell flex h-screen min-h-[680px] overflow-hidden bg-[#f6f7f9] text-foreground">
      <aside className="flex w-[208px] shrink-0 flex-col border-r border-slate-200 bg-white px-3 py-4 xl:w-[220px]">
        <div className="flex items-center gap-3 px-3 py-2">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-blue-600 text-white shadow-sm"><Layers3 className="h-5 w-5" strokeWidth={2.2} /></span>
          <div><p className="text-[13px] font-semibold leading-5 text-slate-950">GPT 账户助手</p><p className="text-[10px] font-medium text-slate-500">账户与充值工具</p></div>
        </div>
        <div className="mx-3 my-4 h-px bg-slate-100" />
        <nav className="space-y-1.5" aria-label="功能模块">
          {modules.map((module) => {
            const Icon = module.icon
            return <button key={module.id} aria-current={activeModule === module.id ? 'page' : undefined} onClick={() => setActiveModule(module.id)} className={cn('group flex min-h-[58px] w-full items-center gap-3 rounded-[10px] border px-2.5 py-2 text-left transition-colors', activeModule === module.id ? 'border-blue-200 bg-blue-50 text-blue-800 shadow-sm' : 'border-transparent text-slate-600 hover:border-slate-200 hover:bg-slate-50 hover:text-slate-950')}><span className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors', activeModule === module.id ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-500 group-hover:bg-white group-hover:text-slate-700')}><Icon className="h-[18px] w-[18px]" strokeWidth={2.1} /></span><span className="min-w-0 flex-1"><span className="block text-[13px] font-semibold">{module.label}</span><span className={cn('mt-0.5 block truncate text-[11px]', activeModule === module.id ? 'text-blue-600' : 'text-slate-500')}>{module.description}</span></span></button>
          })}
        </nav>
        <div className="mt-auto border-t border-slate-100 px-3 pt-4">
          <p className="text-[12px] font-semibold text-slate-700">{accounts.length} 个账户</p>
          <p className="mt-1 text-[10px] text-slate-500">GPT Account Manager {__APP_VERSION__}</p>
        </div>
      </aside>

      <div className="min-w-0 flex flex-1 flex-col overflow-hidden">
        {activeModule === 'accounts' && <div className="flex min-h-0 flex-1"><aside className="w-[368px] shrink-0 border-r border-border/80 bg-[#fbfbfd] xl:w-[396px]"><AccountPanel /></aside><main className="min-w-0 flex-1 overflow-hidden"><DetailPanel /></main></div>}
        <Suspense fallback={<ModuleFallback />}>
          {activeModule === 'recharge' && <main className="h-full overflow-y-auto px-8 py-7"><RechargeCenter /></main>}
          {activeModule === 'refund' && <main className="h-full overflow-y-auto px-5 py-6 xl:px-8"><RefundCenter /></main>}
          {activeModule === 'converter' && <main className="h-full overflow-y-auto px-8 py-7"><CredentialConverter /></main>}
          {activeModule === 'diagnostics' && <main className="h-full overflow-y-auto px-8 py-7"><DiagnosticsPanel /></main>}
          {activeModule === 'settings' && <main className="h-full overflow-y-auto px-8 py-7"><SettingsPanel /></main>}
        </Suspense>
      </div>
      <Toaster position="top-center" richColors toastOptions={{ className: 'font-sans', style: { borderRadius: '8px' } }} />
    </div>
  )
}

function ModuleFallback() {
  return <div className="grid h-full place-items-center"><div className="flex items-center gap-2 text-xs text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin text-blue-600" />正在打开</div></div>
}

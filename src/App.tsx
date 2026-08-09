import { useEffect, useState } from 'react'
import { Activity, KeyRound, Layers3, LoaderCircle, Settings, UsersRound } from 'lucide-react'
import { Toaster } from 'sonner'
import { AccountPanel } from './components/AccountPanel'
import { CredentialConverter } from './components/CredentialConverter'
import { DetailPanel } from './components/DetailPanel'
import { DiagnosticsPanel } from './components/DiagnosticsPanel'
import { SettingsPanel } from './components/SettingsPanel'
import { useAccountStore } from './stores/account'
import { cn } from './lib/utils'

type ModuleId = 'accounts' | 'converter' | 'diagnostics' | 'settings'

const modules: Array<{ id: ModuleId; label: string; description: string; icon: typeof UsersRound }> = [
  { id: 'accounts', label: '账户管理', description: '账户、支付与归档', icon: UsersRound },
  { id: 'converter', label: '凭证转换', description: '批量转换与校验', icon: KeyRound },
  { id: 'diagnostics', label: '系统诊断', description: '网络与本机环境', icon: Activity },
  { id: 'settings', label: '设置', description: '并发与导入策略', icon: Settings },
]

export default function App() {
  const hydrated = useAccountStore((state) => state.hydrated)
  const hydrate = useAccountStore((state) => state.hydrate)
  const accounts = useAccountStore((state) => state.accounts)
  const [activeModule, setActiveModule] = useState<ModuleId>('accounts')

  useEffect(() => { void hydrate() }, [hydrate])

  if (!hydrated) {
    return <div className="grid h-screen place-items-center bg-background"><div className="flex items-center gap-3 text-sm text-muted-foreground"><LoaderCircle className="h-5 w-5 animate-spin text-primary" />正在读取本地账户库…</div></div>
  }

  return (
    <div className="flex h-screen min-h-[680px] flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-[62px] shrink-0 items-center border-b border-border bg-card px-5">
        <div className="flex w-[300px] shrink-0 items-center gap-3">
          <div className="grid h-9 w-9 place-items-center bg-slate-900 text-white"><Layers3 className="h-4 w-4" /></div>
          <div><p className="text-sm font-semibold leading-4">GPT Account Manager</p><p className="mt-1 text-[9px] uppercase tracking-[0.18em] text-muted-foreground">Local workspace</p></div>
        </div>
        <nav className="flex h-full items-center gap-1" aria-label="功能模块">
          {modules.map((module) => {
            const Icon = module.icon
            return <button key={module.id} onClick={() => setActiveModule(module.id)} className={cn('group relative flex h-full min-w-[132px] items-center gap-3 px-4 text-left transition', activeModule === module.id ? 'text-foreground' : 'text-muted-foreground hover:bg-secondary/50 hover:text-foreground')}><Icon className={cn('h-4 w-4', activeModule === module.id && 'text-primary')} /><span><span className="block text-xs font-semibold">{module.label}</span><span className="mt-0.5 block text-[9px] text-muted-foreground">{module.description}</span></span>{activeModule === module.id && <span className="absolute inset-x-3 bottom-0 h-0.5 bg-primary" />}</button>
          })}
        </nav>
        <div className="ml-auto text-right"><p className="text-xs font-semibold tabular-nums">{accounts.length} 个账户</p><p className="mt-1 text-[9px] text-muted-foreground">本地加密存储</p></div>
      </header>

      <div className="min-h-0 flex-1 overflow-hidden">
        {activeModule === 'accounts' && <div className="flex h-full"><aside className="w-[328px] shrink-0 border-r border-border bg-[#f8f8f7]"><AccountPanel /></aside><main className="min-w-0 flex-1 overflow-hidden"><DetailPanel /></main></div>}
        {activeModule === 'converter' && <main className="h-full overflow-y-auto p-7"><CredentialConverter /></main>}
        {activeModule === 'diagnostics' && <main className="h-full overflow-y-auto p-7"><DiagnosticsPanel /></main>}
        {activeModule === 'settings' && <main className="h-full overflow-y-auto p-7"><SettingsPanel /></main>}
      </div>
      <Toaster position="top-center" richColors toastOptions={{ className: 'font-sans', style: { borderRadius: '8px' } }} />
    </div>
  )
}

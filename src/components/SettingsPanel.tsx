import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Archive, Check, CircleAlert, Cpu, Gauge, Globe, LoaderCircle, Radar, RefreshCw, RotateCcw, Server, ShieldCheck, Trash2, Wifi } from 'lucide-react'
import { toast } from 'sonner'
import { DEFAULT_LOCAL_PROXY, useSettingsStore } from '../stores/settings'
import { cn } from '../lib/utils'
import type { ImportSettings, LoginServiceStatus, SystemCapacityRecommendation } from '../types'
import { ThirdPartyLoginSettings } from './ThirdPartyLoginSettings'
import { normalizeProxyPoolText, parseProxyPool, proxyProtocolLabel, validateProxyPool } from '../lib/proxy'

const fields: Array<{ key: 'concurrency' | 'openaiConcurrency' | 'batchSize' | 'retryCount'; label: string; description: string; min: number; max: number; suffix: string }> = [
  { key: 'concurrency', label: '邮箱等待并发', description: '同时保持多少个账户等待邮箱验证码。完成一个会立即补入下一个，不再等待整批结束。', min: 1, max: 24, suffix: '个' },
  { key: 'openaiConcurrency', label: 'OpenAI 登录并发', description: '同一时间最多让几个账户访问 OpenAI 登录/注册接口。单静态代理建议保持 3；配置多行代理池或动态轮换隧道时可提高至 6–12。', min: 1, max: 12, suffix: '个' },
  { key: 'batchSize', label: '单轮账户上限', description: '账户较多时会自动分轮处理；每轮完成即保存，不需要手动拆分文件。', min: 5, max: 200, suffix: '个' },
  { key: 'retryCount', label: '失败自动重试', description: '只重试网络波动与临时限流，令牌失效、手机号门禁等确定性错误会立即终止，不浪费时间。', min: 0, max: 3, suffix: '次' },
]

const capacityProfileName: Record<SystemCapacityRecommendation['profile'], string> = {
  conservative: '稳健模式',
  balanced: '均衡模式',
  performance: '高性能模式',
}

export function SettingsPanel() {
  const settings = useSettingsStore((state) => state.importSettings)
  const update = useSettingsStore((state) => state.updateImportSettings)
  const reset = useSettingsStore((state) => state.resetImportSettings)
  const isLocal = settings.loginMethod === 'local'
  const [proxyDraft, setProxyDraft] = useState(settings.proxy)
  const [serviceStatus, setServiceStatus] = useState<LoginServiceStatus | null>(null)
  const [restarting, setRestarting] = useState(false)
  const [testingProxy, setTestingProxy] = useState(false)
  const [detectingProxy, setDetectingProxy] = useState(false)
  const [capacity, setCapacity] = useState<SystemCapacityRecommendation | null>(null)
  const automaticProxyLookupStarted = useRef(false)
  const visibleFields = isLocal
    ? fields.filter((field) => field.key !== 'batchSize')
    : fields.filter((field) => field.key !== 'openaiConcurrency').map((field) => field.key === 'concurrency'
      ? { ...field, label: '同时提交任务', description: '同一时间向第三方服务提交的任务数量。' }
      : field)

  useEffect(() => setProxyDraft(settings.proxy), [settings.proxy])
  useEffect(() => {
    void window.electronAPI?.getSystemCapacity?.().then((result) => {
      if (result.success && result.data) setCapacity(result.data)
    })
  }, [])
  useEffect(() => {
    let active = true
    const load = async () => {
      const result = await window.electronAPI?.getLoginServiceStatus?.()
      if (active && result?.data) setServiceStatus(result.data)
    }
    void load()
    const timer = window.setInterval(() => void load(), 2_000)
    return () => { active = false; window.clearInterval(timer) }
  }, [])
  useEffect(() => {
    if (automaticProxyLookupStarted.current || settings.proxy !== DEFAULT_LOCAL_PROXY) return
    automaticProxyLookupStarted.current = true
    void window.electronAPI?.detectProxy?.(settings.proxy).then((result) => {
      if (!result?.success || !result.data || result.data.proxy === settings.proxy) return
      const proxy = normalizeProxyPoolText(result.data.proxy)
      if (!proxy || validateProxyPool(proxy)) return
      setProxyDraft(proxy)
      update({ proxy })
      toast.success('已自动切换到本机代理', {
        description: `${result.data.sourceLabel} · ${result.data.protocol} · ${result.data.latencyMs} ms`,
      })
    })
  }, [settings.proxy, update])

  const restartService = async () => {
    setRestarting(true)
    const result = await window.electronAPI?.restartLoginService?.()
    if (result?.data) setServiceStatus(result.data)
    setRestarting(false)
  }

  const saveProxy = (value = proxyDraft) => {
    const normalized = normalizeProxyPoolText(value)
    const error = validateProxyPool(normalized)
    if (error) {
      toast.error('代理地址无法保存', { description: error })
      return false
    }
    setProxyDraft(normalized)
    update({ proxy: normalized })
    return true
  }

  const autoDetectProxy = async (showFailure = true, showSuccess = true) => {
    setDetectingProxy(true)
    const result = await window.electronAPI?.detectProxy?.(parseProxyPool(proxyDraft)[0] || '')
    setDetectingProxy(false)
    if (!result?.success || !result.data) {
      if (showFailure) toast.error('没有找到可用的本机代理', { description: result?.error || '请启动代理客户端，或手动填写代理地址' })
      return ''
    }
    const proxy = normalizeProxyPoolText(result.data.proxy)
    if (!saveProxy(proxy)) return ''
    if (showSuccess) {
      toast.success('已自动识别可用代理', {
        description: `${result.data.sourceLabel} · ${result.data.protocol} · ${result.data.latencyMs} ms`,
      })
    }
    return proxy
  }

  const testProxy = async () => {
    let proxy = normalizeProxyPoolText(proxyDraft)
    if (!proxy) {
      proxy = await autoDetectProxy(false)
      if (!proxy) {
        toast.error('请先填写代理地址', { description: '也可以点击“自动识别”查找本机正在运行的代理' })
        return
      }
    }
    if (!saveProxy(proxy)) return
    const probeProxy = parseProxyPool(proxy)[0] || proxy
    setTestingProxy(true)
    const result = await window.electronAPI?.runDiagnostics?.({
      method: settings.loginMethod,
      proxy: probeProxy,
      concurrency: settings.concurrency,
    })
    setTestingProxy(false)
    const networkChecks = result?.data?.checks.filter((check) => check.id !== 'login-service') || []
    if (result?.success && networkChecks.length > 0 && networkChecks.every((check) => check.ok)) {
      toast.success('网络探测通过', { description: '已检查当前登录方式的连接；账户登录结果仍以实际登录为准' })
      return
    }
    const detail = networkChecks.find((check) => !check.ok)?.detail
    toast.error('登录连接仍有异常', { description: detail || result?.error || '请检查代理地址和节点，或点击“自动识别”后重新测试' })
  }

  return <div className="mx-auto max-w-[1080px] space-y-5 pb-12">
    <header className="flex items-end justify-between"><div><p className="text-[11px] font-medium text-slate-500">应用设置</p><h1 className="mt-1.5 text-2xl font-semibold text-slate-950">设置</h1><p className="mt-2 text-sm text-muted-foreground">登录方式、网络和批量导入选项。</p></div><button className="flex h-10 items-center gap-2 rounded-lg border border-border bg-white px-4 text-xs font-semibold text-slate-600 hover:bg-slate-50" onClick={reset}><RotateCcw className="h-4 w-4" />恢复默认</button></header>

    <section className="rounded-2xl border border-border bg-card p-5 shadow-sm">
      <SectionHeader icon={ShieldCheck} title="登录方式" text="选择系统获取账户登录状态的方式" />
      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <LoginChoice active={isLocal} icon={<Cpu className="h-5 w-5" />} title="应用内登录" badge="默认" description="由内置服务完成登录和验证码处理" onSelect={() => update({ loginMethod: 'local' })}>
          <div className={cn('mt-4 flex items-center justify-between rounded-xl border px-3 py-2.5', serviceStatus?.state === 'error' ? 'border-amber-200 bg-amber-50' : 'border-emerald-100 bg-emerald-50/70')}><span className={cn('flex items-center gap-2 text-[11px] font-semibold', serviceStatus?.state === 'error' ? 'text-amber-800' : 'text-emerald-700')}>{serviceStatus?.state === 'starting' || restarting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : serviceStatus?.state === 'error' ? <CircleAlert className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}{serviceStatus?.state === 'ready' ? '账户服务运行正常' : serviceStatus?.state === 'error' ? '账户服务需要恢复' : '正在准备账户服务'}</span><button className="flex items-center gap-1.5 rounded-lg border border-current/10 bg-white/70 px-2.5 py-1.5 text-[10px] font-medium disabled:opacity-50" onClick={(event) => { event.stopPropagation(); void restartService() }} disabled={restarting}><RefreshCw className={cn('h-3.5 w-3.5', restarting && 'animate-spin')} />重启服务</button></div>
        </LoginChoice>
        <LoginChoice active={!isLocal} icon={<Server className="h-5 w-5" />} title="第三方服务" description="兼容现有服务配置，适合已有外部登录环境" onSelect={() => update({ loginMethod: 'thirdparty' })} />
      </div>
      {isLocal && <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4"><div className="flex items-start justify-between gap-4"><div className="flex items-start gap-3"><span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white text-blue-600 ring-1 ring-slate-200"><Globe className="h-4 w-4" /></span><div><div className="flex items-center gap-2"><label htmlFor="local-proxy" className="text-xs font-semibold text-slate-800">网络代理 / 代理池</label><span className="rounded bg-blue-100 px-1.5 py-0.5 text-[9px] font-semibold text-blue-700">支持多行轮询</span></div><p className="mt-1 text-[10px] leading-5 text-slate-500">支持填单条代理，或每行一条代理自动按账号轮询分配；微软邮箱接码默认直连并在异常时自动回退代理。</p></div></div><span className={cn('mt-1 text-[10px] font-medium', proxyDraft.trim() ? 'text-emerald-700' : 'text-amber-700')}>{proxyDraft.trim() ? proxyProtocolLabel(proxyDraft) : '未填写'}</span></div><div className="mt-4 flex flex-wrap items-start gap-2"><textarea id="local-proxy" rows={2} className="min-h-[42px] min-w-0 flex-1 resize-y rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={proxyDraft} placeholder={`${DEFAULT_LOCAL_PROXY}\n（如需代理池，每行一条自动轮询）`} onChange={(event) => setProxyDraft(event.target.value)} onBlur={() => saveProxy()} /><button className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50" onClick={() => { setProxyDraft(DEFAULT_LOCAL_PROXY); update({ proxy: DEFAULT_LOCAL_PROXY }) }}>填入 7890</button><button className="flex h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50" onClick={() => void autoDetectProxy()} disabled={detectingProxy || testingProxy}>{detectingProxy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Radar className="h-3.5 w-3.5" />}{detectingProxy ? '识别中' : '自动识别'}</button><button className="flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50" onClick={() => void testProxy()} disabled={testingProxy || detectingProxy}>{testingProxy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Wifi className="h-3.5 w-3.5" />}{testingProxy ? '检测中' : '测试连接'}</button></div><p className="mt-2 text-[10px] leading-5 text-slate-500">支持 HTTP、HTTPS、SOCKS4、SOCKS5；支持多行代理池轮询（测试连接默认探测第一条节点）。</p>{serviceStatus?.error && <details className="mt-3"><summary className="cursor-pointer text-[10px] font-medium text-amber-700">查看服务详情</summary><p className="mt-2 break-all rounded-lg bg-amber-50 p-3 font-mono text-[10px] leading-5 text-amber-800">{serviceStatus.error}</p></details>}</div>}
      {!isLocal && <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4"><div className="flex items-start justify-between gap-4"><div className="flex items-start gap-3"><span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white text-blue-600 ring-1 ring-slate-200"><Globe className="h-4 w-4" /></span><div><label htmlFor="third-party-proxy" className="text-xs font-semibold text-slate-800">第三方服务出网代理</label><p className="mt-1 text-[10px] leading-5 text-slate-500">第三方登录接口请求也会通过这里配置的代理发送；支持代理账号密码。</p></div></div><span className="mt-1 text-[10px] font-medium text-slate-500">{proxyDraft.trim() ? proxyProtocolLabel(proxyDraft) : '直连'}</span></div><div className="mt-4 flex flex-wrap gap-2"><input id="third-party-proxy" className="h-10 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 font-mono text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={proxyDraft} placeholder="http://user:pass@host:port 或 socks5://host:port" onChange={(event) => setProxyDraft(event.target.value)} onBlur={() => saveProxy()} onKeyDown={(event) => { if (event.key === 'Enter') { saveProxy(); void testProxy() } }} /><button className="flex h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50" onClick={() => void autoDetectProxy()} disabled={detectingProxy || testingProxy}>{detectingProxy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Radar className="h-3.5 w-3.5" />}{detectingProxy ? '识别中' : '自动识别'}</button><button className="flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50" onClick={() => void testProxy()} disabled={testingProxy || detectingProxy}>{testingProxy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Wifi className="h-3.5 w-3.5" />}{testingProxy ? '检测中' : '测试连接'}</button></div><p className="mt-2 text-[10px] leading-5 text-slate-500">支持 HTTP、HTTPS、SOCKS4、SOCKS5、协议别名、base64 凭证和常见供应商粘贴格式；留空时自动查找本机代理。</p></div>}
      {!isLocal && <ThirdPartyLoginSettings />}
    </section>

    <section className="rounded-xl border border-border bg-card p-5">
      <SectionHeader icon={Gauge} title="批量导入" text={isLocal ? '系统会自动分轮、排队和保存；你只需选择适合这台电脑的处理强度' : '设置每次处理的账户数量和失败重试方式'} />
      {capacity && (
        <div className="mt-5 rounded-xl border border-blue-100 bg-blue-50/70 p-4">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
            <div>
              <div className="flex items-center gap-2"><p className="text-xs font-semibold text-blue-950">适合本机的推荐设置</p><span className="rounded-full bg-white px-2 py-0.5 text-[9px] font-semibold text-blue-700 ring-1 ring-blue-100">{capacityProfileName[capacity.profile]}</span></div>
              <p className="mt-1.5 text-[10px] leading-5 text-blue-700">{capacity.reason} 设置不会自动修改，由你确认后应用。</p>
            </div>
            <button className="h-9 shrink-0 rounded-lg bg-blue-600 px-4 text-[11px] font-semibold text-white hover:bg-blue-700" onClick={() => update(capacity.recommended)}>应用推荐设置</button>
          </div>
          <div className={cn('mt-3 grid grid-cols-1 gap-2', isLocal ? 'sm:grid-cols-2' : 'sm:grid-cols-3')}>
            {isLocal ? <>
              <RecommendationMetric label="OpenAI 登录并发" value={`${capacity.recommended.openaiConcurrency} 个账户`} />
              <RecommendationMetric label="邮箱等待并发" value={`${capacity.recommended.concurrency} 个账户`} />
            </> : <>
              <RecommendationMetric label="同时提交任务" value={`${capacity.recommended.concurrency} 个任务`} />
              <RecommendationMetric label="每个任务账户数" value={`${capacity.recommended.batchSize} 个账户`} />
              <RecommendationMetric label="失败重试" value={`${settings.retryCount} 次`} />
            </>}
          </div>
        </div>
      )}
      <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
        <div className="space-y-5">{visibleFields.map((field) => <SettingRange key={field.key} field={field} settings={settings} onChange={(value) => update({ [field.key]: value })} />)}</div>
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50 p-5">
          <div><p className="text-xs font-semibold text-slate-700">当前处理方式</p><p className="mt-3 text-sm font-semibold leading-7 text-slate-900">{isLocal ? `OpenAI 登录并发 ${settings.openaiConcurrency} 个` : `同时提交 ${settings.concurrency} 个任务`}</p><p className="text-sm font-semibold leading-7 text-slate-900">{isLocal ? `邮箱等待并发 ${settings.concurrency} 个` : `每轮最多 ${settings.batchSize} 个账户`}</p><p className="text-sm font-semibold leading-7 text-slate-900">失败自动重试 {settings.retryCount} 次</p><p className="mt-2 text-[10px] leading-5 text-slate-500">系统会在后台滚动补位，完成一个就保存并开始下一个；慢账户不会再卡住后续任务。</p></div>
          <div className="mt-6 rounded-lg bg-white p-3 text-[10px] leading-5 text-slate-600 ring-1 ring-slate-200">导入更多账户时无需调大到最高值。过高的处理强度不一定更快，网络和邮箱响应通常才是主要耗时。</div>
        </div>
      </div>
    </section>

    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <section className="rounded-xl border border-border bg-card p-5"><SectionHeader icon={Archive} title="账户维护" text="归档与删除的处理方式" /><div className="mt-5 space-y-3"><InfoLine icon={Archive} text="归档账户会保留历史资料，可以随时恢复" /><InfoLine icon={Trash2} text="永久删除会同时清理该账户的本地浏览器数据" /><InfoLine icon={Cpu} text="只有导入或手动更新时才会重新请求账户资料" /></div></section>
      <section className="rounded-xl border border-border bg-card p-5"><SectionHeader icon={Server} title="导入格式" text="每行输入一个账户" /><div className="mt-5 rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-[11px] leading-7 text-slate-600"><p><span className="text-blue-700">邮箱</span>----邮箱密码</p><p><span className="text-blue-700">邮箱</span>----邮箱密码----GPT 密码</p><p><span className="text-blue-700">微软邮箱</span>----密码----client_id----refresh_token</p></div><p className="mt-3 text-[10px] leading-5 text-muted-foreground">微软四段式自动走 Graph/IMAP OAuth2 接码；未注册 GPT 的邮箱会自动完成协议注册并标记为「新注册」。</p></section>
    </div>
  </div>
}

function LoginChoice({ active, icon, title, badge, description, onSelect, children }: { active: boolean; icon: ReactNode; title: string; badge?: string; description: string; onSelect: () => void; children?: ReactNode }) { return <div role="button" tabIndex={0} onClick={onSelect} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect() } }} className={cn('rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-200', active ? 'border-blue-300 bg-blue-50/60' : 'border-border bg-white hover:border-slate-300 hover:bg-slate-50')}><div className="flex items-start gap-3"><span className={cn('grid h-10 w-10 place-items-center rounded-lg', active ? 'bg-blue-600 text-white' : 'bg-secondary text-muted-foreground')}>{icon}</span><span className="min-w-0 flex-1"><span className="flex items-center gap-2"><span className="text-sm font-semibold">{title}</span>{badge && <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[9px] font-semibold text-blue-700">{badge}</span>}{active && <Check className="ml-auto h-4 w-4 text-blue-600" />}</span><span className="mt-1.5 block text-[11px] leading-5 text-muted-foreground">{description}</span></span></div>{children}</div> }
function SectionHeader({ icon: Icon, title, text }: { icon: typeof ShieldCheck; title: string; text: string }) { return <div className="flex items-center gap-3"><div className="grid h-9 w-9 place-items-center rounded-lg bg-blue-50 text-blue-700"><Icon className="h-4 w-4" /></div><div><h2 className="text-sm font-semibold">{title}</h2><p className="mt-1 text-[11px] text-muted-foreground">{text}</p></div></div> }
function SettingRange({ field, settings, onChange }: { field: typeof fields[number]; settings: ImportSettings; onChange: (value: number) => void }) { return <div><div className="flex items-start justify-between"><div><label htmlFor={`setting-${field.key}`} className="text-xs font-semibold text-slate-700">{field.label}</label><p className="mt-1 max-w-xl text-[10px] leading-5 text-muted-foreground">{field.description}</p></div><div className="flex h-9 w-[74px] items-center justify-center rounded-lg border border-border bg-background text-xs font-semibold tabular-nums">{settings[field.key]} {field.suffix}</div></div><input id={`setting-${field.key}`} type="range" min={field.min} max={field.max} value={settings[field.key]} onChange={(event) => onChange(Number(event.target.value))} className="mt-3 h-1.5 w-full accent-blue-600" /></div> }
function RecommendationMetric({ label, value }: { label: string; value: string }) { return <div className="rounded-lg border border-blue-100 bg-white/90 px-3 py-2.5"><p className="text-[9px] font-medium text-slate-500">{label}</p><p className="mt-1 text-xs font-semibold text-slate-900">{value}</p></div> }
function InfoLine({ icon: Icon, text }: { icon: typeof ShieldCheck; text: string }) { return <div className="flex items-center gap-3 rounded-lg bg-slate-50 px-3 py-2.5 text-[11px] text-slate-600"><Icon className="h-4 w-4 text-slate-500" />{text}</div> }

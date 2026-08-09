import { Gauge, RotateCcw, Server, ShieldCheck } from 'lucide-react'
import { useSettingsStore } from '../stores/settings'

const fields = [
  {
    key: 'concurrency' as const,
    label: '并发批次数',
    description: '同时提交多少个批量任务。并发越高越快，但上游限流和失败概率也会增加。',
    min: 1,
    max: 8,
    suffix: '批',
  },
  {
    key: 'batchSize' as const,
    label: '每批账号数',
    description: '把大批账号切成较小请求，单批失败时只影响这一小段。推荐 20–30。',
    min: 5,
    max: 100,
    suffix: '个',
  },
  {
    key: 'retryCount' as const,
    label: '失败重试次数',
    description: '只重试超时、限流和临时网络错误；密码错误等明确失败不会重复请求。',
    min: 0,
    max: 3,
    suffix: '次',
  },
]

export function SettingsPanel() {
  const settings = useSettingsStore((state) => state.importSettings)
  const update = useSettingsStore((state) => state.updateImportSettings)
  const reset = useSettingsStore((state) => state.resetImportSettings)
  const effective = settings.concurrency * settings.batchSize

  return (
    <div className="mx-auto max-w-4xl pb-12">
      <div className="mb-6 flex items-end justify-between">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">System preferences</p>
          <h1 className="mt-2 text-xl font-semibold tracking-tight">导入与登录设置</h1>
          <p className="mt-2 text-sm text-muted-foreground">参数保存在本机，对下一次导入生效。</p>
        </div>
        <button className="flex h-9 items-center gap-2 border border-border bg-card px-3 text-xs font-medium hover:bg-secondary" onClick={reset}>
          <RotateCcw className="h-3.5 w-3.5" />恢复推荐值
        </button>
      </div>

      <section className="border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 place-items-center bg-blue-50 text-primary"><Gauge className="h-4 w-4" /></div>
            <div><h2 className="text-sm font-semibold">批量导入调度</h2><p className="mt-1 text-[11px] text-muted-foreground">推荐值适合 100–500 个账号的稳定导入</p></div>
          </div>
          <div className="text-right"><p className="text-sm font-semibold tabular-nums">最多 {effective} 个/波次</p><p className="mt-1 text-[10px] text-muted-foreground">{settings.concurrency} 批 × {settings.batchSize} 个</p></div>
        </div>

        <div className="divide-y divide-border">
          {fields.map((field) => (
            <div key={field.key} className="grid grid-cols-[1fr_190px] gap-8 px-5 py-5">
              <div><label htmlFor={`setting-${field.key}`} className="text-sm font-semibold">{field.label}</label><p className="mt-1.5 max-w-xl text-xs leading-5 text-muted-foreground">{field.description}</p></div>
              <div className="flex items-center gap-2 self-center">
                <input
                  id={`setting-${field.key}`}
                  type="range"
                  min={field.min}
                  max={field.max}
                  value={settings[field.key]}
                  onChange={(event) => update({ [field.key]: Number(event.target.value) })}
                  className="min-w-0 flex-1 accent-blue-600"
                />
                <div className="flex h-9 w-[70px] items-center justify-center border border-border bg-background text-xs font-semibold tabular-nums">{settings[field.key]} {field.suffix}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <div className="mt-5 grid grid-cols-2 gap-4">
        <section className="border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-sm font-semibold"><Server className="h-4 w-4 text-primary" />当前登录链路</div>
          <p className="mt-3 text-xs leading-5 text-muted-foreground">使用 Web Relogin 聚合服务，返回 Web Access Token、Session Cookie，并可能附带 Platform API Key。客户端通过 HTTP 调用，但服务端内部实现不可见。</p>
        </section>
        <section className="border border-border bg-card p-5">
          <div className="flex items-center gap-2 text-sm font-semibold"><ShieldCheck className="h-4 w-4 text-emerald-600" />协议登录说明</div>
          <p className="mt-3 text-xs leading-5 text-muted-foreground">已有 OAuth Refresh Token 时可以走纯协议换取 Access Token；仅有邮箱密码通常还涉及 OTP、Sentinel 与风控，不能等同于稳定的无浏览器登录。</p>
        </section>
      </div>
    </div>
  )
}

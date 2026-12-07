import { useEffect, useState } from 'react'
import { CheckCircle2, KeyRound, Link2, LoaderCircle, Save, Wifi } from 'lucide-react'
import { toast } from 'sonner'
import type { ThirdPartyLoginConfigView, ThirdPartyLoginTestResult } from '../types'

const DEFAULT_ENDPOINT = 'https://mailshop.closeai.hk/api/user/gpt/relogin/run'

export function ThirdPartyLoginSettings() {
  const [config, setConfig] = useState<ThirdPartyLoginConfigView | null>(null)
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINT)
  const [apiKey, setApiKey] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ThirdPartyLoginTestResult | null>(null)

  useEffect(() => {
    let active = true
    void window.electronAPI?.getThirdPartyLoginConfig?.().then((result) => {
      if (!active) return
      if (result?.success && result.data) {
        setConfig(result.data)
        setEndpoint(result.data.endpoint)
      } else {
        toast.error('读取第三方登录配置失败', { description: result?.error })
      }
      setLoading(false)
    })
    return () => { active = false }
  }, [])

  const saveAndTest = async () => {
    if (!endpoint.trim()) return toast.error('请填写服务地址')
    if (!apiKey.trim() && !config?.hasApiKey) return toast.error('请填写 API Key')
    setSaving(true)
    setTestResult(null)
    const saved = await window.electronAPI?.saveThirdPartyLoginConfig?.({ endpoint: endpoint.trim(), apiKey: apiKey.trim() || undefined })
    setSaving(false)
    if (!saved?.success || !saved.data) {
      toast.error('保存失败', { description: saved?.error || '请检查填写内容' })
      return
    }
    setConfig(saved.data)
    setEndpoint(saved.data.endpoint)
    setApiKey('')
    setTesting(true)
    const tested = await window.electronAPI?.testThirdPartyLoginConfig?.()
    setTesting(false)
    if (!tested?.success || !tested.data) {
      toast.error('配置已保存，但连接测试失败', { description: tested?.error || '请检查网络或服务状态' })
      return
    }
    setTestResult(tested.data)
    toast.success('第三方登录服务已连接')
  }

  return <div className="mt-4 overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
    <div className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
      <div><div className="flex items-center gap-2"><p className="text-xs font-semibold text-slate-800">服务配置</p><span className={`rounded-full px-2 py-0.5 text-[9px] font-semibold ${config?.hasApiKey ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>{loading ? '读取中' : config?.hasApiKey ? '已配置' : '待配置'}</span></div><p className="mt-1 text-[10px] text-slate-500">配置保存在本机数据库，单个和批量登录会自动使用。</p></div>
      {testResult && <span className="flex items-center gap-1.5 text-[10px] font-medium text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" />已连接 · {testResult.latencyMs} ms</span>}
    </div>
    <div className="grid grid-cols-[1.3fr_1fr_auto] items-end gap-3 p-4">
      <label className="block min-w-0"><span className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold text-slate-600"><Link2 className="h-3.5 w-3.5" />服务地址</span><input value={endpoint} onChange={(event) => setEndpoint(event.target.value)} disabled={loading || saving || testing} className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-xs text-slate-800 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-100 disabled:opacity-60" placeholder={DEFAULT_ENDPOINT} /></label>
      <label className="block min-w-0"><span className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold text-slate-600"><KeyRound className="h-3.5 w-3.5" />API Key</span><input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} disabled={loading || saving || testing} className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 font-mono text-xs text-slate-800 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-100 disabled:opacity-60" placeholder={config?.hasApiKey ? `已保存 ${config.apiKeyMasked}` : '请输入服务 API Key'} autoComplete="off" /></label>
      <button type="button" disabled={loading || saving || testing} onClick={() => void saveAndTest()} className="flex h-10 items-center gap-2 rounded-lg bg-blue-600 px-4 text-[11px] font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">{saving || testing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : testResult ? <Wifi className="h-3.5 w-3.5" /> : <Save className="h-3.5 w-3.5" />}{saving ? '保存中' : testing ? '测试中' : '保存并测试'}</button>
    </div>
    {testResult && <p className="border-t border-emerald-100 bg-emerald-50 px-4 py-2.5 text-[10px] text-emerald-700">{testResult.detail}</p>}
  </div>
}

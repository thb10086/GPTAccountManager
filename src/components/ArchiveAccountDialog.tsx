import { useEffect, useState } from 'react'
import { Archive, Folder, LoaderCircle, MessageSquareText } from 'lucide-react'
import type { AccountRecord, ArchiveMetadata } from '../types'

export function ArchiveAccountDialog({
  account,
  groups,
  archiving,
  onCancel,
  onConfirm,
}: {
  account: AccountRecord
  groups: string[]
  archiving: boolean
  onCancel: () => void
  onConfirm: (metadata: ArchiveMetadata) => void
}) {
  const [group, setGroup] = useState(account.group || '')
  const [note, setNote] = useState(account.note || '')

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !archiving) onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [archiving, onCancel])

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/25 p-6 backdrop-blur-[2px]" onMouseDown={() => !archiving && onCancel()}>
      <div className="w-full max-w-[480px] overflow-hidden rounded-2xl border border-white/70 bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="archive-account-title" onMouseDown={(event) => event.stopPropagation()}>
        <div className="border-b border-border px-6 py-5">
          <div className="flex items-start gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-amber-50 text-amber-700"><Archive className="h-4 w-4" /></div>
            <div className="min-w-0">
              <h2 id="archive-account-title" className="text-sm font-semibold">归档账户</h2>
              <p className="mt-1 truncate text-xs text-muted-foreground">{account.email}</p>
            </div>
          </div>
        </div>
        <div className="space-y-4 px-6 py-5">
          <p className="text-xs leading-5 text-muted-foreground">账户资料、凭证和历史记录都会保留。补充客户或批次信息，之后更容易查找和恢复。</p>
          <label className="block">
            <span className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-700"><Folder className="h-3.5 w-3.5 text-slate-400" />归档分类 / 客户</span>
            <input className="h-10 w-full rounded-xl border border-border bg-white px-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={group} onChange={(event) => setGroup(event.target.value)} placeholder="例如：客户 A、8 月交付、售后复查" list="archive-account-groups" autoFocus />
            <datalist id="archive-account-groups">{groups.map((item) => <option key={item} value={item} />)}</datalist>
          </label>
          <label className="block">
            <span className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-700"><MessageSquareText className="h-3.5 w-3.5 text-slate-400" />归档备注</span>
            <textarea className="h-24 w-full resize-none rounded-xl border border-border bg-white p-3 text-xs leading-5 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" value={note} onChange={(event) => setNote(event.target.value)} placeholder="记录归档原因、客户订单或后续处理事项…" />
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t border-border bg-secondary/40 px-6 py-4">
          <button className="h-9 rounded-xl px-4 text-xs font-medium text-muted-foreground hover:bg-secondary disabled:opacity-50" onClick={onCancel} disabled={archiving}>取消</button>
          <button className="flex h-9 items-center gap-2 rounded-xl bg-amber-600 px-4 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50" onClick={() => onConfirm({ group, note })} disabled={archiving}>
            {archiving && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}确认归档
          </button>
        </div>
      </div>
    </div>
  )
}

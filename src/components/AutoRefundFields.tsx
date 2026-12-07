import { useEffect, useMemo, useState } from 'react'
import { Clock3, ShieldAlert } from 'lucide-react'
import type { AutoRefundPolicy } from '../types/refund'
import { cn } from '../lib/utils'

export interface AutoRefundFieldsProps {
  value?: AutoRefundPolicy
  onChange: (value: AutoRefundPolicy | undefined) => void
  onInvalid?: (invalid: boolean) => void
}

/** Reusable auto-refund controls. Undefined means the policy is explicitly off. */
export function AutoRefundFields({
  value,
  onChange,
  onInvalid,
}: AutoRefundFieldsProps) {
  const enabled = Boolean(value)
  const [hours, setHours] = useState(value?.delayHours ?? 8)
  const [migration, setMigration] = useState(
    value?.acknowledgeMigration ?? false,
  )
  const [webSubscription, setWebSubscription] = useState(
    value?.acknowledgeWebSubscription ?? false,
  )
  const validHours = Number.isFinite(hours) && hours >= 0.25 && hours <= 720
  const invalid = enabled && (!validHours || !migration || !webSubscription)

  useEffect(() => {
    onInvalid?.(invalid)
  }, [invalid, onInvalid])
  useEffect(() => {
    if (!value) return
    setHours(value.delayHours)
    setMigration(value.acknowledgeMigration)
    setWebSubscription(value.acknowledgeWebSubscription)
  }, [value])

  const update = (next: Partial<AutoRefundPolicy>) =>
    onChange({
      delayHours: next.delayHours ?? hours,
      acknowledgeMigration: next.acknowledgeMigration ?? migration,
      acknowledgeWebSubscription:
        next.acknowledgeWebSubscription ?? webSubscription,
    })
  const helper = useMemo(
    () =>
      validHours
        ? `将在充值完成后约 ${hours} 小时进入退款队列`
        : '请输入 0.25–720 小时',
    [hours, validHours],
  )

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-white text-slate-600 shadow-sm">
            <Clock3 className="h-4 w-4" />
          </span>
          <div>
            <p className="text-sm font-semibold text-slate-900">自动退款</p>
            <p className="mt-0.5 text-xs text-slate-500">
              默认关闭。仅针对已完成充值的订阅账号。
            </p>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="启用自动退款"
          aria-checked={enabled}
          onClick={() =>
            enabled
              ? onChange(undefined)
              : onChange({
                  delayHours: 8,
                  acknowledgeMigration: false,
                  acknowledgeWebSubscription: false,
                })
          }
          className={cn(
            'relative h-6 w-11 rounded-full transition-colors',
            enabled ? 'bg-teal-600' : 'bg-slate-300',
          )}
        >
          <span
            className={cn(
              'absolute top-1 h-4 w-4 rounded-full bg-white shadow transition-transform',
              enabled ? 'left-6' : 'left-1',
            )}
          />
        </button>
      </div>
      {enabled && (
        <div className="mt-4 space-y-3">
          <label className="block">
            <span className="text-xs font-medium text-slate-700">
              充值完成后延迟（小时）
            </span>
            <input
              type="number"
              min={0.25}
              max={720}
              step={0.25}
              value={hours}
              onChange={(e) => {
                const n = Number(e.target.value)
                setHours(n)
                update({ delayHours: n })
              }}
              className={cn(
                'mt-1.5 h-10 w-36 rounded-lg border bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-teal-100',
                validHours
                  ? 'border-slate-200 focus:border-teal-500'
                  : 'border-rose-300 focus:border-rose-400',
              )}
            />
            <span
              className={cn(
                'ml-3 text-xs',
                validHours ? 'text-slate-500' : 'text-rose-600',
              )}
            >
              {helper}
            </span>
          </label>
          <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <div className="flex gap-2">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <p className="font-medium">
                退款会迁移工作区，操作不可撤销；成功提交不代表款项已到账。
              </p>
            </div>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={migration}
                onChange={(e) => {
                  setMigration(e.target.checked)
                  update({ acknowledgeMigration: e.target.checked })
                }}
                className="mt-0.5 accent-teal-600"
              />
              <span>
                我已取得账号所有者授权，并知晓迁移后聊天记录与 GPT
                历史可能无法访问。
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={webSubscription}
                onChange={(e) => {
                  setWebSubscription(e.target.checked)
                  update({ acknowledgeWebSubscription: e.target.checked })
                }}
                className="mt-0.5 accent-teal-600"
              />
              <span>
                我确认这是网页订阅，不是 App Store / Google Play 订阅。
              </span>
            </label>
          </div>
        </div>
      )}
    </div>
  )
}

export default AutoRefundFields

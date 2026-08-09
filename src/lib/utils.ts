import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatDate(isoString?: string): string {
  if (!isoString) return '—'
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return isoString
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatRelativeTime(isoString?: string): string {
  if (!isoString) return '未知'
  const timestamp = new Date(isoString).getTime()
  if (!Number.isFinite(timestamp)) return '未知'
  const diff = timestamp - Date.now()
  const absolute = Math.abs(diff)
  const formatter = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })
  if (absolute < 60_000) return formatter.format(Math.round(diff / 1000), 'second')
  if (absolute < 3_600_000) return formatter.format(Math.round(diff / 60_000), 'minute')
  if (absolute < 86_400_000) return formatter.format(Math.round(diff / 3_600_000), 'hour')
  return formatter.format(Math.round(diff / 86_400_000), 'day')
}

export function maskSecret(value: string): string {
  if (!value) return '—'
  if (value.length < 24) return '•'.repeat(Math.max(8, value.length))
  return `${value.slice(0, 12)}${'•'.repeat(28)}${value.slice(-8)}`
}

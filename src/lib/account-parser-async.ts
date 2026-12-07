import type { ParsedAccount } from '../types'
import { parseAccountText } from './account-parser'

const WORKER_TEXT_THRESHOLD = 128_000

export function parseAccountTextAsync(raw: string): Promise<ParsedAccount[]> {
  if (raw.length < WORKER_TEXT_THRESHOLD || typeof Worker === 'undefined') {
    return Promise.resolve(parseAccountText(raw))
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/account-import.worker.ts', import.meta.url), { type: 'module' })
    const finish = () => worker.terminate()
    worker.onmessage = (event: MessageEvent<{ ok: boolean; items?: ParsedAccount[]; error?: string }>) => {
      finish()
      if (event.data.ok && event.data.items) resolve(event.data.items)
      else reject(new Error(event.data.error || '账户文本解析失败'))
    }
    worker.onerror = (event) => {
      finish()
      reject(new Error(event.message || '账户文本解析线程异常'))
    }
    worker.postMessage(raw)
  })
}

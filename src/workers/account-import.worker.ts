import { parseAccountText } from '../lib/account-parser'

self.onmessage = (event: MessageEvent<string>) => {
  try {
    self.postMessage({ ok: true, items: parseAccountText(event.data || '') })
  } catch (error) {
    self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

export {}

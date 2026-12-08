import { BrowserWindow, session, type Session } from 'electron'
import { createHash } from 'node:crypto'

const activeBrowserWindows = new Map<string, BrowserWindow>()
const CHATGPT_URL = 'https://chatgpt.com/'
const COOKIE_CHUNK_SIZE = 3933
const COOKIE_NAME = '__Secure-next-auth.session-token'
const COOKIE_ALIASES = [COOKIE_NAME, '__Secure-authjs.session-token'] as const

function partitionFor(profileId: string) {
  const digest = createHash('sha256').update(profileId).digest('hex').slice(0, 24)
  return `persist:gpt-account-${digest}`
}

export function createBrowserProfile(profileId: string): Session {
  const profileSession = session.fromPartition(partitionFor(profileId))
  // 移除 Electron/应用名标识，以标准 Chrome UA 访问 chatgpt.com，降低内置浏览器额外风控概率
  const cleanUa = profileSession
    .getUserAgent()
    .replace(/\s+Electron\/\S+/gi, '')
    .replace(/\s+gpt-account-manager\/\S+/gi, '')
    .trim()
  if (cleanUa) profileSession.setUserAgent(cleanUa)
  return profileSession
}

export async function openChatGPTWindow(
  profileSession: Session,
  profileId: string
): Promise<BrowserWindow> {
  const existing = activeBrowserWindows.get(profileId)
  if (existing && !existing.isDestroyed()) {
    existing.show()
    existing.focus()
    return existing
  }

  const win = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    title: `ChatGPT · ${profileId}`,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      session: profileSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://chatgpt.com/')) return { action: 'allow' }
    return { action: 'deny' }
  })

  win.on('closed', () => activeBrowserWindows.delete(profileId))
  activeBrowserWindows.set(profileId, win)
  return win
}

export async function injectSession(
  win: BrowserWindow,
  profileSession: Session,
  refreshCookie: string
) {
  await replaceChatGPTSessionCookies(profileSession, refreshCookie)

  await win.loadURL(CHATGPT_URL)
}

/**
 * Replace ChatGPT's chunked Auth.js/NextAuth session cookies. The converter
 * writes both supported base names because accounts created at different
 * times can use either cookie family.
 */
export async function replaceChatGPTSessionCookies(
  profileSession: Session,
  rawValue: string,
  includeAliases = false
) {
  const value = normalizeCookieValue(rawValue)
  if (!value) throw new Error('Session Cookie 为空')

  const existingCookies = await profileSession.cookies.get({ url: CHATGPT_URL })
  for (const cookie of existingCookies) {
    if (COOKIE_ALIASES.some((name) => cookie.name === name || cookie.name.startsWith(`${name}.`))) {
      await profileSession.cookies.remove(CHATGPT_URL, cookie.name)
    }
  }

  const chunks = splitSessionCookie(value)
  const names = includeAliases ? COOKIE_ALIASES : [COOKIE_NAME]
  for (const baseName of names) {
    for (const [index, chunk] of chunks.entries()) {
      await profileSession.cookies.set({
        url: CHATGPT_URL,
        name: chunks.length === 1 ? baseName : `${baseName}.${index}`,
        value: chunk,
        domain: '.chatgpt.com',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
      })
    }
  }
}

export async function readChatGPTSessionCookie(profileSession: Session, fallback = '') {
  const cookies = await profileSession.cookies.get({ url: CHATGPT_URL })
  const candidates = COOKIE_ALIASES.map((baseName) => {
    const exact = cookies.find((cookie) => cookie.name === baseName)
    if (exact) return { value: exact.value, expiresAt: cookieExpiry(exact.expirationDate) }
    const chunks = cookies
      .filter((cookie) => cookie.name.startsWith(`${baseName}.`))
      .sort((left, right) => cookieChunkIndex(left.name) - cookieChunkIndex(right.name))
    return chunks.length
      ? { value: chunks.map((cookie) => cookie.value).join(''), expiresAt: cookieExpiry(chunks[0].expirationDate) }
      : null
  }).filter((value): value is { value: string; expiresAt: string } => Boolean(value?.value))

  return candidates.find((candidate) => candidate.value !== fallback) || candidates[0] || {
    value: fallback,
    expiresAt: '',
  }
}

export async function clearBrowserProfile(profileId: string) {
  const win = activeBrowserWindows.get(profileId)
  if (win && !win.isDestroyed()) win.close()
  activeBrowserWindows.delete(profileId)
  const profileSession = session.fromPartition(partitionFor(profileId))
  await profileSession.clearStorageData()
  await profileSession.clearCache()
}

export function normalizeCookieValue(raw: string) {
  const value = String(raw || '').trim()
  if (!value.includes('=')) return value
  const match = value.match(/(?:__Secure-next-auth\.session-token|__Secure-authjs\.session-token)=([^;]+)/i)
  return match?.[1]?.trim() || value
}

function splitSessionCookie(value: string) {
  return value.length <= COOKIE_CHUNK_SIZE
    ? [value]
    : Array.from(
        { length: Math.ceil(value.length / COOKIE_CHUNK_SIZE) },
        (_, index) => value.slice(index * COOKIE_CHUNK_SIZE, (index + 1) * COOKIE_CHUNK_SIZE)
      )
}

function cookieChunkIndex(name: string) {
  const index = Number(name.slice(name.lastIndexOf('.') + 1))
  return Number.isFinite(index) ? index : Number.MAX_SAFE_INTEGER
}

function cookieExpiry(expirationDate?: number) {
  return typeof expirationDate === 'number' && Number.isFinite(expirationDate)
    ? new Date(expirationDate * 1000).toISOString()
    : ''
}

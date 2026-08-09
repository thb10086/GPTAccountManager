import { BrowserWindow, session, type Session } from 'electron'
import { createHash } from 'node:crypto'

const activeBrowserWindows = new Map<string, BrowserWindow>()
const CHATGPT_URL = 'https://chatgpt.com/'
const COOKIE_CHUNK_SIZE = 3933
const COOKIE_NAME = '__Secure-next-auth.session-token'

function partitionFor(profileId: string) {
  const digest = createHash('sha256').update(profileId).digest('hex').slice(0, 24)
  return `persist:gpt-account-${digest}`
}

export function createBrowserProfile(profileId: string): Session {
  return session.fromPartition(partitionFor(profileId))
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
  const value = normalizeCookieValue(refreshCookie)
  if (!value) throw new Error('Session Cookie 为空')

  const existingCookies = await profileSession.cookies.get({ domain: '.chatgpt.com' })
  for (const cookie of existingCookies) {
    if (cookie.name.includes('session-token') || cookie.name.includes('authjs')) {
      await profileSession.cookies.remove(CHATGPT_URL, cookie.name)
    }
  }

  const chunks = value.length <= COOKIE_CHUNK_SIZE
    ? [value]
    : Array.from(
        { length: Math.ceil(value.length / COOKIE_CHUNK_SIZE) },
        (_, index) => value.slice(index * COOKIE_CHUNK_SIZE, (index + 1) * COOKIE_CHUNK_SIZE)
      )

  for (const [index, chunk] of chunks.entries()) {
    await profileSession.cookies.set({
      url: CHATGPT_URL,
      name: chunks.length === 1 ? COOKIE_NAME : `${COOKIE_NAME}.${index}`,
      value: chunk,
      domain: '.chatgpt.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
    })
  }

  await win.loadURL(CHATGPT_URL)
}

export async function clearBrowserProfile(profileId: string) {
  const win = activeBrowserWindows.get(profileId)
  if (win && !win.isDestroyed()) win.close()
  activeBrowserWindows.delete(profileId)
  const profileSession = session.fromPartition(partitionFor(profileId))
  await profileSession.clearStorageData()
  await profileSession.clearCache()
}

function normalizeCookieValue(raw: string) {
  const value = String(raw || '').trim()
  if (!value.includes('=')) return value
  const match = value.match(/(?:__Secure-next-auth\.session-token|__Secure-authjs\.session-token)=([^;]+)/i)
  return match?.[1]?.trim() || value
}

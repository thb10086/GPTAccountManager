export const DEFAULT_ACCESS_TOKEN_MIN_VALIDITY_MS = 5 * 60 * 1000

export function parseJwtPayload(token: string): Record<string, unknown> {
  try {
    const part = String(token || '').split('.')[1]
    if (!part) return {}
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const value = JSON.parse(new TextDecoder().decode(bytes))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

export function tokenExpiresAt(token: string) {
  const exp = parseJwtPayload(token).exp
  return typeof exp === 'number' && Number.isFinite(exp) ? new Date(exp * 1000).toISOString() : ''
}

export function isAccessTokenFresh(
  token: string,
  minValidityMs = DEFAULT_ACCESS_TOKEN_MIN_VALIDITY_MS,
  now = Date.now()
) {
  if (!token) return false
  const expiresAt = tokenExpiresAt(token)
  if (!expiresAt) return true
  const timestamp = Date.parse(expiresAt)
  return Number.isFinite(timestamp) && timestamp - now > Math.max(0, minValidityMs)
}

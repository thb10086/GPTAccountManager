export type ImportedTokenKind = 'access' | 'session' | 'unknown'

export interface ParsedImportedToken {
  index: number
  token: string
  kind: ImportedTokenKind
  label: string
}

export interface TokenImportSummary {
  items: ParsedImportedToken[]
  valid: number
  invalid: number
  duplicates: number
}

const TOKEN_HEADERS = new Set([
  'token', 'accesstoken', 'access_token', 'access token', 'at',
  'sessiontoken', 'session_token', 'session token', 'websession', 'web_session',
])

export function summarizeTokenImport(raw: string): TokenImportSummary {
  const rows = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (!rows.length) return { items: [], valid: 0, invalid: 0, duplicates: 0 }

  const firstCells = parseDelimitedRow(rows[0])
  const headerIndex = firstCells.findIndex((cell) => TOKEN_HEADERS.has(normalizeHeader(cell)))
  const startIndex = headerIndex >= 0 ? 1 : 0
  const unique = new Map<string, ParsedImportedToken>()
  let invalid = 0
  let duplicates = 0

  for (let rowIndex = startIndex; rowIndex < rows.length; rowIndex += 1) {
    const cells = parseDelimitedRow(rows[rowIndex])
    const rawToken = headerIndex >= 0 ? cells[headerIndex] : selectTokenCell(cells)
    const token = normalizeImportedToken(rawToken || '')
    if (!isPlausibleToken(token)) {
      invalid += 1
      continue
    }
    if (unique.has(token)) {
      duplicates += 1
      continue
    }
    const kind = detectImportedTokenKind(token)
    unique.set(token, {
      index: rowIndex,
      token,
      kind,
      label: tokenImportLabel(token, kind, unique.size + 1),
    })
  }

  const items = [...unique.values()].map((item, index) => ({ ...item, index }))
  return { items, valid: items.length, invalid, duplicates }
}

export function normalizeImportedToken(raw: string) {
  let value = String(raw || '').trim().replace(/^\uFEFF/, '')
  const cookie = value.match(/(?:__Secure-next-auth\.session-token|__Secure-authjs\.session-token)=([^;\s]+)/i)
  if (cookie) value = cookie[1]
  return value.replace(/^['"]|['"]$/g, '').trim()
}

export function detectImportedTokenKind(token: string): ImportedTokenKind {
  const parts = token.split('.')
  if (parts.length !== 3) return token.length >= 20 ? 'session' : 'unknown'
  try {
    const payload = JSON.parse(decodeBase64Url(parts[1])) as Record<string, unknown>
    const audience = Array.isArray(payload.aud) ? payload.aud.join(' ') : String(payload.aud || '')
    if (payload['https://api.openai.com/auth'] || /api\.openai\.com/i.test(audience)) return 'access'
    return 'session'
  } catch {
    return 'unknown'
  }
}

function selectTokenCell(cells: string[]) {
  if (cells.length === 1) return cells[0]
  return cells
    .map((value) => value.trim())
    .filter((value) => !/^\S+@\S+\.\S+$/.test(value))
    .sort((left, right) => right.length - left.length)[0] || ''
}

function isPlausibleToken(token: string) {
  return token.length >= 20 && token.length <= 8192 && !/\s/.test(token)
}

function normalizeHeader(value: string) {
  return value.trim().replace(/^\uFEFF/, '').toLowerCase()
}

function parseDelimitedRow(line: string) {
  const delimiter = line.includes('\t') ? '\t' : line.includes(',') ? ',' : line.includes(';') ? ';' : ''
  if (!delimiter) return [line]
  const cells: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (character === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"'
        index += 1
      } else quoted = !quoted
    } else if (character === delimiter && !quoted) {
      cells.push(current.trim())
      current = ''
    } else current += character
  }
  cells.push(current.trim())
  return cells
}

function tokenImportLabel(token: string, kind: ImportedTokenKind, position: number) {
  const prefix = kind === 'access' ? 'Access Token' : kind === 'session' ? 'Session Token' : 'Token'
  const suffix = token.slice(-6)
  return `${String(position).padStart(3, '0')} · ${prefix} · …${suffix}`
}

function decodeBase64Url(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

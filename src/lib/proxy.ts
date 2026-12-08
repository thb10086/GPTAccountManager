/** Supported outbound proxy URL helpers shared by the settings UI and Electron. */
export const SUPPORTED_PROXY_PROTOCOLS = ['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'] as const

const DEFAULT_PORTS: Record<string, string> = {
  'http:': '80',
  'https:': '443',
  'socks4:': '1080',
  'socks5:': '1080',
  'socks5h:': '1080',
}

const SCHEME_ALIASES: Record<string, string> = {
  http: 'http',
  https: 'https',
  socks: 'socks5',
  socks5: 'socks5',
  socks5h: 'socks5h',
  sk5: 'socks5',
  socks4: 'socks4',
  socks4a: 'socks4',
}

const LOCAL_SOCKS_PORTS = new Set(['1080', '1081', '10808', '10809', '10810', '7891'])

function decodeUrlComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeBase64Utf8(value: string): string | null {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null
  try {
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    const binary = globalThis.atob(padded)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

function normalizeScheme(scheme: string): string {
  const normalized = scheme.toLowerCase()
  return SCHEME_ALIASES[normalized] || normalized
}

function inferScheme(port: string): string {
  return LOCAL_SOCKS_PORTS.has(port) ? 'socks5' : 'http'
}

function encodeAuthority(username: string, password: string): string {
  if (!username && !password) return ''
  const user = encodeURIComponent(username)
  return password ? `${user}:${encodeURIComponent(password)}@` : `${user}@`
}

/**
 * Vendors commonly expose one of these equivalent credential forms:
 * user:password, base64(user:password), or a percent-encoded user:password.
 */
function splitCredentials(parsed: URL): { username: string; password: string } {
  let username = decodeUrlComponent(parsed.username)
  let password = decodeUrlComponent(parsed.password)
  if (!username || password) return { username, password }

  const colon = username.indexOf(':')
  if (colon > 0 && colon < username.length - 1) {
    return { username: username.slice(0, colon), password: username.slice(colon + 1) }
  }

  const decoded = decodeBase64Utf8(username)
  const decodedColon = decoded?.indexOf(':') ?? -1
  if (decoded && decodedColon > 0 && decodedColon < decoded.length - 1) {
    return {
      username: decoded.slice(0, decodedColon),
      password: decoded.slice(decodedColon + 1),
    }
  }
  return { username, password }
}

function stripPastedDecoration(value: string): string {
  let text = value.replace(/^\uFEFF/, '').trim()
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
  text = lines[0] || ''
  text = text.replace(/^(?:proxy|代理)\s*[:=：]\s*/i, '').trim()
  if (
    (text.startsWith('`') && text.endsWith('`')) ||
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim()
  }
  return text
}

function normalizeRuleStyleInput(value: string): string {
  const match = value.match(/(?:^|;)\s*(https?|socks4a?|socks5h?|socks)\s*=\s*([^;]+)/i)
  if (!match) return ''
  const scheme = normalizeScheme(match[1])
  return `${scheme}://${match[2].trim()}`
}

function normalizeAuthorityInput(value: string): string {
  // IP:port:username:password is a common proxy-vendor export format.
  const fourPart = value.match(/^(\[[^\]]+\]|[^:/\s?#]+):(\d+):([^:\s]+):(.+)$/)
  if (fourPart) {
    const [, host, port, username, password] = fourPart
    return `${inferScheme(port)}://${encodeAuthority(decodeUrlComponent(username), decodeUrlComponent(password))}${host}:${port}`
  }

  if (value.includes('@')) {
    const endpoint = value.slice(value.lastIndexOf('@') + 1)
    const endpointMatch = endpoint.match(/^(\[[^\]]+\]|[^:/\s?#]+)(?::(\d+))?$/)
    if (!endpointMatch) return ''
    const port = endpointMatch[2] || ''
    const scheme = port ? inferScheme(port) : 'http'
    return `${scheme}://${value}`
  }

  const hostPort = value.match(/^(\[[^\]]+\]|[^:/\s?#]+)(?::(\d+))?$/)
  if (!hostPort) return ''
  const [, host, port = ''] = hostPort
  const scheme = port ? inferScheme(port) : 'http'
  return `${scheme}://${host}${port ? `:${port}` : ''}`
}

/**
 * Normalize values copied from proxy vendors, Chromium proxy rules, or common
 * local clients. The return value is always a single canonical proxy URL when
 * the input is recognizable; validation remains a separate step so the UI can
 * explain malformed values.
 */
export function normalizeProxyAddress(value: unknown): string {
  let text = typeof value === 'string' ? stripPastedDecoration(value) : ''
  if (!text) return ''

  const ruleStyle = normalizeRuleStyleInput(text)
  if (ruleStyle) text = ruleStyle

  const schemeMatch = text.match(/^([a-z][a-z\d+.-]*):\/\//i)
  if (schemeMatch) {
    const scheme = normalizeScheme(schemeMatch[1])
    text = `${scheme}://${text.slice(schemeMatch[0].length)}`
  } else {
    const authority = normalizeAuthorityInput(text)
    if (!authority) return text
    text = authority
  }

  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return text
  }
  const protocol = `${normalizeScheme(parsed.protocol.replace(/:$/, ''))}:`
  if (!(SUPPORTED_PROXY_PROTOCOLS as readonly string[]).includes(protocol)) return text

  const { username, password } = splitCredentials(parsed)
  const hostname = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
    ? `[${parsed.hostname}]`
    : parsed.hostname
  const port = parsed.port || DEFAULT_PORTS[protocol]
  const authority = `${hostname}${port ? `:${port}` : ''}`
  const path = parsed.pathname === '/' ? '' : parsed.pathname
  return `${protocol}//${encodeAuthority(username, password)}${authority}${path}${parsed.search}${parsed.hash}`
}

export function validateProxyAddress(value: unknown): string | null {
  const text = normalizeProxyAddress(value)
  if (!text) return null
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return '代理地址格式不正确，请填写 scheme://主机:端口'
  }
  if (!(SUPPORTED_PROXY_PROTOCOLS as readonly string[]).includes(parsed.protocol)) {
    return '仅支持 HTTP、HTTPS、SOCKS4、SOCKS5 代理'
  }
  if (!parsed.hostname) return '代理地址缺少主机名或 IP'
  if (!parsed.port && !DEFAULT_PORTS[parsed.protocol]) {
    return '代理地址必须包含端口，例如 :7890 或 :1080'
  }
  if (parsed.port && (Number(parsed.port) < 1 || Number(parsed.port) > 65535)) {
    return '代理端口必须在 1–65535 之间'
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return '代理地址不应包含路径、查询参数或片段'
  }
  return null
}

/**
 * Convert a user-facing proxy URL into Chromium's fixed-server rule syntax.
 *
 * Chromium accepts a proxy URI directly in many versions, but its URI parser
 * is stricter than WHATWG URL. Explicit per-scheme rules avoid
 * ERR_NO_SUPPORTED_PROXIES and preserve SOCKS/HTTPS semantics.
 */
export function toChromiumProxyRules(value: unknown): string {
  const proxy = normalizeProxyAddress(value)
  if (!proxy) return ''
  const validationError = validateProxyAddress(proxy)
  if (validationError) throw new Error(validationError)

  const parsed = new URL(proxy.replace(/^socks5h:/i, 'socks5:'))
  const hostname = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
    ? `[${parsed.hostname}]`
    : parsed.hostname
  const port = parsed.port || DEFAULT_PORTS[parsed.protocol]
  const authority = `${hostname}:${port}`

  if (parsed.protocol === 'http:') return `http=${authority};https=${authority}`
  if (parsed.protocol === 'https:') return `http=https://${authority};https=https://${authority}`
  if (parsed.protocol === 'socks4:') return `http=socks4://${authority};https=socks4://${authority}`
  return `http=socks5://${authority};https=socks5://${authority}`
}

export function proxyProtocolLabel(value: unknown): string {
  const pool = parseProxyPool(value)
  if (pool.length > 1) return `代理池（${pool.length} 个节点轮询）`
  const text = pool[0] || normalizeProxyAddress(value)
  if (!text) return '未设置'
  try {
    const protocol = new URL(text).protocol.toLowerCase()
    return protocol === 'socks5h:' ? 'SOCKS5（远程 DNS）' : protocol.replace(':', '').toUpperCase()
  } catch {
    return '待检查'
  }
}

/**
 * 解析单条代理或多行代理池（每行一条代理，支持 # 注释与空行）。
 * 若仅输入单条代理，返回长度为 1 的数组；留空返回空数组。
 */
export function parseProxyPool(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return []
  const rawLines = value
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  const normalized: string[] = []
  for (const line of rawLines) {
    const entry = normalizeProxyAddress(line)
    if (entry && !normalized.includes(entry)) normalized.push(entry)
  }
  return normalized
}

/** 规范化代理输入框文本：单条返回规范 URL，多行返回每行一条规范 URL。 */
export function normalizeProxyPoolText(value: unknown): string {
  const pool = parseProxyPool(value)
  if (pool.length <= 1) return pool[0] || normalizeProxyAddress(value)
  return pool.join('\n')
}

/** 校验单条或多行代理池，任一行不合法时返回明确中文错误。 */
export function validateProxyPool(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const rawLines = value
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  if (rawLines.length <= 1) return validateProxyAddress(rawLines[0] || '')
  for (let i = 0; i < rawLines.length; i += 1) {
    const error = validateProxyAddress(rawLines[i])
    if (error) return `第 ${i + 1} 条代理格式错误：${error}`
  }
  return null
}

/**
 * Parse Chromium/Electron session.resolveProxy output such as
 * "PROXY 127.0.0.1:7890; DIRECT" or "SOCKS5 127.0.0.1:1080".
 */
export function parseSystemProxyCandidates(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return []
  const candidates: string[] = []
  for (const part of value.split(';')) {
    const token = part.trim()
    if (!token || /^DIRECT\b/i.test(token)) continue
    const match = token.match(/^(PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+(.+)$/i)
    if (!match) {
      const normalized = normalizeProxyAddress(token)
      if (normalized && !validateProxyAddress(normalized)) candidates.push(normalized)
      continue
    }
    const scheme = match[1].toUpperCase() === 'PROXY'
      ? 'http'
      : match[1].toUpperCase() === 'HTTPS'
        ? 'https'
        : match[1].toUpperCase() === 'SOCKS4'
          ? 'socks4'
          : 'socks5'
    const normalized = normalizeProxyAddress(`${scheme}://${match[2].trim()}`)
    if (normalized && !validateProxyAddress(normalized)) candidates.push(normalized)
  }
  return [...new Set(candidates)]
}

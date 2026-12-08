import assert from 'node:assert/strict'
import {
  normalizeProxyAddress,
  normalizeProxyPoolText,
  parseProxyPool,
  parseSystemProxyCandidates,
  proxyProtocolLabel,
  toChromiumProxyRules,
  validateProxyAddress,
  validateProxyPool,
} from '../src/lib/proxy.ts'

assert.equal(normalizeProxyAddress('sk5://proxy.example:1080'), 'socks5://proxy.example:1080')
assert.equal(normalizeProxyAddress('socks://user:pass@proxy.example:1080'), 'socks5://user:pass@proxy.example:1080')
assert.equal(normalizeProxyAddress('socks4a://proxy.example:1080'), 'socks4://proxy.example:1080')
assert.equal(normalizeProxyAddress('proxy.example:8080'), 'http://proxy.example:8080')
assert.equal(normalizeProxyAddress('127.0.0.1:10808'), 'socks5://127.0.0.1:10808')
assert.equal(normalizeProxyAddress('user:pass@proxy.example:8080'), 'http://user:pass@proxy.example:8080')
assert.equal(
  normalizeProxyAddress('proxy.example:8080:user:p%40ss'),
  'http://user:p%40ss@proxy.example:8080',
)
assert.equal(normalizeProxyAddress('http://proxy.example'), 'http://proxy.example:80')
assert.equal(normalizeProxyAddress('https://proxy.example'), 'https://proxy.example:443')
assert.equal(normalizeProxyAddress('"http://proxy.example:8080"'), 'http://proxy.example:8080')
assert.equal(normalizeProxyAddress('Proxy: http://proxy.example:8080'), 'http://proxy.example:8080')
assert.equal(
  normalizeProxyAddress('http=proxy.example:8080;https=proxy.example:8080'),
  'http://proxy.example:8080',
)

const base64Credentials = Buffer.from('user:p@ss').toString('base64')
assert.equal(
  normalizeProxyAddress(`http://${base64Credentials}@proxy.example:8080`),
  'http://user:p%40ss@proxy.example:8080',
)
const urlSafeCredentials = Buffer.from('user:pass').toString('base64url')
assert.equal(
  normalizeProxyAddress(`socks://${urlSafeCredentials}@proxy.example:1080`),
  'socks5://user:pass@proxy.example:1080',
)

assert.equal(validateProxyAddress('http://user:p%40ss@proxy.example:8080'), null)
assert.equal(validateProxyAddress('http://proxy.example:80'), null)
assert.equal(validateProxyAddress('https://proxy.example:443'), null)
assert.equal(validateProxyAddress('socks5://proxy.example:1080'), null)
assert.match(validateProxyAddress('ftp://proxy.example:21') || '', /仅支持/)
assert.match(validateProxyAddress('http://proxy.example:70000') || '', /端口/)
assert.equal(proxyProtocolLabel('sk5://proxy.example:1080'), 'SOCKS5')
assert.equal(
  toChromiumProxyRules('http://user:p%40ss@proxy.example:8080'),
  'http=proxy.example:8080;https=proxy.example:8080',
)
assert.equal(
  toChromiumProxyRules('http://proxy.example:80'),
  'http=proxy.example:80;https=proxy.example:80',
)
assert.equal(
  toChromiumProxyRules('sk5://proxy.example:1080'),
  'http=socks5://proxy.example:1080;https=socks5://proxy.example:1080',
)
assert.deepEqual(
  parseSystemProxyCandidates('PROXY 127.0.0.1:7890; DIRECT'),
  ['http://127.0.0.1:7890'],
)
assert.deepEqual(
  parseSystemProxyCandidates('SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:7890'),
  ['socks5://127.0.0.1:1080', 'http://127.0.0.1:7890'],
)
assert.deepEqual(
  parseProxyPool('# comment\nhttp://127.0.0.1:7890\nsk5://proxy.example:1080\nhttp://127.0.0.1:7890'),
  ['http://127.0.0.1:7890', 'socks5://proxy.example:1080'],
)
assert.equal(
  normalizeProxyPoolText('127.0.0.1:7890\nsk5://proxy.example:1080'),
  'http://127.0.0.1:7890\nsocks5://proxy.example:1080',
)
assert.equal(validateProxyPool('http://127.0.0.1:7890\nsocks5://proxy.example:1080'), null)
assert.match(validateProxyPool('http://127.0.0.1:7890\nftp://bad.example:21') || '', /第 2 条代理/)
assert.equal(proxyProtocolLabel('http://127.0.0.1:7890\nsocks5://proxy.example:1080'), '代理池（2 个节点轮询）')
console.log('proxy formats passed (vendor paste formats, base64 auth, protocol aliases, multi-proxy pool, system rules and Chromium rules)')

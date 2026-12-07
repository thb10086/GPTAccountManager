import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

const root = process.cwd()
const sourcePath = path.join(root, 'electron', 'third-party-login-config.ts')
const tempDirectory = path.join(root, '.build-temp', 'third-party-login-config-test')
const outputPath = path.join(tempDirectory, 'third-party-login-config.mjs')

await mkdir(tempDirectory, { recursive: true })
const source = await readFile(sourcePath, 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText
await writeFile(outputPath, compiled, 'utf8')

try {
  const helpers = await import(`${pathToFileURL(outputPath).href}?v=${Date.now()}`)
  assert.equal(
    helpers.normalizeThirdPartyLoginEndpoint('https://example.com/api/run/?debug=1#top'),
    'https://example.com/api/run'
  )
  assert.throws(() => helpers.normalizeThirdPartyLoginEndpoint('http://example.com/api/run'), /HTTPS/)
  assert.deepEqual(helpers.thirdPartyLoginConfigView({ endpoint: 'https://example.com/run', apiKey: 'sk_live_1234567890' }), {
    endpoint: 'https://example.com/run',
    hasApiKey: true,
    apiKeyMasked: 'sk_live••••••7890',
  })
  assert.equal(helpers.looksLikeAuthenticationFailure(401, ''), true)
  assert.equal(helpers.looksLikeAuthenticationFailure(200, '{"message":"invalid api key"}'), true)
  assert.equal(helpers.looksLikeAuthenticationFailure(422, '{"message":"accounts required"}'), false)
  assert.deepEqual(helpers.thirdPartyProbeBody().accounts, [])
  console.log('third-party-login-config: ok')
} finally {
  await rm(tempDirectory, { recursive: true, force: true })
}

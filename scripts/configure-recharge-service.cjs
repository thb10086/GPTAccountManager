const { app, safeStorage } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')

const PREFIX = Buffer.from('GPTAMRC1\n')
const DEFAULT_BASE_URL = 'https://admin.gptpluscdk.com/api/v2/open'

async function main() {
  const apiKey = String(process.env.GPTAM_RECHARGE_API_KEY || '').trim()
  const baseUrl = String(process.env.GPTAM_RECHARGE_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  if (!apiKey || apiKey.length < 20) throw new Error('Missing GPTAM_RECHARGE_API_KEY')

  app.setPath('userData', path.join(app.getPath('appData'), 'gpt-account-manager'))
  await app.whenReady()
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows safeStorage is unavailable')

  const target = path.join(app.getPath('userData'), 'recharge-config.secure')
  const temp = `${target}.tmp`
  const encrypted = safeStorage.encryptString(JSON.stringify({ baseUrl, apiKey }))
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(temp, Buffer.concat([PREFIX, encrypted]))
  await fs.rename(temp, target)
  process.stdout.write(JSON.stringify({ configured: true, baseUrl, encrypted: true }))
}

main().then(() => app.quit()).catch((error) => {
  process.stderr.write(error instanceof Error ? error.message : String(error))
  app.exit(1)
})

const { app, net, safeStorage } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')

const PREFIX = Buffer.from('GPTAMRC1\n')

async function main() {
  app.setPath('userData', path.join(app.getPath('appData'), 'gpt-account-manager'))
  await app.whenReady()
  const raw = await fs.readFile(path.join(app.getPath('userData'), 'recharge-config.secure'))
  if (!raw.subarray(0, PREFIX.length).equals(PREFIX)) throw new Error('invalid secure config')
  const config = JSON.parse(safeStorage.decryptString(raw.subarray(PREFIX.length)))
  const headers = { Accept: 'application/json', 'X-API-Key': config.apiKey }
  const fetchJson = async (apiPath) => {
    const response = await net.fetch(`${config.baseUrl}${apiPath}`, { headers, signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`${apiPath} HTTP ${response.status}`)
    return response.json()
  }
  const [ping, plans, capacity] = await Promise.all([
    fetchJson('/v1/ping'),
    fetchJson('/v1/plans'),
    fetchJson('/v1/capacity'),
  ])
  process.stdout.write(JSON.stringify({
    ok: ping.ok === true,
    clientCode: ping.client_code,
    planCount: Array.isArray(plans) ? plans.length : 0,
    poolCount: Array.isArray(capacity.pools) ? capacity.pools.length : 0,
    submitPlans: Array.isArray(capacity.plans) ? capacity.plans.filter((item) => item.can_submit).map((item) => item.plan) : [],
  }))
}

main().then(() => app.quit()).catch((error) => {
  process.stderr.write(error instanceof Error ? error.message : String(error))
  app.exit(1)
})

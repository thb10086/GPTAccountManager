import { chromium } from 'playwright'

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined,
})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

await page.addInitScript(() => {
  const stats = {
    active: 0,
    maxActive: 0,
    calls: 0,
    canceled: 0,
    delay: 80,
    attempts: {},
    saved: [],
    canceledTasks: {},
  }
  window.__importTestStats = stats
  window.electronAPI = {
    loadAccounts: async () => ({ success: true, data: [] }),
    saveAccounts: async (accounts) => {
      stats.saved = structuredClone(accounts)
      return { success: true, data: { savedAt: new Date().toISOString() } }
    },
    fetchAccountSnapshots: async (accounts, options) => {
      stats.calls += 1
      stats.active += 1
      stats.maxActive = Math.max(stats.maxActive, stats.active)
      await new Promise((resolve) => setTimeout(resolve, stats.delay))
      stats.active -= 1
      if (stats.canceledTasks[options.taskId]) return { success: false, error: '导入任务已取消' }
      const results = accounts.map((account) => {
        stats.attempts[account.email] = (stats.attempts[account.email] || 0) + 1
        const ordinal = Number(account.email.match(/\d+/)?.[0] || 0)
        if (ordinal % 70 === 0 && stats.attempts[account.email] === 1) {
          return { email: account.email, success: false, error: 'HTTP 503' }
        }
        const payload = btoa(JSON.stringify({
          exp: Math.floor(Date.now() / 1000) + 3600,
          sub: `user-${ordinal}`,
          'https://api.openai.com/profile': { email: account.email, email_verified: true, name: `User ${ordinal}` },
          'https://api.openai.com/auth': { chatgpt_account_id: `account-${ordinal}`, chatgpt_plan_type: 'free' },
        })).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
        const accessToken = `header.${payload}.signature`
        return {
          email: account.email,
          success: true,
          snapshot: {
            credentials: { email: account.email, accessToken, refreshCookie: `session-${ordinal}`, apiKey: '' },
            accountInfo: { email: account.email, name: `User ${ordinal}`, userId: `user-${ordinal}`, accountId: `account-${ordinal}`, planType: 'free', emailVerified: true, sessionId: '', issuedAt: '', expiresAt: new Date(Date.now() + 3600000).toISOString(), fetchedAt: new Date().toISOString() },
            rechargeToken: { user: { id: `user-${ordinal}`, name: `User ${ordinal}`, email: account.email, image: null, picture: null, idp: 'auth0', mfa: false }, expires: new Date(Date.now() + 3600000).toISOString(), accessToken, authProvider: 'auth0', sessionToken: `session-${ordinal}`, account: { id: `account-${ordinal}`, planType: 'free', structure: 'personal', workspaceType: 'personal' } },
          },
        }
      })
      return { success: true, data: { results, total: results.length, succeeded: results.filter((item) => item.success).length, failed: results.filter((item) => !item.success).length, elapsedMs: stats.delay } }
    },
    cancelAccountFetchTask: async (taskId) => {
      stats.canceled += 1
      stats.canceledTasks[taskId] = true
      return { success: true, data: { canceled: true } }
    },
    finishAccountFetchTask: async () => ({ success: true }),
    clearBrowserProfile: async () => ({ success: true }),
  }
})

await page.goto('http://127.0.0.1:5173', { waitUntil: 'networkidle' })

await page.getByRole('button', { name: /设置/ }).click()
await page.locator('#setting-concurrency').fill('3')
await page.locator('#setting-batchSize').fill('20')
await page.reload({ waitUntil: 'networkidle' })
await page.getByRole('button', { name: /设置/ }).click()
if (await page.locator('#setting-concurrency').inputValue() !== '3') throw new Error('并发设置未持久化')
if (await page.locator('#setting-batchSize').inputValue() !== '20') throw new Error('分片设置未持久化')

await page.getByRole('button', { name: /账户管理/ }).click()
await page.getByRole('button', { name: /^导入$/ }).click()
const firstAccounts = Array.from({ length: 300 }, (_, index) => `batch${index + 1}@example.com----password-${index + 1}`).join('\n')
await page.locator('textarea').fill(firstAccounts)
await page.getByRole('button', { name: '开始导入' }).click()
await page.waitForFunction(() => window.__importTestStats.saved.filter((account) => account.status === 'ready').length === 300, undefined, { timeout: 30_000 })

const firstStats = await page.evaluate(() => ({
  calls: window.__importTestStats.calls,
  maxActive: window.__importTestStats.maxActive,
  saved: window.__importTestStats.saved,
}))
if (firstStats.maxActive > 3) throw new Error(`并发越界: ${firstStats.maxActive}`)
if (firstStats.calls !== 16) throw new Error(`分片或重试次数异常: ${firstStats.calls}`)
if (firstStats.saved.filter((account) => account.status === 'ready').length !== 300) throw new Error('300 账号模拟导入未全部完成')

await page.getByRole('button', { name: /^导入$/ }).click()
await page.evaluate(() => { window.__importTestStats.delay = 1000 })
const cancelAccounts = Array.from({ length: 60 }, (_, index) => `cancel${index + 1}@example.com----password-${index + 1}`).join('\n')
await page.locator('textarea').fill(cancelAccounts)
await page.getByRole('button', { name: '开始导入' }).click()
await page.getByRole('button', { name: '立即取消' }).click()
await page.getByText('导入已取消', { exact: true }).waitFor({ timeout: 5_000 })
await page.waitForTimeout(200)

const finalStats = await page.evaluate(() => ({
  canceled: window.__importTestStats.canceled,
  importing: window.__importTestStats.saved.filter((account) => account.status === 'importing').length,
}))
if (finalStats.canceled !== 1) throw new Error('取消请求未传递到主进程 API')
if (finalStats.importing !== 0) throw new Error('取消后仍有账号停留在导入中')

await page.screenshot({ path: 'output/playwright/import-settings-regression.png', fullPage: true })
await browser.close()
console.log(JSON.stringify({ ok: true, firstStats: { calls: firstStats.calls, maxActive: firstStats.maxActive, ready: 300 }, finalStats }))

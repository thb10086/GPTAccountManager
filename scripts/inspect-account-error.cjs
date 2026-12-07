const { app, safeStorage } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const targetEmail = String(process.argv[2] || '').trim().toLowerCase()
const prefix = Buffer.from('GPTAM1\n')
const accountManagerUserData = path.join(process.env.APPDATA || app.getPath('appData'), 'gpt-account-manager')
app.setPath('userData', accountManagerUserData)

app.whenReady().then(() => {
  try {
    if (!targetEmail) throw new Error('missing target email')
    const dataFile = path.join(accountManagerUserData, 'accounts.secure')
    const payload = fs.readFileSync(dataFile)
    if (!payload.subarray(0, prefix.length).equals(prefix)) throw new Error('unexpected account storage format')
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows secure storage is unavailable')
    const accounts = JSON.parse(safeStorage.decryptString(payload.subarray(prefix.length)))
    const account = accounts.find((item) => String(item.email || '').trim().toLowerCase() === targetEmail)
    if (!account) throw new Error(`account not found: ${targetEmail}`)
    process.stdout.write(JSON.stringify({
      email: account.email,
      status: account.status,
      error: account.error || '',
      updatedAt: account.updatedAt,
      hasMailboxPassword: Boolean(account.mailboxPassword || account.password),
      hasOpenAiPassword: Boolean(account.openaiPassword),
      hasAccessToken: Boolean(account.credentials?.accessToken),
      hasSessionCookie: Boolean(account.credentials?.refreshCookie),
    }, null, 2))
  } catch (error) {
    process.stderr.write(error instanceof Error ? error.stack || error.message : String(error))
    process.exitCode = 1
  } finally {
    app.quit()
  }
})

import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'

const executable = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(process.cwd(), 'login-service', 'dist', 'gpt-login-service', 'gpt-login-service.exe')
const port = await freePort()
const token = randomBytes(24).toString('hex')
const child = spawn(executable, [], {
  cwd: path.dirname(executable),
  windowsHide: true,
  env: { ...process.env, OTP_PORT: String(port), GPT_LOGIN_SERVICE_TOKEN: token },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let stderr = ''
child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2_000) })

try {
  const baseUrl = `http://127.0.0.1:${port}`
  await waitUntilReady(baseUrl, token)
  const unauthorized = await fetch(`${baseUrl}/health`)
  if (unauthorized.status !== 401) throw new Error(`unauthorized health expected 401, got ${unauthorized.status}`)
  const authorized = await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } })
  if (!authorized.ok || (await authorized.json()).status !== 'ok') throw new Error('authorized health failed')
  const cancel = await fetch(`${baseUrl}/auth/tasks/smoke-task/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!cancel.ok) throw new Error(`cancel endpoint returned ${cancel.status}`)
  const createdResponse = await fetch(`${baseUrl}/auth/jobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accounts: [{ email: 'smoke-invalid', password: 'x', email_password: 'x', task_id: 'queue-smoke' }],
      mailbox_concurrency: 1,
      openai_concurrency: 1,
      task_id: 'queue-smoke',
    }),
  })
  const created = await createdResponse.json()
  if (createdResponse.status !== 202 || !created.job_id) throw new Error(`job create failed: ${createdResponse.status}`)
  const jobCancel = await fetch(`${baseUrl}/auth/jobs/${created.job_id}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!jobCancel.ok) throw new Error(`job cancel failed: ${jobCancel.status}`)
  const released = await fetch(`${baseUrl}/auth/jobs/${created.job_id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!released.ok) throw new Error(`job release failed: ${released.status}`)
  await waitUntilReleased(baseUrl, token, created.job_id)
  console.log(`login-service smoke passed (pid=${child.pid}, port=${port}, auth=401/200, queue=202/cancel/release)`)
} finally {
  child.kill()
}

async function waitUntilReady(baseUrl, bearer) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(stderr || `service exited ${child.exitCode}`)
    try {
      const response = await fetch(`${baseUrl}/health`, {
        headers: { Authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(1_000),
      })
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(stderr || 'service start timed out')
}

async function waitUntilReleased(baseUrl, bearer, jobId) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/auth/jobs/${jobId}?include_items=false`, {
      headers: { Authorization: `Bearer ${bearer}` },
    })
    if (response.status === 404) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('released login job was not removed')
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

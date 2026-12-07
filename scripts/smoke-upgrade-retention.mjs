import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = process.cwd()
const executableArgument = process.argv.slice(2).find((value) => !value.startsWith('--'))
const executable = executableArgument
  ? path.resolve(executableArgument)
  : path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const psql = executableArgument
  ? path.join(path.dirname(executable), 'resources', 'postgresql', 'bin', 'psql.exe')
  : path.join(root, 'vendor', 'postgresql', 'pgsql', 'bin', 'psql.exe')
const userData = mkdtempSync(path.join(os.tmpdir(), 'gptam-upgrade-retention-'))
const pidFile = path.join(userData, 'postgresql', 'data', 'postmaster.pid')

await runApp('write', (port) => {
  const sql = `
    INSERT INTO accounts (id,email,password,sort_order,status,imported_at,updated_at)
    VALUES ('retained-account','retained@example.com','pw',1,'ready',now(),now());
    INSERT INTO payment_links (account_id,link_id,created_at,link_data)
    VALUES ('retained-account','retained-link',now(),' {"id":"retained-link","plan":"pro_x5"}'::jsonb);
    INSERT INTO recharge_jobs (account_id,job_id,status,created_at,job_data)
    VALUES ('retained-account','retained-job','running',now(),' {"job_id":"retained-job","status":"running"}'::jsonb);
    INSERT INTO recharge_job_logs (account_id,job_id,log_id,created_at,level,stage,message,log_data)
    VALUES ('retained-account','retained-job',1,now(),'info','checkout','retained log',' {"id":1,"message":"retained log"}'::jsonb);
    INSERT INTO recharge_batches (batch_id,status,plan,region,concurrency,total,batch_data)
    VALUES ('retained-batch','running','plus','PH',5,100,'{"id":"retained-batch","status":"running","concurrency":5}'::jsonb);
    INSERT INTO recharge_queue_items (item_id,batch_id,account_id,email,status,stage,progress_percent,sort_order,item_data)
    VALUES ('retained-item','retained-batch','retained-account','retained@example.com','queued','waiting',0,0,'{"id":"retained-item","status":"queued"}'::jsonb);
    INSERT INTO app_meta (key,value) VALUES ('recharge_settings','{"concurrency":8}'::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value;
  `
  execute(port, sql)
})

await runApp('read after restart', (port) => {
  const result = execute(port, `
    SELECT
      (SELECT count(*) FROM accounts WHERE id='retained-account') || '|' ||
      (SELECT count(*) FROM payment_links WHERE link_id='retained-link') || '|' ||
      (SELECT count(*) FROM recharge_jobs WHERE job_id='retained-job') || '|' ||
      (SELECT count(*) FROM recharge_job_logs WHERE job_id='retained-job' AND message='retained log') || '|' ||
      (SELECT count(*) FROM recharge_batches WHERE batch_id='retained-batch') || '|' ||
      (SELECT count(*) FROM recharge_queue_items WHERE item_id='retained-item') || '|' ||
      (SELECT value->>'concurrency' FROM app_meta WHERE key='recharge_settings');
  `)
  if (!result.stdout.includes('1|1|1|1|1|1|8')) {
    throw new Error(`Upgrade retention check failed: ${result.stdout}\n${result.stderr}`)
  }
})

rmSync(userData, { recursive: true, force: true })
console.log('upgrade retention smoke passed (account, payment link, recharge job, logs, 100-item queue and settings)')

async function runApp(label, callback) {
  const args = executableArgument
    ? ['--disable-gpu', '--disable-gpu-sandbox', `--user-data-dir=${userData}`]
    : [root, '--disable-gpu', '--disable-gpu-sandbox', `--user-data-dir=${userData}`]
  const child = spawn(executable, args, {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, GPT_ACCOUNT_MANAGER_E2E: '1', GPT_ACCOUNT_MANAGER_LIFECYCLE_SMOKE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8_000) })
  child.stderr.on('data', (chunk) => { output = `${output}${chunk}`.slice(-8_000) })
  const deadline = Date.now() + 30_000
  let port = 0
  while (Date.now() < deadline && child.exitCode === null) {
    if (existsSync(pidFile)) {
      const lines = readFileSync(pidFile, 'utf8').split(/\r?\n/)
      port = Number(lines[3])
      if (port) {
        const probe = execute(port, "SELECT to_regclass('public.recharge_queue_items') IS NOT NULL", false)
        if (probe.status === 0 && probe.stdout.includes('t')) break
      }
    }
    await delay(100)
  }
  if (!port) {
    child.kill()
    throw new Error(`PostgreSQL was not ready during ${label}\n${output}`)
  }
  let callbackError
  try {
    callback(port)
  } catch (error) {
    callbackError = error
  }
  await Promise.race([
    new Promise((resolve, reject) => child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Electron exited with ${code} during ${label}\n${output}`)))),
    delay(20_000).then(() => { throw new Error(`Electron shutdown timed out during ${label}`) }),
  ])
  if (callbackError) throw callbackError
}

function execute(port, sql, throwOnError = true) {
  const result = spawnSync(psql, [
    '-h', '127.0.0.1', '-p', String(port), '-U', 'gptam', '-d', 'gpt_account_manager',
    '-v', 'ON_ERROR_STOP=1', '-Atc', sql,
  ], { encoding: 'utf8', windowsHide: true })
  if (throwOnError && result.status !== 0) throw new Error(`psql failed: ${result.stderr}`)
  return result
}

function delay(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds)
    timer.unref?.()
  })
}

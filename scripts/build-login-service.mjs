import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

const root = process.cwd()
const serviceDir = path.join(root, 'login-service')
const configured = process.env.GPT_LOGIN_SERVICE_PYTHON?.trim()
const candidates = [
  configured,
  path.join(serviceDir, '.venv', 'Scripts', 'python.exe'),
  path.join(root, '.venv', 'Scripts', 'python.exe'),
  'python',
].filter(Boolean)

const verifyImportScript = [
  'import PyInstaller, curl_cffi, fastapi, psycopg, certifi',
  'from curl_cffi import requests as r',
  's = r.Session(impersonate="chrome136")',
  's.close()',
].join('; ')

let python = ''
for (const candidate of candidates) {
  if (candidate !== 'python' && !existsSync(candidate)) continue
  const probe = spawnSync(candidate, ['-c', verifyImportScript], {
    cwd: serviceDir,
    windowsHide: true,
    stdio: 'ignore',
  })
  if (probe.status === 0) {
    python = candidate
    break
  }
}

if (!python) {
  console.error('未找到具备完整打包依赖（PyInstaller + curl_cffi[chrome136] + fastapi + psycopg + certifi）的 Python。请先执行：python -m pip install -U -r login-service/requirements-build.txt')
  process.exit(1)
}

const result = spawnSync(python, ['-m', 'PyInstaller', '--clean', '--noconfirm', 'login_service.spec'], {
  cwd: serviceDir,
  windowsHide: true,
  stdio: 'inherit',
})
process.exit(result.status ?? 1)

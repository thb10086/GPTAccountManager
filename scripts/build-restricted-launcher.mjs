import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

if (process.platform !== 'win32') process.exit(0)

const root = process.cwd()
const source = path.join(root, 'tools', 'restricted-launcher', 'Program.cs')
const output = path.join(root, 'build', 'restricted-launcher.exe')
const compilers = [
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
]
const compiler = compilers.find(existsSync)
if (!compiler) throw new Error('Windows .NET C# compiler was not found.')
await mkdir(path.dirname(output), { recursive: true })
const result = spawnSync(compiler, [
  '/nologo', '/optimize+', '/platform:x64', '/target:exe', `/out:${output}`, source,
], { cwd: root, windowsHide: true, stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status ?? 1)
console.log(`Restricted PostgreSQL launcher built: ${output}`)

#!/usr/bin/env node
/**
 * sub2api JSON → Codex auth.json 快速转换脚本
 *
 * 用法:
 *   node tools/sub2api-to-codex.mjs <sub2api.json> [输出目录]
 *
 * 示例:
 *   node tools/sub2api-to-codex.mjs ./my-accounts.json              # 输出到 ~/.codex/auth.json（单账户）
 *   node tools/sub2api-to-codex.mjs ./my-accounts.json ./codex-out  # 多账户各生成独立文件夹
 */

import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const [,, inputPath, outputDir] = process.argv

if (!inputPath) {
  console.error('用法: node tools/sub2api-to-codex.mjs <sub2api.json> [输出目录]')
  process.exit(1)
}

const raw = JSON.parse(readFileSync(inputPath, 'utf-8'))
const accounts = raw.accounts || (Array.isArray(raw) ? raw : [raw])

if (!accounts.length) {
  console.error('未找到任何账户')
  process.exit(1)
}

function toCodexAuth(account) {
  const cred = account.credentials || account
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: cred.id_token || '',
      access_token: cred.access_token || '',
      refresh_token: cred.refresh_token || '',
      account_id: cred.chatgpt_account_id || cred.account_id || '',
    },
    last_refresh: new Date().toISOString(),
  }
}

if (accounts.length === 1 && !outputDir) {
  // 单账户：直接写入 ~/.codex/auth.json
  const codexDir = join(homedir(), '.codex')
  mkdirSync(codexDir, { recursive: true })
  const target = join(codexDir, 'auth.json')
  writeFileSync(target, JSON.stringify(toCodexAuth(accounts[0]), null, 2))
  console.log(`✅ 已写入 ${target}`)
  console.log(`   邮箱: ${accounts[0].name || accounts[0].credentials?.email || '未知'}`)
} else {
  // 多账户：每个账户一个子目录
  const baseDir = outputDir || './codex-auth-output'
  mkdirSync(baseDir, { recursive: true })
  for (const [i, account] of accounts.entries()) {
    const email = account.name || account.credentials?.email || `account-${i + 1}`
    const safeName = email.replace(/[<>:"/\\|?*]/g, '_')
    const dir = join(baseDir, safeName)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'auth.json'), JSON.stringify(toCodexAuth(account), null, 2))
    console.log(`✅ ${email} → ${join(dir, 'auth.json')}`)
  }
  console.log(`\n共导出 ${accounts.length} 个账户`)
  console.log('将对应的 auth.json 复制到 ~/.codex/auth.json 即可切换登录')
}

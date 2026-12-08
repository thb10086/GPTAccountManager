// 微软邮箱四段式导入解析回归测试：
//   node --experimental-strip-types --test scripts/test-microsoft-import.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAccountLine, parseAccountText } from '../src/lib/account-parser.ts'

const SAMPLE_CID = '9e5f94bc-e8a4-4e73-b8be-63364c29d753'
const SAMPLE_MS_RT = 'M.C524_BAY.0.U.-Cg1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

test('标准微软四段式 email----password----client_id----refresh_token', () => {
  const r = parseAccountLine(`Alice@Outlook.COM----BoxPass123!----${SAMPLE_CID}----${SAMPLE_MS_RT}`)
  assert.deepEqual(r, {
    email: 'alice@outlook.com',
    password: 'BoxPass123!',
    mailboxPassword: 'BoxPass123!',
    openaiPassword: undefined,
    msClientId: SAMPLE_CID,
    msRefreshToken: SAMPLE_MS_RT,
    oauthRefreshToken: undefined,
    sessionData: undefined,
  })
})

test('微软四段式允许邮箱密码为空（仅靠 client_id + refresh_token 接码）', () => {
  const r = parseAccountLine(`bob@hotmail.com--------${SAMPLE_CID}----${SAMPLE_MS_RT}`)
  assert.equal(r?.email, 'bob@hotmail.com')
  assert.equal(r?.password, '')
  assert.equal(r?.msClientId, SAMPLE_CID)
  assert.equal(r?.msRefreshToken, SAMPLE_MS_RT)
})

test('微软四段式支持制表符分隔与五段式可选 GPT 密码 / Codex RT / 忽略代理列', () => {
  const withGptPw = parseAccountLine(`c@live.com\tboxpw\t${SAMPLE_CID}\t${SAMPLE_MS_RT}\tMyGptPass2026!`)
  assert.equal(withGptPw?.openaiPassword, 'MyGptPass2026!')
  assert.equal(withGptPw?.msClientId, SAMPLE_CID)

  const withCodexRt = parseAccountLine(`d@outlook.com----boxpw----${SAMPLE_CID}----${SAMPLE_MS_RT}----rt.1.abcdefghijklmnopqrstuvwxyz`)
  assert.equal(withCodexRt?.oauthRefreshToken, 'rt.1.abcdefghijklmnopqrstuvwxyz')
  assert.equal(withCodexRt?.openaiPassword, undefined)

  const withProxy = parseAccountLine(`e@outlook.com----boxpw----${SAMPLE_CID}----${SAMPLE_MS_RT}----http://127.0.0.1:7890`)
  assert.equal(withProxy?.openaiPassword, undefined)
  assert.equal(withProxy?.msRefreshToken, SAMPLE_MS_RT)
})

test('不与传统四段式 GMX TOTP（非 UUID 第 3 段）冲突', () => {
  const r = parseAccountLine('gmxuser@gmx.com----GptPass123----BoxPass123----JBSWY3DPEHPK3PXP')
  assert.equal(r?.email, 'gmxuser@gmx.com')
  assert.equal(r?.openaiPassword, 'GptPass123')
  assert.equal(r?.mailboxPassword, 'BoxPass123')
  assert.equal(r?.totpSecret, 'JBSWY3DPEHPK3PXP')
  assert.equal(r?.msClientId, undefined)
  assert.equal(r?.msRefreshToken, undefined)
})

test('批量混合导入同时识别普通账号与微软四段式并按邮箱去重', () => {
  const raw = [
    `alice@outlook.com----pw1----${SAMPLE_CID}----${SAMPLE_MS_RT}`,
    'bob@mail.com----mailpw',
    `ALICE@outlook.com----pw2----${SAMPLE_CID}----${SAMPLE_MS_RT}2`,
  ].join('\n')
  const items = parseAccountText(raw)
  assert.equal(items.length, 2)
  const alice = items.find((x) => x.email === 'alice@outlook.com')
  assert.equal(alice?.password, 'pw2')
  assert.equal(alice?.msRefreshToken, `${SAMPLE_MS_RT}2`)
})

// 账号导入解析单测（多格式）。运行：
//   node --experimental-strip-types --test test-account-parser.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAccountLine, parseAccountText } from './src/lib/account-parser.ts'

test('2 字段 email----邮箱密码：password 与 mailboxPassword 同值，无 openaiPassword', () => {
  const r = parseAccountLine('alice@mail.com----boxpw')
  assert.deepEqual(r, { email: 'alice@mail.com', password: 'boxpw', mailboxPassword: 'boxpw' })
})

test('3 字段 email----邮箱密码----GPT密码：password=GPT密码，分别落 mailbox/openai', () => {
  const r = parseAccountLine('bob@mail.com----boxpw----gptpw')
  assert.deepEqual(r, {
    email: 'bob@mail.com',
    password: 'gptpw',
    mailboxPassword: 'boxpw',
    openaiPassword: 'gptpw',
  })
})

test('制表符分隔同样支持', () => {
  const r = parseAccountLine('carol@mail.com\tboxpw')
  assert.equal(r?.mailboxPassword, 'boxpw')
})

test('非法行返回 null：无分隔符 / 邮箱非法 / 密码为空', () => {
  assert.equal(parseAccountLine('nopassword'), null)
  assert.equal(parseAccountLine('notanemail----pw'), null)
  assert.equal(parseAccountLine('a@b.com----'), null)
  assert.equal(parseAccountLine('   '), null)
})

test('邮箱统一小写', () => {
  assert.equal(parseAccountLine('Alice@Mail.COM----pw')?.email, 'alice@mail.com')
})

test('整段解析按 email 去重，后者覆盖前者', () => {
  const list = parseAccountText('a@x.com----p1\na@x.com----p2----g2\nb@x.com----pb')
  assert.equal(list.length, 2)
  const a = list.find((x) => x.email === 'a@x.com')
  assert.equal(a.password, 'g2')
  assert.equal(a.mailboxPassword, 'p2')
  assert.equal(a.openaiPassword, 'g2')
})

test('Codex RT 直导格式不会把 RT 当成 GPT 密码', () => {
  const r = parseAccountLine('rt-user@mail.com----mailpw----gptpw----rt.1.abcdefghijklmnopqrstuvwxyz')
  assert.equal(r?.email, 'rt-user@mail.com')
  assert.equal(r?.password, 'gptpw')
  assert.equal(r?.mailboxPassword, 'mailpw')
  assert.equal(r?.openaiPassword, 'gptpw')
  assert.equal(r?.oauthRefreshToken, 'rt.1.abcdefghijklmnopqrstuvwxyz')
})

test('兼容附件扩展字段，RT 后面的 JSON 不影响解析', () => {
  const r = parseAccountLine('rt-user@mail.com----mailpw----gptpw----rt.1.abcdefghijklmnopqrstuvwxyz----{"accessToken":"at"}')
  assert.equal(r?.oauthRefreshToken, 'rt.1.abcdefghijklmnopqrstuvwxyz')
  assert.equal(r?.password, 'gptpw')
})

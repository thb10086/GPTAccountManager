import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { buildAccountSearchIndex, filterAccountRecords, paginateAccounts, summarizeAccounts } from '../src/lib/account-query.ts'

const accounts = Array.from({ length: 10_000 }, (_, index) => ({
  id: `account-${index}`,
  email: `user${index}@mail.com`,
  displayName: `用户 ${index}`,
  group: `分组 ${index % 20}`,
  note: index % 17 === 0 ? '重点账户' : '',
  status: index % 11 === 0 ? 'archived' : index % 7 === 0 ? 'error' : 'ready',
  accountInfo: { name: `User ${index}`, accountId: `id-${index}` },
}))

const startedAt = performance.now()
const index = buildAccountSearchIndex(accounts)
const summary = summarizeAccounts(accounts)
let result = []
for (let iteration = 0; iteration < 100; iteration += 1) {
  result = filterAccountRecords(accounts, index, `user${iteration}`, 'active', 'all')
}
const page = paginateAccounts(accounts, 80, 50)
const elapsedMs = performance.now() - startedAt

assert.equal(index.size, 10_000)
assert.equal(summary.activeCount + summary.archivedCount, 10_000)
assert.equal(page.items.length, 50)
assert.equal(page.currentPage, 80)
assert.ok(result.length > 0)
assert.ok(elapsedMs < 2_000, `account query benchmark took ${elapsedMs.toFixed(1)} ms`)

process.stdout.write(`account performance passed: 10,000 records, 100 searches in ${elapsedMs.toFixed(1)} ms\n`)

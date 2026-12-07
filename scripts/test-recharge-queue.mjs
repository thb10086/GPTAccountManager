import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../src/lib/recharge-queue-policy.ts', import.meta.url), 'utf8')
const output = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const commonJs = { exports: {} }
vm.runInNewContext(output, {
  module: commonJs,
  exports: commonJs.exports,
  require: () => { throw new Error('Queue policy must stay dependency-free at runtime') },
  Set,
  Date,
  Math,
})

const policy = commonJs.exports
const now = Date.now()
const batch = {
  id: 'batch-100', status: 'running', concurrency: 5,
  items: Array.from({ length: 100 }, (_, index) => ({
    id: `item-${index + 1}`,
    status: 'queued',
  })),
}

const firstWave = policy.selectRunnableRechargeItems(batch, new Set(), now)
assert.equal(firstWave.length, 5, 'first wave must match configured concurrency')
assert.deepEqual(Array.from(firstWave, (item) => item.id), ['item-1', 'item-2', 'item-3', 'item-4', 'item-5'])

const active = new Set(firstWave.map((item) => policy.rechargeQueueWorkerKey(batch.id, item.id)))
assert.equal(policy.selectRunnableRechargeItems(batch, active, now).length, 0, 'queue must not exceed concurrency')

active.delete(policy.rechargeQueueWorkerKey(batch.id, 'item-1'))
batch.items[0].status = 'succeeded'
const replacement = policy.selectRunnableRechargeItems(batch, active, now)
assert.equal(replacement.length, 1, 'one finished task must release exactly one slot')
assert.equal(replacement[0].id, 'item-6', 'next waiting account must fill the released slot in order')

batch.concurrency = 8
const expanded = policy.selectRunnableRechargeItems(batch, active, now)
assert.equal(expanded.length, 4, 'raising concurrency must expose only the newly available slots')

batch.items[5].nextAttemptAt = new Date(now + 60_000).toISOString()
const delayed = policy.selectRunnableRechargeItems({ ...batch, concurrency: 5 }, active, now)
assert.equal(delayed[0]?.id, 'item-7', 'delayed retries must not block later queued accounts')

batch.items[5].status = 'waiting_server_slot'
batch.items[5].nextAttemptAt = new Date(now - 1_000).toISOString()
const serverSlotRetry = policy.selectRunnableRechargeItems({ ...batch, concurrency: 5 }, active, now)
assert.equal(serverSlotRetry[0]?.id, 'item-6', 'server-slot waits must re-enter the queue after their delay')

batch.nextDispatchAt = new Date(now + 20_000).toISOString()
assert.equal(policy.selectRunnableRechargeItems(batch, new Set(), now).length, 0, 'batch backoff must prevent later accounts from causing a 409 storm')
delete batch.nextDispatchAt

batch.items[1].status = 'running'
batch.items[2].status = 'failed'
const stats = policy.rechargeBatchStats(batch)
assert.equal(stats.total, 100)
assert.equal(stats.succeeded, 1)
assert.equal(stats.active, 1)
assert.equal(stats.failed, 1)
assert.equal(stats.progress, 2)

batch.status = 'paused'
assert.equal(policy.selectRunnableRechargeItems(batch, new Set(), now).length, 0, 'paused batches must not start new work')

const pausedOldest = { id: 'paused-oldest', status: 'paused', concurrency: 3, createdAt: '2026-01-01T00:00:00Z', items: [{ id: 'paused-1', status: 'queued' }] }
const runnableNewer = { id: 'runnable-newer', status: 'queued', concurrency: 2, createdAt: '2026-01-02T00:00:00Z', items: [{ id: 'new-1', status: 'queued' }] }
assert.equal(
  policy.selectDispatchableRechargeBatch([pausedOldest, runnableNewer], new Set(), now)?.id,
  'runnable-newer',
  'an older paused batch must not starve a newer runnable batch'
)

const delayedOldest = {
  id: 'delayed-oldest', status: 'running', concurrency: 3, createdAt: '2026-01-01T00:00:00Z',
  nextDispatchAt: new Date(now + 60_000).toISOString(), items: [{ id: 'delayed-1', status: 'queued' }],
}
assert.equal(
  policy.selectDispatchableRechargeBatch([delayedOldest, runnableNewer], new Set(), now)?.id,
  'runnable-newer',
  'an older backoff batch must not starve a newer runnable batch'
)

const activeNewer = new Set([policy.rechargeQueueWorkerKey(runnableNewer.id, 'new-1')])
assert.equal(
  policy.selectDispatchableRechargeBatch([delayedOldest, runnableNewer], activeNewer, now),
  undefined,
  'an active batch at its concurrency must prevent cross-batch over-dispatch'
)

console.log('recharge queue policy passed (100 accounts, bounded concurrency, ordered refill, pause and typed waits)')

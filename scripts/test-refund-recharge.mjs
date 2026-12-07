import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import vm from 'node:vm'
import ts from 'typescript'

let failSave = false
const saved = []
const microtasks = []
const cache = new Map()
const createStore = (initializer) => {
  let state
  const get = () => state
  const set = (patch) => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) } }
  state = initializer(set, get)
  return Object.assign(() => state, { getState: get, setState: set })
}
const load = (relativePath) => {
  if (cache.has(relativePath)) return cache.get(relativePath)
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const mod = { exports: {} }
  const require = (name) => {
    if (name === 'zustand') return { create: createStore }
    if (name === './account') return { useAccountStore: {getState:()=>({})} }
    if (name === './settings') return { useSettingsStore: {getState:()=>({})} }
    if (name === '../lib/recharge-queue-policy') return load('../src/lib/recharge-queue-policy.ts')
    throw new Error(`Unexpected runtime dependency: ${name}`)
  }
  const output = ts.transpileModule(source, { compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022} }).outputText
  vm.runInNewContext(output, { module:mod,exports:mod.exports,require,console,Date,Set,Map,Math,Number,Error,crypto:{randomUUID},
    queueMicrotask:(callback)=>microtasks.push(callback),setTimeout:()=>0,clearTimeout:()=>{},
    window:{electronAPI:{saveRechargeBatch:async(batch)=>{if(failSave)return {success:false,error:'DB offline'};saved.push(structuredClone(batch));return {success:true}}}},
  })
  cache.set(relativePath,mod.exports)
  return mod.exports
}
const store = load('../src/stores/recharge-queue.ts').useRechargeQueueStore
const plan = {plan:'plus',plan_label:'Plus',region:'PH',currency:'USD',estimated_amount_minor:2000}
const accounts = Array.from({length:100},(_,i)=>({id:`account-${i}`,email:`test-${i}@example.com`}))
const policy = {delayHours:8,acknowledgeMigration:true,acknowledgeWebSubscription:true}
await store.getState().enqueue(accounts,plan,3,'oaics',policy)
assert.equal(saved.length,1)
assert.equal(saved[0].items.length,100)
assert.deepEqual(saved[0].autoRefund,policy,'persist policy on the batch for every account, not just a UI toggle')
assert.equal(new Set(saved[0].items.map(i=>i.externalOrderId)).size,100)
assert.equal(saved[0].chargeStrategy,'oaics')
policy.delayHours=20
assert.equal(store.getState().batches[0].autoRefund.delayHours,8,'capture policy at enqueue, not mutable form reference')
const before=store.getState().batches.length
failSave=true
await assert.rejects(store.getState().enqueue(accounts,plan,3,'protocol',{...policy}),/DB offline/)
assert.equal(store.getState().batches.length,before,'failed durability must not expose a runnable batch')
failSave=false
await assert.rejects(store.getState().enqueue(accounts,plan,3,'oaics',{...policy,acknowledgeMigration:false}))
await assert.rejects(store.getState().enqueue(accounts,plan,3,'oaics',{...policy,delayHours:0}))
await store.getState().enqueue(accounts,plan,3,'protocol')
assert.equal(store.getState().batches[0].autoRefund,undefined,'ordinary recharge must remain unchanged')
console.log('refund recharge regression passed: 100-account policy, opt-in validation, immutable snapshot, persist-before-enqueue')

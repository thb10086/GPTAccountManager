import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import vm from 'node:vm'
import ts from 'typescript'
import postgres from 'postgres'

// Real PostgreSQL in a disposable database; every upstream HTTP call is a fake.
// Never uses the user's accounts, tokens or recharge/refund service credentials.
const database = `refund_test_${randomUUID().replaceAll('-', '')}`
let admin
let ownedManager
let temporaryRoot
let sql
const services=[]
try {
  let port=Number(process.env.REFUND_TEST_PG_PORT || 0)
  if(!port) {
    // Reuse the production launcher/recovery architecture in an isolated data directory.
    // Does not depend on the desktop being open or touch its account database.
    temporaryRoot=mkdtempSync(path.join(os.tmpdir(),'refund-pg-'))
    const managerModule={exports:{}}
    const realRequire=createRequire(import.meta.url)
    const managerSource=readFileSync(new URL('../electron/postgres-manager.ts',import.meta.url),'utf8')
    vm.runInNewContext(ts.transpileModule(managerSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,{
      module:managerModule,exports:managerModule.exports,
      require:(name)=>name==='electron'?{app:{isPackaged:false,getPath:()=>temporaryRoot}}:realRequire(name),
      process,Buffer,console,Date,Math,Number,Set,Map,Error,Promise,setInterval,clearInterval,setTimeout,clearTimeout,
    })
    ownedManager=managerModule.exports.postgresManager
    await ownedManager.ensureReady()
    port=ownedManager.getStatus().port
  }
  admin=postgres({host:'127.0.0.1',port,username:'gptam',database:'postgres',onnotice:()=>{}})
  await admin.unsafe(`CREATE DATABASE ${database}`)
  sql = postgres({host:'127.0.0.1',port,username:'gptam',database,onnotice:()=>{}})
  const nativeRequire = createRequire(import.meta.url)
  const source = readFileSync(new URL('../electron/refund-service.ts',import.meta.url),'utf8')
  const mod = {exports:{}}
  const customRequire = (name) => {
    if (name === './postgres-manager') return {postgresManager:{ensureReady:async()=>sql}}
    if (name === './account-repository') return {accountRepository:{initialize:async()=>{}}}
    return nativeRequire(name)
  }
  vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
    {module:mod,exports:mod.exports,require:customRequire,console,Date,Math,Number,Set,Map,Error,Promise,setInterval,clearInterval,setTimeout,clearTimeout})
  const {RefundService}=mod.exports
  let site='https://fake.example/api/v2/open'
  const accounts = new Map()
  const makeAccount=(id,plan='plus')=>({id,email:`${id}@example.com`,status:'ready',credentials:{accessToken:'fixture-only-not-a-real-token'},accountInfo:{planType:plan,planTypeSource:'accounts'}})
  for(const id of ['manual','auto','timeout','review','free','cancel'])accounts.set(id,makeAccount(id,id==='free'?'free':'plus'))
  const requests=[]
  let upstream=async(path,init)=>{
    requests.push({path,method:init?.method||'GET',body:init?.body?JSON.parse(init.body):undefined})
    if(init?.method==='POST')return {job_id:'fake-job',external_order_id:JSON.parse(init.body).external_order_id,status:'queued',progress_percent:10}
    if(path.includes('/logs'))return []
    return {job_id:'fake-job',status:'running',progress_percent:30}
  }
  const options={request:(...args)=>upstream(...args),siteBaseUrl:async()=>site,getAccount:async(id)=>accounts.get(id),verifyAccount:async(id)=>accounts.get(id)}
  const service=new RefundService(options)
  services.push(service)
  await service.initialize()
  const consent={acknowledgeMigration:true,acknowledgeWebSubscription:true}
  await assert.rejects(service.create({accountId:'free',...consent}))
  await assert.rejects(service.create({accountId:'manual',...consent,acknowledgeMigration:false}))
  assert.equal(requests.length,0,'invalid or unconsented requests must never reach upstream')
  const policy={delayHours:8,...consent}
  const autoId=await service.prepareAutomaticRefund('free','plus',policy,'charge-auto','fixture-only')
  const finished='2026-09-14T08:00:00.000Z'
  await service.reconcileAutomatic(autoId,{job_id:'charge-job',status:'succeeded',finished_at:finished})
  let auto=(await service.detail(autoId)).record
  assert.equal(auto.status,'scheduled')
  assert.equal(auto.dueAt,'2026-09-14T16:00:00.000Z','count from each recharge completion timestamp')
  await service.cancel(autoId)
  assert.equal((await service.detail(autoId)).record.status,'cancelled')
  const restored=new RefundService(options)
  services.push(restored)
  await restored.initialize()
  assert.equal((await restored.detail(autoId)).record.status,'cancelled','durable across service restart')
  const manual=await service.create({accountId:'manual',...consent})
  // Manual requests may be scheduled to the common bounded worker rather than dispatched inline.
  if(manual.status==='scheduled')await service.tick()
  await new Promise(r=>setTimeout(r,100))
  const record=(await service.detail(manual.id)).record
  const creates=requests.filter(r=>r.method==='POST')
  assert.equal(creates.length,1)
  assert.equal(creates[0].path,'/v1/refund-jobs')
  assert.equal(creates[0].body.acknowledge_refund_migration,true)
  assert.equal(creates[0].body.plan,undefined,'refund API body must not contain a target plan')
  assert.match(creates[0].body.external_order_id,/refund/i)
  assert.ok(!JSON.stringify(record).includes('fixture-only'),'API views must never reveal private request tokens')
  await assert.rejects(service.cancel(manual.id),'already submitted jobs cannot be cancelled locally')
  await assert.rejects(service.create({accountId:'manual',...consent}),'duplicate live account request must be blocked')
  const list=await service.list({accountId:'manual',pageSize:1})
  assert.equal(list.items.length,1)
  assert.equal(list.total,1)
  assert.equal(list.summary.scheduled,0,'summary must honor account scope')
  const drain=async(instance)=>{await instance.tick();await Promise.all([...instance.flights.values()])}
  const due=async(id)=>{await sql`UPDATE refund_jobs SET next_check_at=now() WHERE id=${id}`}
  await drain(service)
  await service.stop()
  await restored.stop()
  // Remove live test occupancy before independent failure/recovery scenarios.
  await sql`UPDATE refund_jobs SET status='failed',logs_complete=true WHERE status<>'cancelled'`
  const makeService=()=>{const value=new RefundService(options);services.push(value);return value}
  const planned=await makeService().prepareAutomaticRefund('auto','plus',policy,'charge-future')
  const futureFinish=new Date(Date.now()).toISOString()
  const futureService=makeService()
  await futureService.reconcileAutomatic(planned,{status:'succeeded',finished_at:futureFinish})
  const beforeFuture=requests.length
  await drain(futureService)
  assert.equal(requests.length,beforeFuture,'future schedules must not contact upstream before due time')
  assert.equal((await futureService.detail(planned)).record.canCancel,true)
  await futureService.cancel(planned)

  let postCount=0
  upstream=async(path,init)=>{
    if(init?.method==='POST'){postCount++;throw new Error('socket disconnected after send')}
    throw Object.assign(new Error('not yet visible'),{status:404,code:'job_not_found'})
  }
  const uncertain=makeService()
  const timedOut=await uncertain.create({accountId:'timeout',...consent})
  await drain(uncertain)
  assert.equal(postCount,1)
  assert.equal((await uncertain.detail(timedOut.id)).record.status,'needs_attention')
  assert.equal((await uncertain.detail(timedOut.id)).record.canCancel,false)
  await assert.rejects(uncertain.cancel(timedOut.id))
  await uncertain.stop()
  const recovered=makeService()
  await due(timedOut.id)
  await drain(recovered)
  await recovered.refresh(timedOut.id)
  assert.equal(postCount,1,'recovery and manual refresh must query the original order, never POST again')
  const backoff=await sql`SELECT next_check_at>now() delayed FROM refund_jobs WHERE id=${timedOut.id}`
  assert.equal(backoff[0].delayed,true,'failed polling backs off rather than busy-looping')

  let successProfiles=0
  options.afterSuccess=async()=>{successProfiles++}
  upstream=async(path,init)=>{
    if(init?.method==='POST')throw new Error('unexpected duplicate POST')
    if(path.includes('/logs'))return [{id:1,level:'info',stage:'refund_transfer',message:'migration done',created_at:new Date().toISOString()}]
    return {job_id:'recovered-job',external_order_id:timedOut.externalOrderId,status:'succeeded',finished_at:new Date().toISOString(),progress_percent:100}
  }
  await recovered.refresh(timedOut.id)
  await recovered.refresh(timedOut.id)
  const recoveredDetail=await recovered.detail(timedOut.id)
  assert.equal(recoveredDetail.record.status,'succeeded')
  assert.equal(successProfiles,1,'refresh current subscription exactly once on success transition')
  assert.equal(recoveredDetail.logs.filter(x=>x.message==='migration done').length,1,'remote log IDs do not collide with local IDs or duplicate on refresh')
  assert.ok(recoveredDetail.logs.some(x=>x.stage==='authorized'),'authorization audit remains intact')
  await recovered.stop()

  // A subscribed snapshot can become free before the timer fires. Verify again.
  const preflight=makeService()
  const guardId=await preflight.prepareAutomaticRefund('free','plus',policy,'charge-free-guard')
  await preflight.reconcileAutomatic(guardId,{status:'succeeded',finished_at:new Date(Date.now()-9*3600000).toISOString()})
  upstream=async()=>{throw new Error('must not contact upstream for free account')}
  await drain(preflight)
  const guarded=(await preflight.detail(guardId)).record
  assert.equal(guarded.status,'needs_attention')
  assert.equal(guarded.canCancel,true,'preflight failure is cancellable because no POST was attempted')
  await preflight.cancel(guardId)
  await assert.rejects(preflight.prepareAutomaticRefund('free','plus',{...policy,delayHours:0},'zero'))
  await assert.rejects(preflight.prepareAutomaticRefund('free','plus',{...policy,acknowledgeMigration:'false'},'bad-consent'))
  await preflight.stop()

  // Crash immediately after claim but before submission marker: do not blindly resume POST.
  const crash=makeService()
  const crashId=await crash.prepareAutomaticRefund('cancel','plus',policy,'crash-test')
  await sql`UPDATE refund_jobs SET status='submitting',next_check_at=now() WHERE id=${crashId}`
  await drain(crash)
  assert.equal((await crash.detail(crashId)).record.canCancel,true)
  await crash.cancel(crashId)
  await crash.stop()

  // Explicit permission failure should explain remediation and release the local slot.
  const denied=makeService()
  upstream=async(path,init)=>{throw Object.assign(new Error('scope denied'),{status:init?.method==='POST'?403:404,code:init?.method==='POST'?'scope_denied':'job_not_found'})}
  const deniedTask=await denied.create({accountId:'review',...consent})
  await drain(denied)
  const deniedRecord=(await denied.detail(deniedTask.id)).record
  assert.equal(deniedRecord.status,'failed')
  assert.match(deniedRecord.error,/refund:create/)
  await denied.stop()

  const review=makeService()
  let reviewPosts=0
  upstream=async(path,init)=>{
    if(path.includes('/logs'))return []
    if(init?.method==='POST')reviewPosts++
    return {job_id:'manual-review-job',status:'manual_review',fail_reason:'operator reconciliation required'}
  }
  const reviewTask=await review.create({accountId:'review',...consent})
  await drain(review)
  await due(reviewTask.id)
  await drain(review)
  await review.refresh(reviewTask.id)
  assert.equal(reviewPosts,1)
  await assert.rejects(review.create({accountId:'review',...consent}))
  await assert.rejects(review.cancel(reviewTask.id))
  await review.stop()

  // Archive, migration, failed recharge and site change cannot create accidental refunds.
  const bound=makeService()
  const boundId=await bound.prepareAutomaticRefund('cancel','plus',policy,'site-bound')
  assert.equal(await bound.prepareAutomaticRefund('cancel','plus',policy,'site-bound'),boundId,'same recharge order registration is idempotent')
  await assert.rejects(bound.prepareAutomaticRefund('cancel','plus',{...policy,delayHours:10},'site-bound'))
  site='https://different.example/api/v2/open'
  let siteCalls=0
  upstream=async()=>{siteCalls++;throw new Error('wrong site')}
  await due(boundId)
  await drain(bound)
  assert.equal(siteCalls,0)
  await bound.cancel(boundId)
  site='https://fake.example/api/v2/open'
  const failedCharge=await bound.prepareAutomaticRefund('cancel','plus',policy,'charge-failed')
  await bound.reconcileAutomatic(failedCharge,{status:'failed'})
  assert.equal((await bound.detail(failedCharge)).record.status,'cancelled')
  accounts.delete('cancel')
  assert.ok(await bound.detail(failedCharge),'deleting an account does not erase its refund audit')
  await bound.stop()
  const parallel=makeService()
  const ids=[]
  let parallelPosts=0
  upstream=async(path,init)=>{
    if(path.includes('/logs'))return []
    if(init?.method==='POST') {
      parallelPosts++
      return {job_id:`parallel-job-${parallelPosts}`,status:'queued',external_order_id:JSON.parse(init.body).external_order_id}
    }
    return {job_id:'parallel-job',status:'running'}
  }
  for(let index=0;index<5;index++) {
    const accountId=`parallel-${index}`
    accounts.set(accountId,makeAccount(accountId))
    const id=await parallel.prepareAutomaticRefund(accountId,'plus',policy,`charge-parallel-${index}`)
    await parallel.reconcileAutomatic(id,{status:'succeeded',finished_at:new Date(Date.now()-9*3600000).toISOString()})
    ids.push(id)
  }
  for(let i=0;i<3;i++)await drain(parallel)
  assert.equal(parallelPosts,2,'remote queued/running jobs still occupy refund slots after POST finishes')
  await sql`UPDATE refund_jobs SET status='succeeded',logs_complete=true WHERE id=${ids[0]}`
  await sql`UPDATE refund_jobs SET next_check_at=now() WHERE id IN ${sql(ids.slice(2))}`
  await drain(parallel)
  assert.equal(parallelPosts,3,'completion releases exactly one slot for the next due plan')
  const clamped=await parallel.list({search:'parallel-',page:999,pageSize:2})
  assert.equal(clamped.page,3)
  assert.equal(clamped.items.length,1)
  await parallel.stop()
  console.log('refund service PostgreSQL regression passed: consent, per-account timing, restart, POST-timeout reconciliation, preflight, permissions, manual_review, deduplicated logs, account deletion, site binding, scoped pagination')
} finally {
  await Promise.allSettled(services.map(service=>service.stop()))
  if(sql)await sql.end({timeout:5})
  if(!/^refund_test_[a-f0-9]{32}$/.test(database))throw new Error('unsafe test database name')
  if(admin) {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    await admin.end({timeout:5})
  }
  if(ownedManager)await ownedManager.stop()
  if(temporaryRoot) {
    const resolved=path.resolve(temporaryRoot)
    if(path.dirname(resolved)!==path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('refund-pg-'))throw new Error('unsafe temporary cluster path')
    rmSync(resolved,{recursive:true,force:true})
  }
}

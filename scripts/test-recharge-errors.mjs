import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function loadTypeScriptModule(relativePath) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const commonJs = { exports: {} }
  vm.runInNewContext(output, {
    module: commonJs,
    exports: commonJs.exports,
    require: () => { throw new Error(`${relativePath} must stay dependency-free at runtime`) },
    Date,
    Number,
    Object,
    String,
    Array,
    Math,
    Error,
  })
  return commonJs.exports
}

const api = loadTypeScriptModule('../electron/recharge-api-error.ts')
const policy = loadTypeScriptModule('../src/lib/recharge-queue-policy.ts')

const conflict = api.parseRechargeApiError(409, {
  detail: { code: 'external_order_conflict', message: '外部订单号已被其他请求使用。' },
})
assert.equal(conflict.code, 'external_order_conflict')
assert.equal(conflict.message, '外部订单号已被其他请求使用。')
const conflictError = new api.RechargeApiError(conflict)
assert.match(conflictError.message, /充值订单信息发生冲突/)
assert.match(conflictError.message, /external_order_conflict · HTTP 409/)
assert.match(conflictError.suggestion, /不要继续重试/)

const validation = api.parseRechargeApiError(422, {
  detail: [
    { loc: ['body', 'external_order_id'], msg: 'String should match pattern' },
    { loc: ['body', 'region'], msg: 'String should have at most 2 characters' },
  ],
})
assert.equal(validation.code, 'validation_error')
assert.match(validation.message, /external_order_id/)
assert.match(validation.message, /region/)

const rateLimited = api.parseRechargeApiError(429, null, '37')
assert.equal(rateLimited.code, 'rate_limited')
assert.equal(rateLimited.retryAfterSeconds, 37)

const gatewayHtml = api.parseRechargeApiError(502, null, null, '<html>Bad gateway</html>')
assert.equal(gatewayHtml.code, 'http_502')
assert.equal(gatewayHtml.message, '充值服务暂时异常')

assert.equal(policy.classifyRechargeFailure({ code: 'external_order_conflict', httpStatus: 409, message: '' }, 1).action, 'needs_attention')
assert.equal(policy.classifyRechargeFailure({ code: 'account_recharge_in_progress', httpStatus: 409, message: '' }, 1).action, 'needs_attention')
assert.equal(policy.classifyRechargeFailure({ code: 'api_concurrency_limit_exceeded', httpStatus: 409, message: '' }, 1).action, 'wait_server_slot')
assert.equal(policy.classifyRechargeFailure({ code: 'no_available_card', httpStatus: 409, message: '' }, 1).action, 'wait_capacity')
assert.equal(policy.classifyRechargeFailure({ code: 'api_daily_limit_exceeded', httpStatus: 409, message: '' }, 1).action, 'pause_batch')
assert.equal(policy.classifyRechargeFailure({ code: 'api_key_invalid', httpStatus: 401, message: '' }, 1).action, 'pause_batch')
assert.equal(policy.classifyRechargeFailure({ code: 'rate_limited', httpStatus: 429, message: '', retryAfterSeconds: 12 }, 1).delayMs, 12_000)

console.log('recharge error handling passed (structured details, guidance, retry and pause policy)')

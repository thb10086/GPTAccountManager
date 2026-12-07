// Playwright CLI fixture. All IPC calls are local fakes; no network transactions.
async (page) => {
  await page.addInitScript(() => {
    const now = new Date().toISOString()
    const accounts = ['plus', 'pro', 'free'].map((plan, index) => ({
      id: `fixture-${index}`, email: `design-review-${index + 1}@example.com`, displayName: ['客户 A · 九月交付', '客户 B · 续订批次', '免费账户'][index],
      password: '', status: 'ready', group: '设计验收', importedAt: now, updatedAt: now, sortOrder: index,
      credentials: { email: `design-review-${index + 1}@example.com`, accessToken: 'fixture-not-a-real-access-token', apiKey: '' },
      accountInfo: { email: `design-review-${index + 1}@example.com`, name: '设计验收', userId: 'fixture', accountId: 'fixture', planType: plan, fetchedAt: now, expiresAt: '2099-01-01T00:00:00Z' },
      rechargeToken: { accessToken: 'fixture-only', user: {}, account: {} },
    }))
    const records = ['scheduled', 'running', 'succeeded', 'manual_review', 'needs_attention', 'waiting_recharge', 'failed'].map((status, index) => ({
      id: `refund-fixture-${index}`, accountId: accounts[index % 2].id, email: accounts[index % 2].email,
      plan: index % 2 ? 'pro_x5' : 'plus', source: index % 2 ? 'manual' : 'automatic', status,
      externalOrderId: `REFUND-QA-${index}`, rechargeOrderId: 'gptam-qa-order', jobId: index > 0 && index < 4 ? `job-qa-${index}` : undefined,
      dueAt: new Date(Date.now() + 28_720_000).toISOString(), delayHours: 8, createdAt: now, updatedAt: now, authorizedAt: now,
      progressPercent: status === 'succeeded' ? 100 : 30, stage: status === 'scheduled' ? '等待计划时间' : status,
      siteBaseUrl: 'https://refund-test.example/api/v2/open', error: status === 'manual_review' ? '外部结果无法确认，请联系运营核对，禁止重提。' : undefined,
    }))
    const ok = (data) => Promise.resolve({ success: true, data })
    window.__refundFixtureCalls = []
    window.electronAPI = {
      loadAccounts: () => ok(accounts), getAccount: (id) => ok(accounts.find(a => a.id === id)),
      getSetting: () => ok(null), saveSetting: () => ok({}), saveAccounts: () => ok({}), loadRechargeBatches: () => ok([]), listRecentRechargeJobs: () => ok([]),
      getRechargeConfig: () => ok({ baseUrl: 'https://refund-test.example/api/v2/open', hasApiKey: true, apiKeyMasked: 'fixture' }),
      getRechargeOverview: () => ok({ ping: {ok:true}, plans: [{plan:'plus', plan_label:'ChatGPT Plus', region:'PH', estimated_amount_minor:2000, currency:'USD',local_amount:1000,local_currency:'PHP'}], capacity:{pools:[],plans:[{plan:'plus',region:'PH',can_submit:true,available_card_count:10,available_balance_minor:20000,currency:'USD'}]} }),
      listRefunds: (query = {}) => {
        let rows = records.filter(r => (!query.accountId || r.accountId === query.accountId) && (!query.search || r.email.includes(query.search) || r.externalOrderId.includes(query.search)))
        const groups = {scheduled:['scheduled','waiting_recharge'],active:['submitting','queued','claimed','running'],succeeded:['succeeded'],attention:['failed','manual_review','needs_attention']}
        const summary = Object.fromEntries(Object.entries(groups).map(([key, statuses]) => [key, rows.filter(r=>statuses.includes(r.status)).length]))
        if (groups[query.status]) rows = rows.filter(r=>groups[query.status].includes(r.status))
        const pageSize=query.pageSize || 12
        const page=Math.min(query.page || 1,Math.max(1,Math.ceil(rows.length/pageSize)))
        return ok({items:rows.slice((page-1)*pageSize,page*pageSize),total:rows.length,page,pageSize,summary})
      },
      getRefundDetail: (id) => ok({record: records.find(r=>r.id===id),logs:[{id:1,level:'info',stage:'authorized',message:'用户确认迁移风险，已保存计划。',created_at:now},{id:2,level:'info',stage:'refund_transfer',message:'退款迁移正在处理中。',created_at:now}]}),
      refreshRefund: (id) => { window.__refundFixtureCalls.push(['query',id]); return ok(records.find(r=>r.id===id)) },
      cancelRefund: (id) => { window.__refundFixtureCalls.push(['cancel',id]); const r=records.find(r=>r.id===id);r.status='cancelled';return ok(r) },
      createRefund: (input) => { window.__refundFixtureCalls.push(['create',input]);return Promise.resolve({success:false,error:'测试环境：不会提交真实退款'}) },
    }
  })
  await page.reload()
}

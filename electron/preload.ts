import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('electronAPI', {
  onRefundAccountInfo: (callback: (value: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => callback(value)
    ipcRenderer.on('refund:account-updated', listener)
    return () => ipcRenderer.removeListener('refund:account-updated', listener)
  },
  listRefunds: (query?: unknown) => ipcRenderer.invoke('refund:list', query),
  getRefundDetail: (id: string) => ipcRenderer.invoke('refund:detail', id),
  createRefund: (input: unknown) => ipcRenderer.invoke('refund:create', input),
  cancelRefund: (id: string) => ipcRenderer.invoke('refund:cancel', id),
  refreshRefund: (id: string) => ipcRenderer.invoke('refund:refresh', id),
  loadAccounts: () => ipcRenderer.invoke('accounts:load'),
  saveAccounts: (accounts: unknown[]) => ipcRenderer.invoke('accounts:save', accounts),
  deleteAccounts: (ids: string[]) => ipcRenderer.invoke('accounts:delete', ids),
  listAccounts: (query: unknown) => ipcRenderer.invoke('accounts:list', query),
  listAccountIds: (query: unknown) => ipcRenderer.invoke('accounts:listIds', query),
  getAccount: (id: string) => ipcRenderer.invoke('accounts:get', id),
  getDatabaseStatus: () => ipcRenderer.invoke('database:status'),
  repairDatabase: () => ipcRenderer.invoke('database:repair'),
  getSystemCapacity: () => ipcRenderer.invoke('system:capacity'),
  detectProxy: (current?: string) => ipcRenderer.invoke('system:detectProxy', current),
  getSetting: (key: string) => ipcRenderer.invoke('settings:get', key),
  saveSetting: (key: string, value: unknown) => ipcRenderer.invoke('settings:save', key, value),
  getThirdPartyLoginConfig: () => ipcRenderer.invoke('thirdparty-login:getConfig'),
  saveThirdPartyLoginConfig: (config: { endpoint: string; apiKey?: string }) =>
    ipcRenderer.invoke('thirdparty-login:saveConfig', config),
  testThirdPartyLoginConfig: () => ipcRenderer.invoke('thirdparty-login:testConfig'),
  exportAccountsText: (scope: 'all' | 'available' | 'archived' | 'selected' | 'filtered', format: 'access_token' | 'codex_rt' = 'access_token', accountIds?: string[], query?: { search?: string; filter?: 'all' | 'active' | 'ready' | 'attention' | 'archived'; group?: string }) =>
    ipcRenderer.invoke('accounts:exportText', scope, format, accountIds, query),
  fetchAccountSnapshot: (email: string, password: string, taskId?: string, extra?: unknown) =>
    ipcRenderer.invoke('account:fetchSnapshot', email, password, taskId, extra),
  fetchAccountSnapshots: (
    accounts: Array<{ email: string; password: string; mailboxPassword?: string; openaiPassword?: string; totpSecret?: string; msClientId?: string; msRefreshToken?: string }>,
    options: { taskId: string; infoConcurrency: number; provider?: unknown }
  ) => ipcRenderer.invoke('accounts:fetchSnapshots', accounts, options),
  startAccountFetchJob: (
    accounts: Array<{ email: string; password: string; mailboxPassword?: string; openaiPassword?: string; totpSecret?: string; msClientId?: string; msRefreshToken?: string; includeOAuth?: boolean }>,
    options: { taskId: string; infoConcurrency: number; provider?: unknown; includeOAuth?: boolean }
  ) => ipcRenderer.invoke('accounts:startFetchJob', accounts, options),
  pollAccountFetchJob: (
    jobId: string,
    afterEventId: number,
    options: { taskId: string; infoConcurrency: number; provider?: unknown }
  ) => ipcRenderer.invoke('accounts:pollFetchJob', jobId, afterEventId, options),
  resolveImportedToken: (token: string, taskId: string, proxy?: string) =>
    ipcRenderer.invoke('accounts:resolveImportedToken', token, taskId, proxy),
  cancelAccountFetchTask: (taskId: string) =>
    ipcRenderer.invoke('accounts:cancelFetchTask', taskId),
  finishAccountFetchTask: (taskId: string) =>
    ipcRenderer.invoke('accounts:finishFetchTask', taskId),
  openChatGPTBrowser: (profileId: string, refreshCookie: string, proxy?: string) =>
    ipcRenderer.invoke('browser:openChatGPT', profileId, refreshCookie, proxy),
  clearBrowserProfile: (profileId: string) =>
    ipcRenderer.invoke('browser:clearProfile', profileId),
  createPhilippinesPaymentLink: (accessToken: string, proxy?: string, options?: unknown) =>
    ipcRenderer.invoke('payment:createPhilippinesLink', accessToken, proxy, options),
  openExternal: (url: string) => ipcRenderer.invoke('system:openExternal', url),
  copyText: (value: string) => ipcRenderer.invoke('system:copyText', value),
  resolveSessionToken: (sessionToken: string, proxy?: string) =>
    ipcRenderer.invoke('credential:resolveSessionToken', sessionToken, proxy),
  refreshOAuthCredentials: (refreshToken: string, proxy?: string) =>
    ipcRenderer.invoke('credential:refreshOAuth', refreshToken, proxy),
  authorizeOAuthCredentials: (profileId: string, sessionToken: string, proxy?: string, taskId?: string) =>
    ipcRenderer.invoke('credential:authorizeOAuth', profileId, sessionToken, proxy, taskId),
  exportCredentialFiles: (files: Array<{ name: string; content: string }>, bundleName: string) =>
    ipcRenderer.invoke('credential:exportFiles', files, bundleName),
  runDiagnostics: (provider?: unknown) => ipcRenderer.invoke('system:diagnostics', provider),
  getLoginServiceStatus: () => ipcRenderer.invoke('login-service:status'),
  restartLoginService: () => ipcRenderer.invoke('login-service:restart'),
  getRechargeConfig: () => ipcRenderer.invoke('recharge:getConfig'),
  saveRechargeConfig: (config: { baseUrl: string; apiKey?: string }) =>
    ipcRenderer.invoke('recharge:saveConfig', config),
  getRechargeOverview: () => ipcRenderer.invoke('recharge:getOverview'),
  createRechargeJobs: (inputs: unknown[], concurrency?: number) => ipcRenderer.invoke('recharge:createJobs', inputs, concurrency),
  getRechargeJob: (jobId: string) => ipcRenderer.invoke('recharge:getJob', jobId),
  getRechargeJobDetail: (jobId: string, afterId?: number) =>
    ipcRenderer.invoke('recharge:getJobDetail', jobId, afterId),
  loadRechargeBatches: () => ipcRenderer.invoke('recharge:loadBatches'),
  listRecentRechargeJobs: (limit?: number) => ipcRenderer.invoke('recharge:listRecentJobs', limit),
  saveRechargeBatch: (batch: unknown) => ipcRenderer.invoke('recharge:saveBatch', batch),
  deleteRechargeBatches: (ids: string[]) => ipcRenderer.invoke('recharge:deleteBatches', ids),
  refreshAccountInfo: (accessToken: string, proxy?: string) =>
    ipcRenderer.invoke('account:refreshInfo', accessToken, proxy),
  getCodexUsage: (accessToken: string, accountId?: string, proxy?: string) =>
    ipcRenderer.invoke('account:codexUsage', accessToken, accountId, proxy),
  consumeCodexResetCredit: (accessToken: string, accountId?: string, creditId?: string, proxy?: string) =>
    ipcRenderer.invoke('account:codexResetConsume', accessToken, accountId, creditId, proxy),
})

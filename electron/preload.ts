import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('electronAPI', {
  loadAccounts: () => ipcRenderer.invoke('accounts:load'),
  saveAccounts: (accounts: unknown[]) => ipcRenderer.invoke('accounts:save', accounts),
  exportAccountsText: (accounts: unknown[], scope: 'all' | 'available' | 'archived') =>
    ipcRenderer.invoke('accounts:exportText', accounts, scope),
  fetchAccountSnapshot: (email: string, password: string, taskId?: string) =>
    ipcRenderer.invoke('account:fetchSnapshot', email, password, taskId),
  fetchAccountSnapshots: (
    accounts: Array<{ email: string; password: string }>,
    options: { taskId: string; infoConcurrency: number }
  ) => ipcRenderer.invoke('accounts:fetchSnapshots', accounts, options),
  cancelAccountFetchTask: (taskId: string) =>
    ipcRenderer.invoke('accounts:cancelFetchTask', taskId),
  finishAccountFetchTask: (taskId: string) =>
    ipcRenderer.invoke('accounts:finishFetchTask', taskId),
  openChatGPTBrowser: (profileId: string, refreshCookie: string) =>
    ipcRenderer.invoke('browser:openChatGPT', profileId, refreshCookie),
  clearBrowserProfile: (profileId: string) =>
    ipcRenderer.invoke('browser:clearProfile', profileId),
  createPhilippinesPaymentLink: (accessToken: string) =>
    ipcRenderer.invoke('payment:createPhilippinesLink', accessToken),
  openExternal: (url: string) => ipcRenderer.invoke('system:openExternal', url),
  copyText: (value: string) => ipcRenderer.invoke('system:copyText', value),
  resolveSessionToken: (sessionToken: string) =>
    ipcRenderer.invoke('credential:resolveSessionToken', sessionToken),
  exportCredentialFiles: (files: Array<{ name: string; content: string }>, bundleName: string) =>
    ipcRenderer.invoke('credential:exportFiles', files, bundleName),
  runDiagnostics: () => ipcRenderer.invoke('system:diagnostics'),
})

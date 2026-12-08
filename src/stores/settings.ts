import { create } from 'zustand'
import type { ImportSettings, RechargeSettings } from '../types'
import { normalizeProxyPoolText } from '../lib/proxy'

const STORAGE_KEY = 'gpt_account_manager_settings_v1'
const LOCAL_PROXY_MIGRATION_KEY = 'gpt_account_manager_local_proxy_v1'
const RECHARGE_STORAGE_KEY = 'gpt_account_manager_recharge_settings_v1'

const DEFAULT_LOCAL_SERVICE_URL = 'http://127.0.0.1:8100'
export const DEFAULT_LOCAL_PROXY = 'http://127.0.0.1:7890'
let pendingDatabaseSettings: ImportSettings | null = null
let settingsSaveFlight: Promise<void> | null = null
let settingsRetryTimer: ReturnType<typeof setTimeout> | null = null
let pendingRechargeSettings: RechargeSettings | null = null
let rechargeSettingsSaveFlight: Promise<void> | null = null
let rechargeSettingsRetryTimer: ReturnType<typeof setTimeout> | null = null

export const DEFAULT_IMPORT_SETTINGS: ImportSettings = {
  concurrency: 12,
  openaiConcurrency: 3,
  batchSize: 25,
  retryCount: 2,
  loginMethod: 'local',
  proxy: DEFAULT_LOCAL_PROXY,
  localServiceUrl: DEFAULT_LOCAL_SERVICE_URL,
}

export const DEFAULT_RECHARGE_SETTINGS: RechargeSettings = {
  concurrency: 3,
}

interface SettingsStore {
  importSettings: ImportSettings
  rechargeSettings: RechargeSettings
  hydrate: () => Promise<void>
  updateImportSettings: (patch: Partial<ImportSettings>) => void
  updateRechargeSettings: (patch: Partial<RechargeSettings>) => void
  resetImportSettings: () => void
}

function clampInteger(value: unknown, minimum: number, maximum: number, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.round(number))) : fallback
}

function normalizeProxy(value: unknown): string {
  return normalizeProxyPoolText(value)
}

function normalizeServiceUrl(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return DEFAULT_LOCAL_SERVICE_URL
  return text.replace(/\/+$/, '') // 去掉尾部斜杠，避免拼接出双斜杠
}

function normalizeImportSettings(value: Partial<ImportSettings> = {}): ImportSettings {
  return {
    concurrency: clampInteger(value.concurrency, 1, 24, DEFAULT_IMPORT_SETTINGS.concurrency),
    openaiConcurrency: clampInteger(value.openaiConcurrency, 1, 12, DEFAULT_IMPORT_SETTINGS.openaiConcurrency),
    batchSize: clampInteger(value.batchSize, 5, 200, DEFAULT_IMPORT_SETTINGS.batchSize),
    retryCount: clampInteger(value.retryCount, 0, 3, DEFAULT_IMPORT_SETTINGS.retryCount),
    loginMethod: value.loginMethod === 'thirdparty' ? 'thirdparty' : 'local',
    proxy: normalizeProxy(value.proxy),
    localServiceUrl: normalizeServiceUrl(value.localServiceUrl),
  }
}

function normalizeRechargeSettings(value: Partial<RechargeSettings> = {}): RechargeSettings {
  return {
    concurrency: clampInteger(value.concurrency, 1, 20, DEFAULT_RECHARGE_SETTINGS.concurrency),
  }
}

function readSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Partial<ImportSettings>
    // 旧版本默认把本地登录设为直连。在当前目标环境中 OpenAI 必须经过本机代理，
    // 因此仅迁移一次旧的空配置；用户迁移后仍可主动修改或清空代理。
    if (!localStorage.getItem(LOCAL_PROXY_MIGRATION_KEY) && !normalizeProxy(stored.proxy)) {
      stored.proxy = DEFAULT_LOCAL_PROXY
      localStorage.setItem(LOCAL_PROXY_MIGRATION_KEY, '1')
    }
    return normalizeImportSettings(stored)
  } catch {
    return DEFAULT_IMPORT_SETTINGS
  }
}

function persist(settings: ImportSettings) {
  if (window.electronAPI?.saveSetting) {
    pendingDatabaseSettings = settings
    if (!settingsSaveFlight) {
      settingsSaveFlight = (async () => {
        while (pendingDatabaseSettings) {
          const snapshot = pendingDatabaseSettings
          pendingDatabaseSettings = null
          const result = await window.electronAPI!.saveSetting('import_settings', snapshot)
          if (!result.success) {
            if (!pendingDatabaseSettings) pendingDatabaseSettings = snapshot
            throw new Error(result.error || 'Failed to save import settings')
          }
        }
      })().catch((error) => {
        console.error('Failed to save import settings', error)
        if (!settingsRetryTimer) settingsRetryTimer = setTimeout(() => {
          settingsRetryTimer = null
          if (pendingDatabaseSettings) persist(pendingDatabaseSettings)
        }, 2_000)
      }).finally(() => {
        settingsSaveFlight = null
      })
    }
    return
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
}

function persistRechargeSettings(settings: RechargeSettings) {
  if (window.electronAPI?.saveSetting) {
    pendingRechargeSettings = settings
    if (!rechargeSettingsSaveFlight) {
      rechargeSettingsSaveFlight = (async () => {
        while (pendingRechargeSettings) {
          const snapshot = pendingRechargeSettings
          pendingRechargeSettings = null
          const result = await window.electronAPI!.saveSetting('recharge_settings', snapshot)
          if (!result.success) {
            if (!pendingRechargeSettings) pendingRechargeSettings = snapshot
            throw new Error(result.error || 'Failed to save recharge settings')
          }
        }
      })().catch((error) => {
        console.error('Failed to save recharge settings', error)
        if (!rechargeSettingsRetryTimer) rechargeSettingsRetryTimer = setTimeout(() => {
          rechargeSettingsRetryTimer = null
          if (pendingRechargeSettings) persistRechargeSettings(pendingRechargeSettings)
        }, 2_000)
      }).finally(() => {
        rechargeSettingsSaveFlight = null
      })
    }
    return
  }
  localStorage.setItem(RECHARGE_STORAGE_KEY, JSON.stringify(settings))
}

function readRechargeSettings() {
  try {
    return normalizeRechargeSettings(JSON.parse(localStorage.getItem(RECHARGE_STORAGE_KEY) || '{}'))
  } catch {
    return DEFAULT_RECHARGE_SETTINGS
  }
}

export const useSettingsStore = create<SettingsStore>((set) => ({
  importSettings: readSettings(),
  rechargeSettings: readRechargeSettings(),
  hydrate: async () => {
    if (!window.electronAPI?.getSetting) return
    const [result, rechargeResult] = await Promise.all([
      window.electronAPI.getSetting<Partial<ImportSettings>>('import_settings'),
      window.electronAPI.getSetting<Partial<RechargeSettings>>('recharge_settings'),
    ])
    const patch: Partial<Pick<SettingsStore, 'importSettings' | 'rechargeSettings'>> = {}
    if (result.success && result.data) patch.importSettings = normalizeImportSettings(result.data)
    else if (result.success) {
      const current = useSettingsStore.getState().importSettings
      await window.electronAPI.saveSetting('import_settings', current)
    }
    if (rechargeResult.success && rechargeResult.data) patch.rechargeSettings = normalizeRechargeSettings(rechargeResult.data)
    else if (rechargeResult.success) {
      const current = useSettingsStore.getState().rechargeSettings
      await window.electronAPI.saveSetting('recharge_settings', current)
    }
    set(patch)
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(LOCAL_PROXY_MIGRATION_KEY)
    localStorage.removeItem(RECHARGE_STORAGE_KEY)
  },
  updateImportSettings: (patch) => set((state) => {
    const importSettings = normalizeImportSettings({ ...state.importSettings, ...patch })
    persist(importSettings)
    return { importSettings }
  }),
  updateRechargeSettings: (patch) => set((state) => {
    const rechargeSettings = normalizeRechargeSettings({ ...state.rechargeSettings, ...patch })
    persistRechargeSettings(rechargeSettings)
    return { rechargeSettings }
  }),
  resetImportSettings: () => set(() => {
    persist(DEFAULT_IMPORT_SETTINGS)
    return { importSettings: DEFAULT_IMPORT_SETTINGS }
  }),
}))

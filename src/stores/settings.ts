import { create } from 'zustand'
import type { ImportSettings } from '../types'

const STORAGE_KEY = 'gpt_account_manager_settings_v1'

export const DEFAULT_IMPORT_SETTINGS: ImportSettings = {
  concurrency: 2,
  batchSize: 25,
  retryCount: 2,
}

interface SettingsStore {
  importSettings: ImportSettings
  updateImportSettings: (patch: Partial<ImportSettings>) => void
  resetImportSettings: () => void
}

function clampInteger(value: unknown, minimum: number, maximum: number, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.round(number))) : fallback
}

function normalizeImportSettings(value: Partial<ImportSettings> = {}): ImportSettings {
  return {
    concurrency: clampInteger(value.concurrency, 1, 8, DEFAULT_IMPORT_SETTINGS.concurrency),
    batchSize: clampInteger(value.batchSize, 5, 100, DEFAULT_IMPORT_SETTINGS.batchSize),
    retryCount: clampInteger(value.retryCount, 0, 3, DEFAULT_IMPORT_SETTINGS.retryCount),
  }
}

function readSettings() {
  try {
    return normalizeImportSettings(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'))
  } catch {
    return DEFAULT_IMPORT_SETTINGS
  }
}

function persist(settings: ImportSettings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
}

export const useSettingsStore = create<SettingsStore>((set) => ({
  importSettings: readSettings(),
  updateImportSettings: (patch) => set((state) => {
    const importSettings = normalizeImportSettings({ ...state.importSettings, ...patch })
    persist(importSettings)
    return { importSettings }
  }),
  resetImportSettings: () => set(() => {
    persist(DEFAULT_IMPORT_SETTINGS)
    return { importSettings: DEFAULT_IMPORT_SETTINGS }
  }),
}))

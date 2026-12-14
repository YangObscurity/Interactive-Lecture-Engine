/**
 * i18n/loader.ts - lazy dynamic loaders for non-root core locales and Dashboard v3 dictionaries.
 * Deduplicates inflight dynamic imports per language and registers loaded messages into i18n/index.ts.
 */
import { DICTIONARIES, registerMessages, type LangCode } from './index.ts'

const loadedCore = new Set<LangCode>(['zh-CN'])
const inflightCore = new Map<LangCode, Promise<void>>()

const loadedDashboard = new Set<LangCode>()
const inflightDashboard = new Map<LangCode, Promise<void>>()

const CORE_LOADERS: Partial<Record<LangCode, () => Promise<Record<string, string>>>> = {
  en: () => import('./en.ts').then((mod) => mod.en),
}

const DASHBOARD_LOADERS: Partial<Record<LangCode, () => Promise<Record<string, string>>>> = {
  'zh-CN': () => import('./dashboard.zh-CN.ts').then((mod) => mod.dashboardZhCN),
  en: () => import('./dashboard.en.ts').then((mod) => mod.dashboardEn),
}

function hasRegisteredDashboardKeys(lang: LangCode): boolean {
  if (loadedDashboard.has(lang)) return true
  const dict = DICTIONARIES[lang]
  return Boolean(dict && Object.keys(dict).some((k) => k.startsWith('dsh.')))
}

/**
 * Whether Dashboard v3 (`dsh.*`) messages are available for `lang` or via the `zh-CN` root fallback.
 */
export function isDashboardLocaleLoaded(lang?: LangCode): boolean {
  if (lang) {
    return hasRegisteredDashboardKeys(lang) || hasRegisteredDashboardKeys('zh-CN')
  }
  return hasRegisteredDashboardKeys('zh-CN') || hasRegisteredDashboardKeys('en')
}

/**
 * Ensure the core UI dictionary for `lang` is loaded and registered.
 * `zh-CN` is bundled synchronously as the root fallback, so it resolves immediately.
 */
export function ensureLocaleLoaded(lang: LangCode): Promise<void> {
  if (lang === 'zh-CN' || loadedCore.has(lang)) return Promise.resolve()
  const loadDict = CORE_LOADERS[lang]
  if (!loadDict) return Promise.resolve()
  const inflight = inflightCore.get(lang)
  if (inflight) return inflight

  const task = loadDict()
    .then((dict) => {
      registerMessages(lang, dict)
      loadedCore.add(lang)
    })
    .finally(() => {
      inflightCore.delete(lang)
    })
  inflightCore.set(lang, task)
  return task
}

/**
 * Ensure Dashboard v3 (`dsh.*`) messages for `lang` are loaded and registered.
 * Deduplicates inflight imports per language; falls back to `zh-CN` when a non-root chunk fails.
 */
export function ensureDashboardLocaleLoaded(lang: LangCode): Promise<void> {
  if (hasRegisteredDashboardKeys(lang)) {
    loadedDashboard.add(lang)
    return Promise.resolve()
  }
  const loadDict = DASHBOARD_LOADERS[lang]
  if (!loadDict) {
    return lang === 'zh-CN' ? Promise.resolve() : ensureDashboardLocaleLoaded('zh-CN')
  }
  const inflight = inflightDashboard.get(lang)
  if (inflight) return inflight

  const task = loadDict()
    .then((dict) => {
      registerMessages(lang, dict)
      loadedDashboard.add(lang)
    })
    .catch((err) => {
      if (lang !== 'zh-CN') {
        return ensureDashboardLocaleLoaded('zh-CN')
      }
      throw err
    })
    .finally(() => {
      inflightDashboard.delete(lang)
    })
  inflightDashboard.set(lang, task)
  return task
}

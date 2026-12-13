/**
 * i18n/loader.ts - lazy dynamic loaders for non-root core locales and Dashboard v3 dictionaries.
 * Deduplicates inflight dynamic imports per language and registers loaded messages into i18n/index.ts.
 */
import { registerMessages, type LangCode } from './index.ts'

const loadedCore = new Set<LangCode>(['zh-CN'])
const inflightCore = new Map<LangCode, Promise<void>>()

const loadedDashboard = new Set<LangCode>()
const inflightDashboard = new Map<LangCode, Promise<void>>()

/**
 * Ensure the core UI dictionary for `lang` is loaded and registered.
 * `zh-CN` is bundled synchronously as the root fallback, so it resolves immediately.
 */
export function ensureLocaleLoaded(lang: LangCode): Promise<void> {
  if (lang === 'zh-CN' || loadedCore.has(lang)) return Promise.resolve()
  const inflight = inflightCore.get(lang)
  if (inflight) return inflight

  const task = import('./en.ts')
    .then((mod) => {
      registerMessages('en', mod.en)
      loadedCore.add('en')
    })
    .finally(() => {
      inflightCore.delete(lang)
    })
  inflightCore.set(lang, task)
  return task
}

/**
 * Ensure Dashboard v3 (`dsh.*`) messages for `lang` are loaded and registered.
 * Deduplicates inflight imports per language.
 */
export function ensureDashboardLocaleLoaded(lang: LangCode): Promise<void> {
  if (loadedDashboard.has(lang)) return Promise.resolve()
  const inflight = inflightDashboard.get(lang)
  if (inflight) return inflight

  const task = (
    lang === 'en'
      ? import('./dashboard.en.ts').then((mod) => {
          registerMessages('en', mod.dashboardEn)
        })
      : import('./dashboard.zh-CN.ts').then((mod) => {
          registerMessages('zh-CN', mod.dashboardZhCN)
        })
  )
    .then(() => {
      loadedDashboard.add(lang)
    })
    .finally(() => {
      inflightDashboard.delete(lang)
    })
  inflightDashboard.set(lang, task)
  return task
}

import { dashboardEn } from './dashboard.en.ts'
import { dashboardZhCN } from './dashboard.zh-CN.ts'
import { en } from './en.ts'
import type { LangCode } from './langs.ts'

/**
 * Synchronous dictionary registration for Node scripts, Vitest, and VitePress SSR.
 * In Vite client builds, `config.mts` swaps this module for `./syncInit.client.ts`
 * so `en.ts`, `dashboard.zh-CN.ts`, and `dashboard.en.ts` have zero static import edges
 * in `theme.*.js` and split cleanly into lazy chunks via `i18n/loader.ts`.
 */
export function registerSyncDictionaries(
  register: (lang: LangCode, partial: Partial<Record<string, string>>) => void,
): void {
  register('zh-CN', dashboardZhCN)
  register('en', en)
  register('en', dashboardEn)
}

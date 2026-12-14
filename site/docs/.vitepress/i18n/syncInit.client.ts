import type { LangCode } from './langs.ts'

/** Client-build no-op: non-root and dashboard dictionaries load on demand via `i18n/loader.ts`. */
export function registerSyncDictionaries(
  register: (lang: LangCode, partial: Partial<Record<string, string>>) => void,
): void {
  void register
}

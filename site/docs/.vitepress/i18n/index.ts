/**
 * i18n/index.ts - message dictionaries, `translate`, language helpers (plan_v2_p2d_i18n.md 3.2 / 3.3).
 *
 * Layers:
 *   zh-CN.ts             core key source of truth (`as const`)
 *   en.ts                `CoreMessages` (`Record<CoreMessageKey, string>`), lazy on client
 *   dashboard.zh-CN.ts   dashboard `dsh.*` key source of truth (`as const`), lazy on client
 *   dashboard.en.ts      `DashboardMessages` (`Record<DashboardMessageKey, string>`), lazy on client
 *   loader.ts            on-demand dynamic loaders (`ensureLocaleLoaded`, `ensureDashboardLocaleLoaded`)
 *   index.ts             translate / registerMessages / currentLang / pickLocalized
 *   useT.ts              Vue composable bound to `useData().lang` and reactive `dictVersion`
 *
 * RESERVED PREFIX `theme.`: theme vocabulary (labels that change with the active theme pack) will live
 * under `theme.*` once the first consumer (P4 map skins) lands. Do not add `theme.*` keys before that:
 * loading/validating per-theme strings also has an SSR vs client hydration problem that is solved
 * together with the first real user (plan section 2).
 */
import { ref } from 'vue'
import type { dashboardZhCN } from './dashboard.zh-CN.ts'
import { zhCN } from './zh-CN.ts'
import { DEFAULT_ROOT_LANG, isLangCode, LANG_CODES, localeKeyOf, type LangCode } from './langs.ts'
import { registerSyncDictionaries } from './syncInit.ts'

export { DEFAULT_ROOT_LANG, isLangCode, LANG_CODES, localeKeyOf }
export type { LangCode }

/** Core UI message keys (zh-CN is the source of truth). */
export type CoreMessageKey = keyof typeof zhCN
/** Dashboard v3 (`dsh.*`) message keys (dashboard.zh-CN is the source of truth). */
export type DashboardMessageKey = keyof typeof dashboardZhCN
/** Every message key across core UI and Dashboard v3. */
export type MessageKey = CoreMessageKey | DashboardMessageKey

/** Complete core dictionary (`en.ts` is typed with this). */
export type CoreMessages = Record<CoreMessageKey, string>
/** Complete dashboard dictionary (`dashboard.en.ts` is typed with this). */
export type DashboardMessages = Record<DashboardMessageKey, string>
/** Combined dictionary covering both core and dashboard keys. */
export type Messages = Record<MessageKey, string>
export type MessageParams = Record<string, string | number>
/** Site-owned overrides, supplied by the active content root rather than engine source files. */
export type SiteMessages = Partial<Record<LangCode, Partial<Messages>>>

let siteMessages: SiteMessages = {}

/** Replace the complete site overlay. Lazy built-in dictionaries never overwrite this layer. */
export function configureSiteMessages(messages: SiteMessages = {}): void {
  const next: SiteMessages = {}
  for (const lang of LANG_CODES) {
    const dictionary = messages[lang]
    if (!dictionary) continue
    const copy: Partial<Messages> = {}
    for (const [key, value] of Object.entries(dictionary)) {
      if (typeof value === 'string' && MESSAGE_KEY_RE.test(key)) copy[key as MessageKey] = value
    }
    if (Object.keys(copy).length) next[lang] = copy
  }
  if (JSON.stringify(next) === JSON.stringify(siteMessages)) return
  siteMessages = next
  dictVersion.value++
}

/** Reactive version counter incremented whenever `registerMessages` adds or updates keys. */
export const dictVersion = ref(0)

export const DICTIONARIES: Record<LangCode, Record<string, string>> = {
  'zh-CN': { ...zhCN },
  // Endonyms, language labels, and cross-locale LangHint strings used on zh-CN pages before `en.ts` lazy-loads
  en: {
    'lang.name': 'English',
    'lang.label.zhCN': 'Chinese',
    'lang.label.en': 'English',
    'langHint.available': 'This lecture is available in English.',
    'langHint.read': 'Read in English',
    'langHint.untranslated': 'This lecture has not been translated into {lang} yet. You are reading the {root} original.',
    'langHint.back': 'Back to the {lang} course page',
    'langHint.continue': 'Continue in {root}',
  },
}

/**
 * Register (merge) a partial message dictionary for `lang` at runtime and bump `dictVersion`
 * so active `useT()` consumers re-render.
 */
export function registerMessages(lang: LangCode, partial: Partial<Record<string, string>>): void {
  const target = DICTIONARIES[lang]
  let changed = false
  for (const [k, v] of Object.entries(partial)) {
    if (typeof v === 'string') {
      if (target[k] !== v) changed = true
      target[k] = v
    }
  }
  if (changed) dictVersion.value++
}

// Synchronous preload for SSR, Vitest, and plain Node scripts.
// In Vite client builds, `config.mts` redirects `./syncInit.ts` to `./syncInit.client.ts` (a no-op),
// eliminating static import edges so `en.ts` and `dashboard.*.ts` emit as lazy chunks via `i18n/loader.ts`.
registerSyncDictionaries(registerMessages)

/** Key shape enforced by the unit tests: flat, dotted, lower camelCase segments. */
export const MESSAGE_KEY_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/

// ---- root language (the language of `/`; WP-I2 passes it in from lecture.config.ts) ----------
let rootLang: LangCode = DEFAULT_ROOT_LANG

export function setRootLang(lang: LangCode): void {
  rootLang = lang
}

export function getRootLang(): LangCode {
  return rootLang
}

/** Map an arbitrary `lang` attribute (`en-US`, `zh`, ...) to a supported language, or null. */
export function normalizeLang(value: string | null | undefined): LangCode | null {
  if (!value) return null
  if (isLangCode(value)) return value
  const head = value.toLowerCase().split(/[-_]/)[0]
  if (head === 'en') return 'en'
  if (head === 'zh') return 'zh-CN'
  return null
}

/**
 * Language of the page being shown, for plain TS modules (charts, reading tools) that produce text
 * outside Vue. Browser: `document.documentElement.lang`; SSR / no DOM: the root language.
 * Call it at the moment the text is produced, never at import time.
 */
export function currentLang(): LangCode {
  if (typeof document !== 'undefined') {
    const l = normalizeLang(document.documentElement?.lang)
    if (l) return l
  }
  return rootLang
}

// ---- translate -------------------------------------------------------------------------------
const warned = new Set<string>()

function isDev(): boolean {
  return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV)
}

function warnOnce(lang: LangCode, key: string): void {
  if (!isDev()) return
  const id = `${lang}\u0000${key}`
  if (warned.has(id)) return
  warned.add(id)
  console.warn(`[i18n] missing message "${key}" for "${lang}"`)
}

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => {
    const v = params[name]
    return v === undefined ? whole : String(v)
  })
}

/**
 * Look a message up: requested language -> root language -> zh-CN, then substitute `{name}`
 * placeholders (a missing param leaves `{name}` as is). An unknown key returns the key itself.
 */
export function translate(lang: LangCode, key: MessageKey, params?: MessageParams, root: LangCode = rootLang): string {
  const chain: LangCode[] = [lang, root, 'zh-CN']
  for (const l of chain) {
    const hit = siteMessages[l]?.[key] ?? DICTIONARIES[l]?.[key]
    if (hit !== undefined) {
      if (l !== lang) warnOnce(lang, key)
      return interpolate(hit, params)
    }
  }
  warnOnce(lang, key)
  return interpolate(String(key), params)
}

/** Message key of the name of each language (in the language of the dictionary that is looked up). */
const LANG_LABEL_KEYS: Record<LangCode, MessageKey> = { 'zh-CN': 'lang.label.zhCN', en: 'lang.label.en' }

/** Name of `lang` written in `inLang` (en: "English" / "Chinese"; zh-CN: the Chinese words for them), for sentences. */
export function langLabel(inLang: LangCode, lang: LangCode): string {
  return translate(inLang, LANG_LABEL_KEYS[lang])
}

// ---- data fields (plan 3.3) --------------------------------------------------------------------
type Localizable = { i18n?: Partial<Record<LangCode, Partial<Record<string, unknown>>>> }

/**
 * Pick a text field of a data object (group meta, site meta, feature item) in `lang`:
 * `obj.i18n?.[lang]?.[field]` when non-empty, else the root-language `obj[field]` (else '').
 */
export function pickLocalized<F extends string>(
  obj: (Localizable & Partial<Record<F, string | undefined>>) | null | undefined,
  lang: LangCode,
  field: F,
): string {
  if (!obj) return ''
  const localized = obj.i18n?.[lang]?.[field]
  if (typeof localized === 'string' && localized.trim() !== '') return localized
  return obj[field] ?? ''
}

/**
 * Pick a string-array field (such as `GroupMeta.tags`) in `lang`:
 * Return a copy of the localized array when every entry is non-blank. Otherwise use the root-language array.
 */
export function pickLocalizedArray<F extends string>(
  obj: (Localizable & Partial<Record<F, readonly string[] | undefined>>) | null | undefined,
  lang: LangCode,
  field: F,
): string[] {
  if (!obj) return []
  const localized = obj.i18n?.[lang]?.[field]
  if (Array.isArray(localized) && localized.length > 0 && [...localized].every((s) => typeof s === 'string' && s.trim() !== '')) {
    return [...localized]
  }
  const fallback = obj[field]
  return Array.isArray(fallback) ? [...fallback] : []
}

/**
 * Like `pickLocalized` for the site texts, where an EMPTY localized value is intentional (the owner left the
 * English tagline blank on purpose): a present `i18n[lang][field]` string wins even when '', so an empty English
 * field never falls back to the Chinese one. A field that is absent still falls back to the root language.
 */
export function pickSiteText<F extends string>(
  obj: (Localizable & Partial<Record<F, string | undefined>>) | null | undefined,
  lang: LangCode,
  field: F,
): string {
  if (!obj) return ''
  const localized = obj.i18n?.[lang]?.[field]
  if (typeof localized === 'string') return localized
  return obj[field] ?? ''
}

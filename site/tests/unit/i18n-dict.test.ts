/**
 * i18n dictionaries (P2d WP-I1): zh-CN and en have the same keys and the same placeholders per key,
 * keys follow the naming rule, values are non-empty; translate() falls back requested -> root -> zh-CN
 * and interpolates `{name}`; pickLocalized() falls back to the root-language field; localeKeyOf().
 */
import { describe, expect, it, vi } from 'vitest'
import {
  DICTIONARIES,
  LANG_CODES,
  MESSAGE_KEY_RE,
  dictVersion,
  localeKeyOf,
  normalizeLang,
  pickLocalized,
  pickLocalizedArray,
  registerMessages,
  translate,
  type LangCode,
  type MessageKey,
} from '../../docs/.vitepress/i18n/index.ts'
import { ensureDashboardLocaleLoaded, ensureLocaleLoaded } from '../../docs/.vitepress/i18n/loader.ts'
import { dashboardEn } from '../../docs/.vitepress/i18n/dashboard.en.ts'
import { dashboardZhCN } from '../../docs/.vitepress/i18n/dashboard.zh-CN.ts'
import { en } from '../../docs/.vitepress/i18n/en.ts'
import { zhCN } from '../../docs/.vitepress/i18n/zh-CN.ts'

type Dict = Record<string, string>
const placeholders = (s: string): string[] => [...new Set([...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1] as string))].sort()
const zhKeys = Object.keys(zhCN).sort()

describe('dictionary parity', () => {
  it('registers every language code', () => {
    expect([...LANG_CODES]).toEqual(['zh-CN', 'en'])
    for (const l of LANG_CODES) expect(DICTIONARIES[l]).toBeDefined()
  })

  it('zh-CN and en have identical key sets', () => {
    expect(Object.keys(en).sort()).toEqual(zhKeys)
  })

  it('every key is flat, dotted, lower camelCase', () => {
    expect(zhKeys.filter((k) => !MESSAGE_KEY_RE.test(k))).toEqual([])
  })

  it('reserves the theme. prefix (no theme.* keys yet)', () => {
    expect(zhKeys.filter((k) => k.startsWith('theme.'))).toEqual([])
  })

  it('placeholder sets are identical per key', () => {
    const diff = zhKeys.filter((k) => placeholders((zhCN as Dict)[k] as string).join() !== placeholders((en as Dict)[k] as string).join())
    expect(diff).toEqual([])
  })

  it('no empty values', () => {
    for (const l of LANG_CODES) {
      const empty = Object.entries(DICTIONARIES[l]).filter(([, v]) => v.trim() === '')
      expect(empty, l).toEqual([])
    }
  })
})

describe('translate', () => {
  it('returns the requested language', () => {
    expect(translate('zh-CN', 'nav.home')).toBe('总览')
    expect(translate('en', 'nav.home')).toBe('Overview')
  })

  it('interpolates {name} and leaves a missing param as is', () => {
    expect(translate('zh-CN', 'home.startFrom', { id: 'G01', title: '示例课程' })).toBe('开始学习 G01 示例课程')
    expect(translate('en', 'group.cta.continue', { title: 'Lecture 1' })).toBe('Continue: Lecture 1')
    expect(translate('zh-CN', 'home.startFrom', { id: 'G01' })).toBe('开始学习 G01 {title}')
    expect(translate('zh-CN', 'lecture.fallbackTitle', { n: 3 })).toBe('第 3 讲')
  })

  it('falls back requested -> root -> zh-CN', () => {
    const key = 'nav.home' as MessageKey
    const enDict = DICTIONARIES.en as Dict
    const zhDict = DICTIONARIES['zh-CN'] as Dict
    const enOriginal = enDict[key] as string
    const zhOriginal = zhDict[key] as string
    try {
      delete enDict[key]
      // requested en and root en both lack the key -> zh-CN
      expect(translate('en', key, undefined, 'en')).toBe('总览')
      // requested en lacks it, root zh-CN has it
      zhDict[key] = 'ROOT'
      expect(translate('en', key, undefined, 'zh-CN')).toBe('ROOT')
    } finally {
      enDict[key] = enOriginal
      zhDict[key] = zhOriginal
    }
    expect(translate('en', key)).toBe('Overview')
  })

  it('returns the key itself for an unknown key', () => {
    expect(translate('en', 'no.such.key' as MessageKey)).toBe('no.such.key')
  })
})

describe('pickLocalized', () => {
  it('uses the localized field when non-empty', () => {
    expect(pickLocalized({ title: '示例课程', i18n: { en: { title: 'Example course' } } }, 'en', 'title')).toBe('Example course')
  })

  it('falls back to the root field when the language, field or value is missing/empty', () => {
    const group = { title: '示例课程', summary: '摘要', tagline: '一句话', i18n: { en: { title: 'T', tagline: '' } } }
    expect(pickLocalized(group, 'zh-CN', 'title')).toBe('示例课程')
    expect(pickLocalized(group, 'en', 'summary')).toBe('摘要')
    expect(pickLocalized(group, 'en', 'tagline')).toBe('一句话')
    expect(pickLocalized({ title: 'only root' }, 'en', 'title')).toBe('only root')
  })

  it('tolerates a missing object or field', () => {
    expect(pickLocalized(undefined, 'en', 'title')).toBe('')
    expect(pickLocalized({}, 'en', 'title')).toBe('')
  })

  it('falls back from a whitespace-only localized category', () => {
    expect(pickLocalized({ category: '基础', i18n: { en: { category: '   ' } } }, 'en', 'category')).toBe('基础')
  })
})

describe('pickLocalizedArray', () => {
  it('returns a copy of complete localized tags, with independent root fallback', () => {
    const group = { tags: ['电路'], i18n: { en: { tags: ['Circuits'] } } }
    const selected = pickLocalizedArray(group, 'en', 'tags')
    selected.push('Ohm')
    expect(group.i18n.en.tags).toEqual(['Circuits'])
    expect(pickLocalizedArray(group, 'zh-CN', 'tags')).toEqual(['电路'])
    for (const tags of [[], ['Circuits', ' '], [6], 'Circuits', new Array(1)]) {
      const fallback = pickLocalizedArray({ tags: group.tags, i18n: { en: { tags } } }, 'en', 'tags')
      expect(fallback).toEqual(['电路'])
      expect(fallback).not.toBe(group.tags)
    }
    expect(pickLocalizedArray({}, 'en', 'tags')).toEqual([])
  })
})

describe('language helpers', () => {
  it('localeKeyOf maps en->en and zh-CN->zh', () => {
    const cases: Array<[LangCode, string]> = [
      ['en', 'en'],
      ['zh-CN', 'zh'],
    ]
    for (const [lang, key] of cases) expect(localeKeyOf(lang)).toBe(key)
  })

  it('normalizeLang accepts exact codes and regional variants', () => {
    expect(normalizeLang('en')).toBe('en')
    expect(normalizeLang('en-US')).toBe('en')
    expect(normalizeLang('zh')).toBe('zh-CN')
    expect(normalizeLang('zh-CN')).toBe('zh-CN')
    expect(normalizeLang('fr')).toBeNull()
    expect(normalizeLang('')).toBeNull()
  })
})

describe('core vs dashboard dictionary split', () => {
  const dashKeys = Object.keys(dashboardZhCN).sort()

  it('dashboard.zh-CN and dashboard.en have identical key sets and dsh.* naming', () => {
    expect(Object.keys(dashboardEn).sort()).toEqual(dashKeys)
    expect(dashKeys.filter((k) => !MESSAGE_KEY_RE.test(k))).toEqual([])
    expect(dashKeys.filter((k) => !k.startsWith('dsh.'))).toEqual([])
  })

  it('dashboard placeholder sets are identical per key and values are non-empty', () => {
    const diff = dashKeys.filter(
      (k) => placeholders((dashboardZhCN as Dict)[k] as string).join() !== placeholders((dashboardEn as Dict)[k] as string).join(),
    )
    expect(diff).toEqual([])
    for (const [label, dict] of [
      ['dashboard.zh-CN', dashboardZhCN],
      ['dashboard.en', dashboardEn],
    ] as const) {
      const empty = Object.entries(dict).filter(([, v]) => v.trim() === '')
      expect(empty, label).toEqual([])
    }
  })

  it('core and dashboard dictionaries have zero key overlap', () => {
    const coreSet = new Set(zhKeys)
    expect(dashKeys.filter((k) => coreSet.has(k))).toEqual([])
    expect(zhKeys.filter((k) => k.startsWith('dsh.'))).toEqual([])
  })
})

describe('registerMessages and lazy loaders', () => {
  it('registerMessages merges keys, bumps dictVersion on change, and updates translate()', () => {
    const enDict = DICTIONARIES.en as Dict
    const prev = enDict['nav.home']
    const v0 = dictVersion.value
    try {
      registerMessages('en', { 'nav.home': 'Overview (custom)' })
      expect(dictVersion.value).toBe(v0 + 1)
      expect(translate('en', 'nav.home')).toBe('Overview (custom)')
      expect(translate('en', 'search.button')).toBe(en['search.button'])

      // Re-registering identical value does not bump dictVersion unnecessarily
      registerMessages('en', { 'nav.home': 'Overview (custom)' })
      expect(dictVersion.value).toBe(v0 + 1)
    } finally {
      registerMessages('en', { 'nav.home': prev })
    }
    expect(translate('en', 'nav.home')).toBe(prev)
  })

  it('ensureLocaleLoaded handles zh-CN no-op and deduplicates inflight en loads', async () => {
    await expect(ensureLocaleLoaded('zh-CN')).resolves.toBeUndefined()
    await expect(ensureLocaleLoaded('en')).resolves.toBeUndefined()

    vi.resetModules()
    try {
      const freshIndex = await import('../../docs/.vitepress/i18n/index.ts')
      const freshLoader = await import('../../docs/.vitepress/i18n/loader.ts')
      delete (freshIndex.DICTIONARIES.en as Dict)['nav.home']
      expect(freshIndex.translate('en', 'nav.home')).toBe('总览')

      const p1 = freshLoader.ensureLocaleLoaded('en')
      const p2 = freshLoader.ensureLocaleLoaded('en')
      expect(p1).toBe(p2)
      await p1
      expect(freshIndex.translate('en', 'nav.home')).toBe('Overview')
    } finally {
      vi.resetModules()
    }
  })

  it('ensureDashboardLocaleLoaded deduplicates inflight loads and registers dsh.* for zh-CN and en', async () => {
    await expect(ensureDashboardLocaleLoaded('zh-CN')).resolves.toBeUndefined()
    await expect(ensureDashboardLocaleLoaded('en')).resolves.toBeUndefined()

    vi.resetModules()
    try {
      const freshIndex = await import('../../docs/.vitepress/i18n/index.ts')
      const freshLoader = await import('../../docs/.vitepress/i18n/loader.ts')

      for (const l of ['zh-CN', 'en'] as const) {
        const d = freshIndex.DICTIONARIES[l] as Dict
        for (const k of Object.keys(d)) {
          if (k.startsWith('dsh.')) delete d[k]
        }
      }
      expect(freshLoader.isDashboardLocaleLoaded('zh-CN')).toBe(false)
      expect(freshLoader.isDashboardLocaleLoaded('en')).toBe(false)

      const zhP1 = freshLoader.ensureDashboardLocaleLoaded('zh-CN')
      const zhP2 = freshLoader.ensureDashboardLocaleLoaded('zh-CN')
      expect(zhP1).toBe(zhP2)
      await zhP1
      expect(freshLoader.isDashboardLocaleLoaded('zh-CN')).toBe(true)
      expect(freshLoader.isDashboardLocaleLoaded('en')).toBe(true)
      expect(freshIndex.translate('zh-CN', 'dsh.title')).toBe(dashboardZhCN['dsh.title'])

      const enP1 = freshLoader.ensureDashboardLocaleLoaded('en')
      const enP2 = freshLoader.ensureDashboardLocaleLoaded('en')
      expect(enP1).toBe(enP2)
      await enP1
      expect(freshIndex.translate('en', 'dsh.title')).toBe(dashboardEn['dsh.title'])
    } finally {
      vi.resetModules()
    }
  })
})

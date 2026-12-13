// @vitest-environment happy-dom
/**
 * Reader preferences (third override layer, P2b plumbing): the inline <head> script and the
 * runtime `applyPrefs` must produce identical <html> attributes for any stored value, including
 * garbage; storage failures never throw. Plus category → slot assignment.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { STORAGE_KEYS } from '../../docs/.vitepress/site.config.mts'
import { contrast } from '../../docs/.vitepress/theme/tokens/color'
import {
  SKIN_PALETTES,
  applyCustomTintToRoot,
  applyThemeLayerToRoot,
  clearCustomTintProps,
  computeCustomTint,
  validateThemeImportJson,
} from '../../docs/.vitepress/theme/tokens/customTint'
import {
  GROUP_DESC_ATTR,
  PREFS_STORAGE_KEY,
  applyPrefs,
  headScript,
  prefAttrs,
  readPrefs,
  sanitizePrefs,
  writePrefs,
  type ThemeRuntime,
} from '../../docs/.vitepress/theme/tokens/prefs'
import { assignCategorySlots, groupColor, groupSlots, UNCATEGORISED } from '../../docs/.vitepress/theme/tokens/categories'

const RT: ThemeRuntime = {
  defaultTheme: 'datasheet',
  themes: [
    { id: 'datasheet', label: '器件手册', tints: [] },
    { id: 'reader', label: '阅读', tints: ['sepia', 'green'] },
  ],
}
const ATTRS = ['data-lec-theme', 'data-lec-tint', 'data-lec-size', 'data-lec-font', 'data-lec-motion'] as const

function clearAttrs() {
  for (const a of ATTRS) document.documentElement.removeAttribute(a)
}
function snapshot() {
  return Object.fromEntries(ATTRS.map((a) => [a, document.documentElement.getAttribute(a)]))
}
function runHeadScript() {
  clearAttrs()
  new Function(headScript(RT))()
  return snapshot()
}
function runApply() {
  clearAttrs()
  applyPrefs(document.documentElement, readPrefs(), RT)
  return snapshot()
}

afterEach(() => {
  localStorage.clear()
  clearAttrs()
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute(GROUP_DESC_ATTR)
})

describe('reader prefs: head script ≡ applyPrefs', () => {
  const cases: Array<[string, string | null]> = [
    ['nothing stored', null],
    ['reader + sepia + 18 + serif', JSON.stringify({ theme: 'reader', tint: 'sepia', fontSize: 18, bodyFont: 'serif' })],
    ['datasheet ignores reader tint', JSON.stringify({ theme: 'datasheet', tint: 'sepia' })],
    ['unknown theme → default', JSON.stringify({ theme: 'neon', tint: 'green' })],
    ['default size 17 → no attribute', JSON.stringify({ theme: 'reader', fontSize: 17 })],
    ['size not in whitelist', JSON.stringify({ fontSize: 19 })],
    ['size as string', JSON.stringify({ fontSize: '18' })],
    ['dark tint is VP appearance, not an attribute', JSON.stringify({ theme: 'reader', tint: 'dark' })],
    ['bad font', JSON.stringify({ bodyFont: 'comic' })],
    ['reduced motion enabled', JSON.stringify({ theme: 'reader', reducedMotion: true })],
    ['reduced motion false ignored', JSON.stringify({ theme: 'reader', reducedMotion: false })],
    ['reduced motion string ignored', JSON.stringify({ reducedMotion: 'reduced' })],
    ['injection attempt', JSON.stringify({ theme: 'reader"><script>', tint: 'x" onload="y', bodyFont: 'sans' })],
    ['__proto__ theme', JSON.stringify({ theme: '__proto__' })],
    ['not JSON', '{oops'],
    ['JSON null', 'null'],
    ['JSON number', '42'],
  ]
  it.each(cases)('%s', (_name, raw) => {
    if (raw !== null) localStorage.setItem(PREFS_STORAGE_KEY, raw)
    const fromHead = runHeadScript()
    const fromApply = runApply()
    expect(fromHead).toEqual(fromApply)
    expect(fromHead['data-lec-theme']).toMatch(/^(datasheet|reader)$/)
  })

  it('expected attributes for a full reader preference', () => {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader', tint: 'green', fontSize: 20, bodyFont: 'sans', reducedMotion: true }))
    expect(runHeadScript()).toEqual({
      'data-lec-theme': 'reader',
      'data-lec-tint': 'green',
      'data-lec-size': '20',
      'data-lec-font': 'sans',
      'data-lec-motion': 'reduced',
    })
  })

  it('storage that throws still yields the default theme', () => {
    const orig = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new Error('denied') } })
    try {
      expect(runHeadScript()).toEqual({
        'data-lec-theme': 'datasheet',
        'data-lec-tint': null,
        'data-lec-size': null,
        'data-lec-font': null,
        'data-lec-motion': null,
      })
      expect(readPrefs()).toEqual({})
      expect(() => writePrefs({ theme: 'reader' })).not.toThrow()
    } finally {
      if (orig) Object.defineProperty(window, 'localStorage', orig)
    }
  })

  it('the head script embeds only whitelisted literals', () => {
    const src = headScript(RT)
    expect(src).toContain('"datasheet"')
    expect(src).toContain('[16,18,20]')
    expect(src).not.toMatch(/innerHTML|eval\(|document\.write/)
  })
})

describe('reader prefs: storage', () => {
  it('writePrefs merges, sanitises and removes undefined fields', () => {
    writePrefs({ theme: 'reader', fontSize: 18 })
    writePrefs({ tint: 'sepia', fontSize: 99 })
    expect(readPrefs()).toEqual({ theme: 'reader', tint: 'sepia' })
    writePrefs({ theme: undefined, tint: undefined })
    expect(localStorage.getItem(PREFS_STORAGE_KEY)).toBeNull()
  })
  it('sanitizePrefs drops malformed fields', () => {
    expect(sanitizePrefs({ theme: 'Reader', tint: 3, fontSize: 16, bodyFont: 'serif', extra: 1 })).toEqual({ fontSize: 16, bodyFont: 'serif' })
    expect(sanitizePrefs('x')).toEqual({})
  })
  it('prefAttrs falls back to the default theme', () => {
    expect(prefAttrs({ theme: 'nope' }, RT)['data-lec-theme']).toBe('datasheet')
  })
})

describe('category slots', () => {
  it('assigns slots by first appearance, wrapping after slotCount', () => {
    const groups = [
      { id: 'G01', category: '硬件与固件' },
      { id: 'G02', category: '编程语言' },
      { id: 'G03', category: '硬件与固件' },
      { id: 'G04', category: '网络与云' },
      { id: 'XR', category: '拓展' },
    ]
    expect([...groupSlots(groups)]).toEqual([['G01', 1], ['G02', 2], ['G03', 1], ['G04', 3], ['XR', 4]])
    expect([...assignCategorySlots(groups, 3).values()]).toEqual([1, 2, 3, 1])
  })
  it('groups without a category share one bucket that takes the next free slot', () => {
    const slots = groupSlots([{ id: 'A', category: 'x' }, { id: 'B' }, { id: 'C', category: '  ' }, { id: 'D', category: 'y' }])
    expect([...slots]).toEqual([['A', 1], ['B', 2], ['C', 2], ['D', 3]])
    expect(assignCategorySlots([{ id: 'B' }]).get(UNCATEGORISED)).toBe(1)
  })
  it('is order-sensitive and deterministic', () => {
    const a = [{ id: '1', category: 'p' }, { id: '2', category: 'q' }]
    expect(groupSlots(a).get('2')).toBe(2)
    expect(groupSlots([...a].reverse()).get('2')).toBe(1)
  })
  it('rejects a bad slot count; accent overrides the slot colour', () => {
    expect(() => assignCategorySlots([], 0)).toThrow(RangeError)
    expect(groupColor(3)).toBe('var(--lec-cat-3)')
    expect(groupColor(3, '#3B82F6')).toBe('#3B82F6')
  })
})

describe('headScript: first-paint custom tint, theme layer & group-desc default (D-10)', () => {
  it('applies custom tint before first paint for reader only, ignores bad contrast, and applies group-desc + safe theme layer tokens', () => {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
    localStorage.setItem(STORAGE_KEYS.readerCustomTint, JSON.stringify({ hue: 42, lightness: 95 }))
    localStorage.setItem(STORAGE_KEYS.groupDesc, '0')
    localStorage.setItem(
      STORAGE_KEYS.readerThemeLayer,
      JSON.stringify({
        modes: {
          light: {
            accent: '#2155C4',
            danger: 'red;position:fixed',
          },
        },
      }),
    )

    new Function(headScript(RT))()

    const expected = computeCustomTint(42, 95)
    expect(document.documentElement.getAttribute(GROUP_DESC_ATTR)).toBe('closed')
    expect(document.documentElement.style.getPropertyValue('--lec-bg')).toBe(expected.bgHex)
    expect(document.documentElement.style.getPropertyValue('--lec-danger')).toBe('')

    // Switching to datasheet prevents reader custom tint from painting
    document.documentElement.removeAttribute('style')
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'datasheet' }))
    localStorage.setItem(STORAGE_KEYS.groupDesc, '1')
    new Function(headScript(RT))()
    expect(document.documentElement.getAttribute(GROUP_DESC_ATTR)).toBe('open')
    expect(document.documentElement.style.getPropertyValue('--lec-bg')).toBe('')
  })

  it('paints exactly the tokens computeCustomTint() computes, for light and dark lightness', () => {
    for (const [hue, lightness] of [[42, 95], [210, 12], [0, 70], [300, 30]] as const) {
      document.documentElement.removeAttribute('style')
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
      localStorage.setItem(STORAGE_KEYS.readerCustomTint, JSON.stringify({ hue, lightness }))
      new Function(headScript(RT))()
      const expected = computeCustomTint(hue, lightness)
      for (const [prop, val] of Object.entries(expected.tokens)) {
        const got = document.documentElement.style.getPropertyValue(prop)
        if (expected.pass) expect(got.toUpperCase(), `${prop} @${hue}/${lightness}`).toBe(val.toUpperCase())
        else expect(got, `${prop} @${hue}/${lightness}`).toBe('')
      }
    }
  })

  it('respects explicit light override when defaultTint is sepia and keeps headScript in sync with prefAttrs', () => {
    const rtWithSepia: ThemeRuntime = { ...RT, defaultTheme: 'reader', defaultTint: 'sepia', defaultBase: 'sepia' }
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader', tint: 'light' }))
    clearAttrs()
    new Function(headScript(rtWithSepia))()
    expect(snapshot()['data-lec-tint']).toBeNull()
    expect(prefAttrs(readPrefs(), rtWithSepia)['data-lec-tint']).toBeNull()

    // datasheet with defaultTint still omits tint in both headScript and prefAttrs
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'datasheet' }))
    clearAttrs()
    new Function(headScript(rtWithSepia))()
    expect(snapshot()['data-lec-tint']).toBeNull()
    expect(prefAttrs(readPrefs(), rtWithSepia)['data-lec-tint']).toBeNull()

    // defaultBase dark sets html.dark when appearance is unset
    const rtDark: ThemeRuntime = { ...RT, defaultTheme: 'reader', defaultBase: 'dark' }
    document.documentElement.classList.remove('dark')
    localStorage.removeItem(PREFS_STORAGE_KEY)
    new Function(headScript(rtDark))()
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    document.documentElement.classList.remove('dark')
  })
})

describe('cross-theme button & badge contrast guards', () => {
  it('every skin/mode in SKIN_PALETTES satisfies >= 4.5:1 on accent and danger', () => {
    for (const [skin, modes] of Object.entries(SKIN_PALETTES)) {
      for (const [mode, p] of Object.entries(modes)) {
        expect(contrast(p['on-accent'], p.accent), `${skin}.${mode} on-accent vs accent`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(p['on-accent'], p.danger), `${skin}.${mode} on-accent vs danger`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('sweeps custom tint (hue 0..330 step 30 × lightness 8..97 step 5) for contrast and headScript parity', () => {
    let passCount = 0
    for (let hue = 0; hue <= 330; hue += 30) {
      for (let lightness = 8; lightness <= 97; lightness += 5) {
        const res = computeCustomTint(hue, lightness)
        if (!res.pass) continue
        passCount += 1
        const onAccent = res.tokens['--lec-on-accent'] ?? ''
        const accent = res.tokens['--lec-accent'] ?? ''
        const danger = res.tokens['--lec-danger'] ?? '#C4302B'
        const chip = res.tokens['--lec-chip'] ?? '#1F2328'
        const chipText = res.tokens['--lec-chip-text'] ?? '#FFFFFF'
        expect(onAccent).toBeTruthy()
        expect(accent).toBeTruthy()
        expect(contrast(res.textHex, res.bgHex), `text vs bg @${hue}/${lightness}`).toBeGreaterThanOrEqual(7.0)
        expect(contrast(res.textHex, res.surfaceHex), `text vs surface @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(res.mutedHex, res.bgHex), `muted vs bg @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(res.mutedHex, res.surfaceHex), `muted vs surface @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(res.accentHex, res.bgHex), `accent vs bg @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(res.accentHex, res.surfaceHex), `accent vs surface @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(onAccent, accent), `accent @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(onAccent, danger), `danger @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(chipText, chip), `chip @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        if (res.dark) {
          const warning = res.tokens['--lec-warning'] ?? ''
          const doneText = res.tokens['--lec-done-text'] ?? ''
          expect(contrast(danger, res.bgHex), `danger vs bg @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(danger, res.surfaceHex), `danger vs surface @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(warning, res.bgHex), `warning vs bg @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(warning, res.surfaceHex), `warning vs surface @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(doneText, res.bgHex), `done-text vs bg @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(doneText, res.surfaceHex), `done-text vs surface @${hue}/${lightness}`).toBeGreaterThanOrEqual(4.5)
        }

        document.documentElement.removeAttribute('style')
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
        localStorage.setItem(STORAGE_KEYS.readerCustomTint, JSON.stringify({ hue, lightness }))
        new Function(headScript(RT))()
        for (const [prop, val] of Object.entries(res.tokens)) {
          expect(document.documentElement.style.getPropertyValue(prop).toUpperCase(), `${prop} @${hue}/${lightness}`).toBe(val.toUpperCase())
        }
        if (!res.dark) {
          for (const prop of ['--lec-danger', '--lec-warning', '--lec-done', '--lec-done-text', '--lec-chip', '--lec-chip-text', '--lec-chip-edge', '--lec-canvas']) {
            expect(document.documentElement.style.getPropertyValue(prop), `light omits ${prop} @${hue}/${lightness}`).toBe('')
          }
        }
      }
    }
    expect(passCount).toBeGreaterThan(50)
  })

  it('clearCustomTintProps and dark-to-light applyCustomTintToRoot remove all 8 dark-only custom tint properties', () => {
    const darkOnlyProps = [
      '--lec-danger',
      '--lec-warning',
      '--lec-done',
      '--lec-done-text',
      '--lec-chip',
      '--lec-chip-text',
      '--lec-chip-edge',
      '--lec-canvas',
    ] as const
    expect(applyCustomTintToRoot(document.documentElement, { hue: 220, lightness: 18 })).toBe(true)
    for (const prop of darkOnlyProps) {
      expect(document.documentElement.style.getPropertyValue(prop), `dark sets ${prop}`).not.toBe('')
    }

    // Switching directly from dark custom tint to light custom tint cleans up all dark-only props
    expect(applyCustomTintToRoot(document.documentElement, { hue: 42, lightness: 95 })).toBe(true)
    for (const prop of darkOnlyProps) {
      expect(document.documentElement.style.getPropertyValue(prop), `light switch clears ${prop}`).toBe('')
    }
    expect(document.documentElement.style.getPropertyValue('--lec-bg')).not.toBe('')

    // clearCustomTintProps removes all custom tint props including dark-only props
    expect(applyCustomTintToRoot(document.documentElement, { hue: 220, lightness: 18 })).toBe(true)
    clearCustomTintProps(document.documentElement)
    for (const prop of [...darkOnlyProps, '--lec-bg', '--lec-accent', '--lec-on-accent']) {
      expect(document.documentElement.style.getPropertyValue(prop), `clear removes ${prop}`).toBe('')
    }
  })

  it('validateThemeImportJson, applyThemeLayerToRoot, and headScript guard accent/on-accent, chip/chip-text, danger, and malformed hex', () => {
    // Low-contrast explicit pairs and single-sided low-contrast overrides are rejected by validateThemeImportJson
    expect(
      validateThemeImportJson(JSON.stringify({ modes: { light: { accent: '#FFFFFF', 'on-accent': '#FFFFFF' } } })).ok,
    ).toBe(false)
    expect(
      validateThemeImportJson(JSON.stringify({ modes: { light: { chip: '#F5F6F3', 'chip-text': '#FFFFFF' } } })).ok,
    ).toBe(false)
    expect(
      validateThemeImportJson(JSON.stringify({ modes: { light: { 'on-accent': '#111111' } } })).ok,
    ).toBe(false)
    // Light yellow accent on default white light bg fails bg contrast (and dark on-accent fails light danger)
    expect(
      validateThemeImportJson(JSON.stringify({ modes: { light: { accent: '#FFE066' } } })).ok,
    ).toBe(false)

    // Compliant dark mode yellow accent auto-derives #000000 and clears both dark bg and dark danger
    const darkYellow = validateThemeImportJson(JSON.stringify({ modes: { dark: { accent: '#FFE066' } } }))
    expect(darkYellow.ok).toBe(true)
    if (darkYellow.ok) {
      expect(darkYellow.layer.modes?.dark?.['on-accent']).toBe('#000000')
    }

    // Light chip yellow auto-derives #000000 chip-text
    const lightChip = validateThemeImportJson(JSON.stringify({ modes: { light: { chip: '#FFE066' } } }))
    expect(lightChip.ok).toBe(true)
    if (lightChip.ok) {
      expect(lightChip.layer.modes?.light?.['chip-text']).toBe('#000000')
    }

    // M1 regression: --lec-chip is independent of --lec-text (inverted text must not fool chip-text guard)
    expect(
      validateThemeImportJson(
        JSON.stringify({ modes: { dark: { bg: '#FFFFFF', text: '#111111', 'chip-text': '#FFFFFF' } } }),
      ).ok,
    ).toBe(false)
    expect(
      validateThemeImportJson(
        JSON.stringify({ modes: { dark: { bg: '#FFFFFF', text: '#111111', 'chip-text': '#000000' } } }),
      ).ok,
    ).toBe(true)

    // applyThemeLayerToRoot & headScript remediate low-contrast explicit pairs and omit bad single-sided overrides
    const runBoth = (layer: Record<string, unknown>, isDark = false) => {
      document.documentElement.removeAttribute('style')
      applyThemeLayerToRoot(document.documentElement, layer as { modes?: Record<string, Record<string, string>> }, isDark)
      const fromRuntime = {
        onAccent: document.documentElement.style.getPropertyValue('--lec-on-accent'),
        chipText: document.documentElement.style.getPropertyValue('--lec-chip-text'),
        accent: document.documentElement.style.getPropertyValue('--lec-accent'),
        danger: document.documentElement.style.getPropertyValue('--lec-danger'),
      }

      document.documentElement.removeAttribute('style')
      document.documentElement.classList.toggle('dark', isDark)
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
      localStorage.removeItem(STORAGE_KEYS.readerCustomTint)
      localStorage.setItem('vitepress-theme-appearance', isDark ? 'dark' : 'light')
      localStorage.setItem(STORAGE_KEYS.readerThemeLayer, JSON.stringify(layer))
      new Function(headScript(RT))()
      const fromHead = {
        onAccent: document.documentElement.style.getPropertyValue('--lec-on-accent'),
        chipText: document.documentElement.style.getPropertyValue('--lec-chip-text'),
        accent: document.documentElement.style.getPropertyValue('--lec-accent'),
        danger: document.documentElement.style.getPropertyValue('--lec-danger'),
      }
      document.documentElement.classList.remove('dark')
      expect(fromHead).toEqual(fromRuntime)
      return fromRuntime
    }

    // M1 runtime parity: dark mode with inverted text still guards chip-text against default dark chip (#E2E5E9)
    expect(
      runBoth({ modes: { dark: { bg: '#FFFFFF', text: '#111111', 'chip-text': '#FFFFFF' } } }, true).chipText,
    ).toBe('')
    expect(
      runBoth({ modes: { dark: { bg: '#FFFFFF', text: '#111111', 'chip-text': '#000000' } } }, true).chipText,
    ).toBe('#000000')

    // L1 runtime parity: dark white-on-white accent remediates to #000000 (passes dark danger #FF7B72),
    // while light white-on-white accent strips both --lec-accent & --lec-on-accent (would break light danger #C4302B)
    expect(runBoth({ modes: { dark: { accent: '#FFFFFF', 'on-accent': '#FFFFFF' } } }, true).onAccent).toBe('#000000')
    const lightWhiteAccent = runBoth({ modes: { light: { accent: '#FFFFFF', 'on-accent': '#FFFFFF' } } }, false)
    expect(lightWhiteAccent.accent).toBe('')
    expect(lightWhiteAccent.onAccent).toBe('')
    // Legacy light danger override that fails contrast against default light on-accent (#FFFFFF) is stripped
    expect(runBoth({ modes: { light: { danger: '#FF7B72' } } }, false).danger).toBe('')
    // M1 R3 regression: paired failing on-accent + danger without accent strips BOTH --lec-on-accent and --lec-danger
    const lightOnDanger = runBoth({ modes: { light: { 'on-accent': '#D8D8D8', danger: '#D8D8D8' } } }, false)
    expect(lightOnDanger.onAccent).toBe('')
    expect(lightOnDanger.danger).toBe('')
    const darkOnDanger = runBoth({ modes: { dark: { 'on-accent': '#3D3D3D', danger: '#505050' } } }, true)
    expect(darkOnDanger.onAccent).toBe('')
    expect(darkOnDanger.danger).toBe('')

    // Light chip + white chip-text remediated to #000000
    expect(runBoth({ modes: { light: { chip: '#F5F6F3', 'chip-text': '#FFFFFF' } } }).chipText).toBe('#000000')
    // Single-sided low-contrast on-accent omitted so skin default stays active
    expect(runBoth({ modes: { light: { 'on-accent': '#111111' } } }).onAccent).toBe('')
    // Compliant dark yellow accent auto-derives #000000
    expect(runBoth({ modes: { dark: { accent: '#FFE066' } } }, true).onAccent).toBe('#000000')
    // Light chip auto-derives #000000 chip-text
    expect(runBoth({ modes: { light: { chip: '#FFE066' } } }).chipText).toBe('#000000')
    // Malformed 5-digit hex and translucent 8-digit hex are ignored without corrupting --lec-on-accent
    const badHex = runBoth({ modes: { light: { accent: '#12345', 'on-accent': '#00000010' } } })
    expect(badHex.accent).toBe('')
    expect(badHex.onAccent).toBe('')

    // Coexistence: valid readerThemeLayer danger (#991B1B) + light readerCustomTint preserves --lec-danger on first paint & runtime
    document.documentElement.removeAttribute('style')
    document.documentElement.setAttribute('data-lec-theme', 'reader')
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
    localStorage.setItem('vitepress-theme-appearance', 'light')
    localStorage.setItem(STORAGE_KEYS.readerThemeLayer, JSON.stringify({ modes: { light: { danger: '#991B1B' } } }))
    localStorage.setItem(STORAGE_KEYS.readerCustomTint, JSON.stringify({ hue: 42, lightness: 95 }))
    new Function(headScript(RT))()
    expect(document.documentElement.style.getPropertyValue('--lec-danger').toUpperCase()).toBe('#991B1B')

    // Runtime order (clearCustomTintProps -> applyThemeLayerToRoot -> applyCustomTintToRoot preserveLayer) matches headScript
    clearCustomTintProps(document.documentElement)
    applyThemeLayerToRoot(document.documentElement, { modes: { light: { danger: '#991B1B' } } }, false)
    expect(applyCustomTintToRoot(document.documentElement, { hue: 42, lightness: 95 }, { preserveLayer: true })).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--lec-danger').toUpperCase()).toBe('#991B1B')

    // Dark custom tint overrides --lec-danger with dark-polarity danger, and switching back restores theme-layer danger
    expect(applyCustomTintToRoot(document.documentElement, { hue: 220, lightness: 18 }, { preserveLayer: true })).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--lec-danger').toUpperCase()).not.toBe('#991B1B')
    clearCustomTintProps(document.documentElement)
    applyThemeLayerToRoot(document.documentElement, { modes: { light: { danger: '#991B1B' } } }, false)
    expect(applyCustomTintToRoot(document.documentElement, { hue: 42, lightness: 95 }, { preserveLayer: true })).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--lec-danger').toUpperCase()).toBe('#991B1B')

    // Conflicting theme-layer danger (#FF0000: 4.00:1 vs custom tint's #FFFFFF on-accent) is stripped by both headScript & runtime
    const conflictingLayer = { modes: { light: { accent: '#767676', 'on-accent': '#000000', danger: '#FF0000' } } }
    document.documentElement.removeAttribute('style')
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
    localStorage.setItem('vitepress-theme-appearance', 'light')
    localStorage.setItem(STORAGE_KEYS.readerThemeLayer, JSON.stringify(conflictingLayer))
    localStorage.setItem(STORAGE_KEYS.readerCustomTint, JSON.stringify({ hue: 42, lightness: 95 }))
    new Function(headScript(RT))()
    expect(document.documentElement.style.getPropertyValue('--lec-danger')).toBe('')

    clearCustomTintProps(document.documentElement)
    document.documentElement.setAttribute('data-lec-theme', 'reader')
    applyThemeLayerToRoot(document.documentElement, conflictingLayer, false)
    expect(applyCustomTintToRoot(document.documentElement, { hue: 42, lightness: 95 }, { preserveLayer: true })).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--lec-danger')).toBe('')

    // Dark appearance skips custom tint in headScript (matches ReaderSettingsPanel's customCfg && !dark && themeId === 'reader')
    document.documentElement.removeAttribute('style')
    document.documentElement.classList.add('dark')
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'reader' }))
      localStorage.setItem(STORAGE_KEYS.readerCustomTint, JSON.stringify({ hue: 42, lightness: 95 }))
      localStorage.removeItem(STORAGE_KEYS.readerThemeLayer)
      new Function(headScript(RT))()
      expect(document.documentElement.style.getPropertyValue('--lec-bg')).toBe('')
    } finally {
      document.documentElement.classList.remove('dark')
    }

    // Skin-aware dark chip defaults: datasheet dark chip is #0A120E (dark), while reader dark chip is #E2E5E9 (light)
    const darkBlackChipText = JSON.stringify({ modes: { dark: { 'chip-text': '#000000' } } })
    expect(validateThemeImportJson(darkBlackChipText, 'datasheet').ok).toBe(false)
    expect(validateThemeImportJson(darkBlackChipText, 'reader').ok).toBe(true)

    const runDatasheetDark = (layer: Record<string, unknown>) => {
      document.documentElement.removeAttribute('style')
      document.documentElement.setAttribute('data-lec-theme', 'datasheet')
      applyThemeLayerToRoot(document.documentElement, layer as { modes?: Record<string, Record<string, string>> }, true)
      const fromRuntime = document.documentElement.style.getPropertyValue('--lec-chip-text')

      document.documentElement.removeAttribute('style')
      document.documentElement.classList.add('dark')
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: 'datasheet' }))
      localStorage.removeItem(STORAGE_KEYS.readerCustomTint)
      localStorage.setItem('vitepress-theme-appearance', 'dark')
      localStorage.setItem(STORAGE_KEYS.readerThemeLayer, JSON.stringify(layer))
      new Function(headScript(RT))()
      const fromHead = document.documentElement.style.getPropertyValue('--lec-chip-text')
      document.documentElement.classList.remove('dark')
      expect(fromHead).toBe(fromRuntime)
      return fromRuntime
    }
    expect(runDatasheetDark({ modes: { dark: { 'chip-text': '#000000' } } })).toBe('')
    expect(runDatasheetDark({ modes: { dark: { 'chip-text': '#FFFFFF' } } })).toBe('#FFFFFF')

    // Skin-aware light chip defaults: datasheet:light chip #1C2B3A vs #8A8A8A is 4.18:1 (<4.5), while reader:light chip #1F2328 vs #8A8A8A is 4.57:1 (>=4.5)
    const lightGrayChipText = JSON.stringify({ modes: { light: { 'chip-text': '#8A8A8A' } } })
    expect(validateThemeImportJson(lightGrayChipText, 'datasheet').ok).toBe(false)
    expect(validateThemeImportJson(lightGrayChipText, 'reader').ok).toBe(true)

    const runSkinLight = (skin: 'datasheet' | 'reader', layer: Record<string, unknown>) => {
      document.documentElement.removeAttribute('style')
      document.documentElement.setAttribute('data-lec-theme', skin)
      applyThemeLayerToRoot(document.documentElement, layer as { modes?: Record<string, Record<string, string>> }, false)
      const fromRuntime = document.documentElement.style.getPropertyValue('--lec-chip-text')

      document.documentElement.removeAttribute('style')
      document.documentElement.classList.remove('dark')
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ theme: skin }))
      localStorage.removeItem(STORAGE_KEYS.readerCustomTint)
      localStorage.setItem('vitepress-theme-appearance', 'light')
      localStorage.setItem(STORAGE_KEYS.readerThemeLayer, JSON.stringify(layer))
      new Function(headScript(RT))()
      const fromHead = document.documentElement.style.getPropertyValue('--lec-chip-text')
      expect(fromHead).toBe(fromRuntime)
      return fromRuntime
    }
    expect(runSkinLight('datasheet', { modes: { light: { 'chip-text': '#8A8A8A' } } })).toBe('')
    expect(runSkinLight('reader', { modes: { light: { 'chip-text': '#8A8A8A' } } })).toBe('#8A8A8A')

    // dashboardDevExtras custom bg/surface-only payload continues to pass
    const customBgOnly = validateThemeImportJson(
      JSON.stringify({ modes: { custom: { bg: '#EAF2E3', surface: '#EAF2E3' } } }),
    )
    expect(customBgOnly.ok).toBe(true)
  })
})

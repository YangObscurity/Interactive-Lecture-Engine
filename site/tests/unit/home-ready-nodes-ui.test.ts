// @vitest-environment happy-dom
/**
 * Adversarial Vue component & integration unit tests for HomeReadyNodes.vue and HomeBody.vue.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, ref } from 'vue'
import type { Component } from 'vue'
import { mount } from '@vue/test-utils'
import type { CurriculumData, CurriculumGroup, CurriculumLecture } from '../../docs/.vitepress/curriculum/data'
import type { ProgressStatus } from '../../docs/.vitepress/theme/progress/types'
import { CONTRACT_NAMES } from '../../docs/.vitepress/theme/tokens/contract'
import { zhCN } from '../../docs/.vitepress/i18n/zh-CN.ts'
import { en } from '../../docs/.vitepress/i18n/en.ts'

const vpLang = ref('zh-CN')
const vpLocaleIndex = ref('root')
const vpBase = ref('/')
const vpTheme = ref<Record<string, unknown>>({
  siteMeta: { name: 'Tutorial', text: 'Hero Title', tagline: 'Tagline' },
  groups: [],
  totals: { lectures: 0, charts: 0 },
  lectureHome: { map: 'atlas' },
})
const vpSite = computed(() => ({ base: vpBase.value }))

const mockProgressReady = ref(true)
const mockCurriculumLoaded = ref(true)
const mockStatuses = ref<Record<string, ProgressStatus>>({})
const mockCurriculumData = ref<CurriculumData | null>(null)
const mockRecentReads = ref<Array<{ path: string; title: string; group: string; pct: number; ts: number }>>([])
const withBaseSpy = vi.fn((p: string) => {
  const base = vpBase.value === '/' ? '' : vpBase.value.replace(/\/+$/, '')
  const clean = p.startsWith('/') ? p : `/${p}`
  return `${base}${clean}`
})

vi.mock('vitepress', () => ({
  useData: () => ({
    lang: vpLang,
    localeIndex: vpLocaleIndex,
    theme: vpTheme,
    site: vpSite,
  }),
  withBase: (p: string) => withBaseSpy(p),
}))

vi.mock('virtual:lecture-components', () => ({
  SLOT_DEFAULT_THEME: 'reader',
  SLOT_COMPONENTS: {},
  SLOT_STATIC: {},
}))

vi.mock('../../docs/.vitepress/theme/slots', () => ({
  LecSlot: {
    name: 'LecSlot',
    props: {
      name: { type: String, required: true },
    },
    template: '<div :data-lec-slot="name" />',
  },
}))

vi.mock('../../docs/.vitepress/theme/curriculum/curriculum.data.mts', () => ({
  data: { root: null },
}))

vi.mock('../../docs/.vitepress/theme/curriculum/useCurriculum', () => ({
  useCurriculum: () => ({
    data: computed(() => mockCurriculumData.value),
    loaded: mockCurriculumLoaded,
  }),
}))

vi.mock('../../docs/.vitepress/theme/progress/useProgress', () => ({
  useProgress: () => ({
    ready: mockProgressReady,
    statusOf: (id: string) => mockStatuses.value[id] ?? 'not_started',
    metaOf: () => ({}),
    completedAtOf: () => null,
    countCompleted: (ids: Iterable<string>) => {
      let n = 0
      for (const id of ids) if (mockStatuses.value[id] === 'completed') n++
      return n
    },
    set: vi.fn(),
    setMany: vi.fn(),
    syncState: ref('idle'),
    pending: ref(0),
    onRejected: () => () => undefined,
  }),
}))

vi.mock('../../docs/.vitepress/theme/access/useAccess', () => ({
  useAccess: () => ({
    ready: ref(true),
    readable: ref([]),
    version: ref(0),
    loadGraph: vi.fn(async () => []),
  }),
}))

vi.mock('../../docs/.vitepress/theme/reading/readingProgress', () => ({
  recentReads: () => mockRecentReads.value,
}))

vi.mock('../../docs/.vitepress/theme/core/bodyHydration', () => ({
  endBodyHydration: vi.fn(),
}))

vi.mock('../../docs/.vitepress/theme/core/homeMapMode', () => ({
  HOME_MAP_ATTR: 'data-home-map',
  HOME_MAP_MODES: ['atlas', 'graph'] as const,
  readStoredHomeMapMode: () => null,
}))

import HomeReadyNodes from '../../docs/.vitepress/theme/home/HomeReadyNodes.vue'

// Load legacy HomeBody.vue via Vite glob so vue-tsc (strict tsconfig.json) does not pull
// untouched legacy lines 196-201 (tracked in tsconfig.legacy.json) into strict checking.
const homeBodyMods = import.meta.glob<{ default: Component }>('../../docs/.vitepress/theme/HomeBody.vue', {
  eager: true,
})
const homeBodyMod = Object.values(homeBodyMods)[0]
if (!homeBodyMod) {
  throw new Error('Expected HomeBody.vue module from import.meta.glob')
}
const HomeBody = homeBodyMod.default

function lec(groupDir: string, n: number, overrides: Partial<CurriculumLecture> = {}): CurriculumLecture {
  const id = `${groupDir}-l${String(n).padStart(2, '0')}`
  return {
    id,
    n,
    title: `Lecture ${id}`,
    link: `/${groupDir}/L${String(n).padStart(2, '0')}`,
    ...overrides,
  }
}

function grp(id: string, lectures: CurriculumLecture[], overrides: Partial<CurriculumGroup> = {}): CurriculumGroup {
  const dir = overrides.dir ?? id.toLowerCase()
  return {
    id,
    dir,
    title: `${id} Group`,
    category: 'Foundations',
    catSlot: 2,
    lectures,
    phases: [],
    ...overrides,
  }
}

function makeCurriculum(groups: CurriculumGroup[], edges: Array<[string, string]>): CurriculumData {
  return {
    version: 1,
    locale: 'root',
    groups,
    edges,
    stats: {
      groups: groups.length,
      lectures: groups.reduce((acc, g) => acc + g.lectures.length, 0),
      edges: edges.length,
    },
  }
}

function mountReadyNodes(options: {
  curriculum?: CurriculumData | null
  progressReady?: boolean
  statusOf?: (id: string) => ProgressStatus
} = {}) {
  const statusFn = options.statusOf ?? ((id: string) => mockStatuses.value[id] ?? 'not_started')
  const wrapper = mount(HomeReadyNodes, {
    props: {
      curriculum: options.curriculum ?? null,
      progressReady: options.progressReady ?? true,
      statusOf: statusFn,
    },
  })
  return { wrapper }
}

describe('HomeReadyNodes.vue: SSR gating & temporary group exclusion', () => {
  beforeEach(() => {
    vpLang.value = 'zh-CN'
    vpLocaleIndex.value = 'root'
    vpBase.value = '/'
    mockProgressReady.value = true
    mockCurriculumLoaded.value = true
    mockStatuses.value = {}
    mockCurriculumData.value = null
    mockRecentReads.value = []
    withBaseSpy.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders nothing when progressReady is false or hasEligibleGraph is false, then mounts once ready', async () => {
    const data = makeCurriculum(
      [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })])],
      [['g01-l01', 'g01-l02']],
    )

    // 1) progressReady === false -> nothing renders
    const { wrapper } = mountReadyNodes({
      curriculum: data,
      progressReady: false,
    })
    expect(wrapper.find('[data-home-ready-nodes]').exists()).toBe(false)
    expect(wrapper.text()).toBe('')

    // 2) progressReady === true, curriculum === null -> nothing renders
    await wrapper.setProps({ progressReady: true, curriculum: null })
    expect(wrapper.find('[data-home-ready-nodes]').exists()).toBe(false)

    // 3) progressReady === true, no edges (hasEligibleGraph === false) -> nothing renders
    await wrapper.setProps({ curriculum: makeCurriculum([grp('G01', [lec('g01', 1, { diff: 1 })])], []) })
    expect(wrapper.find('[data-home-ready-nodes]').exists()).toBe(false)

    // 4) progressReady === true, eligible graph -> renders
    await wrapper.setProps({ curriculum: data })
    expect(wrapper.find('[data-home-ready-nodes]').exists()).toBe(true)
    expect(wrapper.findAll('[data-ready-lecture]').map((n) => n.attributes('data-ready-lecture'))).toEqual(['g01-l01'])
    wrapper.unmount()
  })

  it('never renders temp: true group lectures and never lets unread temp edges block non-temp lectures', () => {
    const tempOnly = makeCurriculum(
      [grp('TMP', [lec('tmp', 1, { diff: 1 }), lec('tmp', 2, { diff: 2 })], { temp: true })],
      [['tmp-l01', 'tmp-l02']],
    )
    const { wrapper: wTempOnly } = mountReadyNodes({ curriculum: tempOnly, progressReady: true })
    expect(wTempOnly.find('[data-home-ready-nodes]').exists()).toBe(false)
    wTempOnly.unmount()

    const mixed = makeCurriculum(
      [
        grp('G01', [lec('g01', 1, { diff: 2 }), lec('g01', 2, { diff: 3 })]),
        grp('SPI', [lec('spi', 1, { diff: 1 }), lec('spi', 2, { diff: 2 })], { temp: true }),
      ],
      [
        ['g01-l01', 'g01-l02'],
        ['spi-l01', 'g01-l01'], // stray edge from unread temp lecture must NOT block g01-l01
        ['spi-l01', 'spi-l02'],
      ],
    )
    const { wrapper } = mountReadyNodes({ curriculum: mixed, progressReady: true })
    expect(wrapper.find('[data-home-ready-nodes]').exists()).toBe(true)
    const cards = wrapper.findAll('[data-ready-lecture]')
    expect(cards.map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l01'])
    expect(wrapper.find('[data-ready-group="SPI"]').exists()).toBe(false)
    // g01-l01 should show noPre (not preDone(1)) because stray temp edge was stripped
    expect(cards[0]!.find('.hrn-card-pre').text()).toBe(zhCN['home.ready.noPre'])
    wrapper.unmount()
  })
})

describe('HomeReadyNodes.vue: difficulty filters and reactive auto-reset', () => {
  beforeEach(() => {
    vpLang.value = 'zh-CN'
    vpBase.value = '/'
    mockStatuses.value = {}
  })

  it('renders role="group" filter bar with disabled empty levels, conditional Unrated, and toggles bands', async () => {
    // Ready items: diff 1 (x1), diff 3 (x1), no unrated
    const withoutUnrated = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1 }),
          lec('g01', 2, { diff: 3, node: 'n-2' }),
          lec('g01', 3, { diff: 2 }), // blocked by g01-l01
        ]),
      ],
      [['g01-l01', 'g01-l03']],
    )
    const { wrapper } = mountReadyNodes({ curriculum: withoutUnrated, progressReady: true })

    const groupBar = wrapper.find('[role="group"]')
    expect(groupBar.exists()).toBe(true)
    expect(groupBar.attributes('aria-label')).toBe(zhCN['home.ready.filterLabel'])

    const btnAll = wrapper.find('[data-diff-filter="all"]')
    expect(btnAll.attributes('aria-pressed')).toBe('true')
    expect(btnAll.find('.hrn-filter-count').text()).toBe('2')

    for (const level of [1, 2, 3, 4, 5]) {
      const btn = wrapper.find(`[data-diff-filter="${level}"]`)
      expect(btn.exists()).toBe(true)
      expect(btn.attributes('aria-pressed')).toBe('false')
      const shouldDisable = level !== 1 && level !== 3
      expect((btn.element as HTMLButtonElement).disabled).toBe(shouldDisable)
    }
    expect(wrapper.find('[data-diff-filter="unrated"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['1', '3'])

    // Click level 3 -> narrows to band 3 and flips aria-pressed
    await wrapper.find('[data-diff-filter="3"]').trigger('click')
    expect(wrapper.find('[data-diff-filter="3"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-diff-filter="all"]').attributes('aria-pressed')).toBe('false')
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['3'])
    expect(wrapper.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l02'])

    // Click All -> restores bands 1 and 3
    await btnAll.trigger('click')
    expect(btnAll.attributes('aria-pressed')).toBe('true')
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['1', '3'])

    // Add unrated ready item -> Unrated button appears and filters to unrated band
    await wrapper.setProps({
      curriculum: makeCurriculum(
        [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { node: 'n-2' }), lec('g01', 3, { diff: 4 })])],
        [['g01-l01', 'g01-l03']],
      ),
    })
    const btnUnrated = wrapper.find('[data-diff-filter="unrated"]')
    expect(btnUnrated.exists()).toBe(true)
    expect(btnUnrated.find('.hrn-filter-count').text()).toBe('1')
    await btnUnrated.trigger('click')
    expect(btnUnrated.attributes('aria-pressed')).toBe('true')
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['unrated'])
    expect(wrapper.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l02'])
    wrapper.unmount()
  })

  it('auto-resets selectedDiff to all when filtered bucket drops to 0 items due to progress or curriculum change', async () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1 }),
          lec('g01', 2, { diff: 2, node: 'n-2' }),
          lec('g01', 3, { diff: 4 }),
        ]),
      ],
      [['g01-l01', 'g01-l03']],
    )
    const { wrapper } = mountReadyNodes({ curriculum: data, progressReady: true })

    // Select difficulty 2 (g01-l02)
    await wrapper.find('[data-diff-filter="2"]').trigger('click')
    expect(wrapper.find('[data-diff-filter="2"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l02'])

    // Mark g01-l02 completed -> bucket 2 now has 0 items, bucket 1 still has g01-l01
    mockStatuses.value = { 'g01-l02': 'completed' }
    await nextTick()

    expect(wrapper.find('[data-diff-filter="all"]').attributes('aria-pressed')).toBe('true')
    expect((wrapper.find('[data-diff-filter="2"]').element as HTMLButtonElement).disabled).toBe(true)
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['1'])
    expect(wrapper.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l01'])

    // Also test unrated bucket disappearing -> auto-resets to all, then completing g01-l01 unlocks diff 4
    mockStatuses.value = {}
    await wrapper.setProps({
      curriculum: makeCurriculum(
        [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { node: 'n-2' }), lec('g01', 3, { diff: 4 })])],
        [['g01-l01', 'g01-l03']],
      ),
    })
    await wrapper.find('[data-diff-filter="unrated"]').trigger('click')
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['unrated'])

    mockStatuses.value = { 'g01-l02': 'completed' }
    await nextTick()
    expect(wrapper.find('[data-diff-filter="all"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-diff-filter="unrated"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l01'])
    expect((wrapper.find('[data-diff-filter="4"]').element as HTMLButtonElement).disabled).toBe(true)

    // Completing g01-l01 unlocks g01-l03 (diff 4)
    mockStatuses.value = { 'g01-l01': 'completed', 'g01-l02': 'completed' }
    await nextTick()
    expect((wrapper.find('[data-diff-filter="4"]').element as HTMLButtonElement).disabled).toBe(false)
    expect(wrapper.findAll('[data-diff-band]').map((b) => b.attributes('data-diff-band'))).toEqual(['4'])
    expect(wrapper.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l03'])
    wrapper.unmount()
  })
})

describe('HomeReadyNodes.vue: clickable links, metadata, i18n, and empty states', () => {
  beforeEach(() => {
    vpLang.value = 'zh-CN'
    vpBase.value = '/'
    mockStatuses.value = {}
    withBaseSpy.mockClear()
  })

  it('renders native <a class="hrn-card"> with withBase(item.link), accent slot, prereq, unlocks, and minutes', async () => {
    vpBase.value = '/tutorial/'
    const data = makeCurriculum(
      [
        grp(
          'G05',
          [
            lec('g05', 1, { title: 'MOSFET Basics', link: '/g05/L01', diff: 1 }),
            lec('g05', 2, { title: 'Small-Signal Model', titleLang: 'en', link: '/g05/L02', diff: 2, min: 18, untranslated: true }),
            lec('g05', 3, { title: 'Op-Amp Stage', link: '/g05/L03', diff: 3 }),
            lec('g05', 4, { title: 'Feedback Loop', link: '/g05/L04', diff: 4 }),
          ],
          { catSlot: 6 },
        ),
        grp(
          'G06',
          [
            lec('g06', 1, { title: '波特图', link: '/g06/L01', diff: 3, min: 0, untranslated: true }),
            lec('g06', 2, { title: 'Nyquist', link: '/g06/L02', diff: 5 }),
          ],
          { catSlot: 3 },
        ),
      ],
      [
        ['g05-l01', 'g05-l02'],
        ['g05-l02', 'g05-l03'],
        ['g05-l02', 'g05-l04'],
        ['g06-l01', 'g06-l02'],
      ],
    )
    mockStatuses.value = { 'g05-l01': 'completed' }

    const { wrapper } = mountReadyNodes({ curriculum: data, progressReady: true })

    // Card 1: g05-l02 (preCount=1, postCount=2, min=18, diff=2, catSlot=6)
    const c1 = wrapper.find('[data-ready-lecture="g05-l02"]')
    expect(c1.exists()).toBe(true)
    expect(c1.element.tagName).toBe('A')
    expect(c1.classes()).toContain('hrn-card')
    expect(c1.attributes('href')).toBe('/tutorial/g05/L02')
    expect(withBaseSpy).toHaveBeenCalledWith('/g05/L02')
    expect(c1.attributes('data-ready-group')).toBe('G05')
    expect(c1.attributes('data-ready-diff')).toBe('2')
    expect(c1.attributes('style')).toContain('--c: var(--lec-cat-6)')
    expect(c1.attributes('aria-label')).toBeUndefined()
    expect(c1.find('.hrn-card-title').text()).toBe('Small-Signal Model')
    expect(c1.find('.hrn-card-title').attributes('lang')).toBe('en')
    expect(c1.find('.hrn-card-code').text()).toBe('G05 · L02')
    expect(c1.find('.hrn-card-min').text()).toBe(zhCN['home.ready.minutes'].replace('{n}', '18'))
    expect(c1.find('.hrn-card-pre').text()).toBe(zhCN['home.ready.preDone'].replace('{n}', '1'))
    expect(c1.find('.hrn-card-post').text()).toBe(zhCN['home.ready.unlocks'].replace('{n}', '2'))

    // Card 2: g06-l01 (preCount=0, postCount=1, min=0 omitted, diff=3, catSlot=3, untranslated)
    const c2 = wrapper.find('[data-ready-lecture="g06-l01"]')
    expect(c2.attributes('href')).toBe('/tutorial/g06/L01')
    expect(c2.attributes('style')).toContain('--c: var(--lec-cat-3)')
    expect(c2.find('.hrn-card-title').attributes('lang')).toBe('zh-CN')
    expect(c2.find('.hrn-card-min').exists()).toBe(false)
    expect(c2.find('.hrn-card-pre').text()).toBe(zhCN['home.ready.noPre'])
    expect(c2.find('.hrn-card-post').text()).toBe(zhCN['home.ready.unlocks'].replace('{n}', '1'))

    // Switch language to English and verify localization
    vpLang.value = 'en'
    await nextTick()
    expect(wrapper.find('.hb-h2').text()).toBe(en['home.ready.title'])
    expect(c2.find('.hrn-card-pre').text()).toBe(en['home.ready.noPre'])
    expect(c1.find('.hrn-card-min').text()).toBe(en['home.ready.minutes'].replace('{n}', '18'))
    expect(c1.attributes('aria-label')).toBeUndefined()
    expect(c1.attributes('title')).toBe(en['group.badge.original'].replace('{root}', en['lang.label.zhCN']))
    wrapper.unmount()
  })

  it('omits unlocks when postCount === 0 and distinguishes emptyAllDone vs emptyNone', async () => {
    const data = makeCurriculum(
      [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })])],
      [['g01-l01', 'g01-l02']],
    )
    // g01-l01 is in_progress, g01-l02 is unread but blocked -> emptyNone
    mockStatuses.value = { 'g01-l01': 'in_progress' }
    const { wrapper } = mountReadyNodes({ curriculum: data, progressReady: true })

    expect(wrapper.find('[role="group"]').exists()).toBe(false)
    const emptyBlocked = wrapper.find('[data-ready-empty]')
    expect(emptyBlocked.exists()).toBe(true)
    expect(emptyBlocked.attributes('data-ready-empty')).toBe('none')
    expect(emptyBlocked.text()).toBe(zhCN['home.ready.emptyNone'])
    expect(wrapper.find('.hb-section-subtitle').text()).toBe(zhCN['home.ready.subtitleEmpty'])

    // g01-l01 completed -> g01-l02 ready with postCount === 0 (unlocks hidden)
    mockStatuses.value = { 'g01-l01': 'completed' }
    await nextTick()
    const card2 = wrapper.find('[data-ready-lecture="g01-l02"]')
    expect(card2.exists()).toBe(true)
    expect(card2.find('.hrn-card-post').exists()).toBe(false)

    // All eligible completed/in_progress -> emptyAllDone
    mockStatuses.value = { 'g01-l01': 'completed', 'g01-l02': 'in_progress' }
    await nextTick()
    const emptyDone = wrapper.find('[data-ready-empty]')
    expect(emptyDone.exists()).toBe(true)
    expect(emptyDone.attributes('data-ready-empty')).toBe('all-done')
    expect(emptyDone.text()).toBe(zhCN['home.ready.emptyAllDone'])
    wrapper.unmount()
  })

  it('caps each difficulty band at 6 cards initially and expands/collapses via the dashed divider toggle', async () => {
    const lecs1 = Array.from({ length: 8 }, (_, idx) => lec('g01', idx + 1, { diff: 1, node: `G01-N${idx + 1}` }))
    const lecs2 = Array.from({ length: 6 }, (_, idx) => lec('g02', idx + 1, { diff: 2, node: `G02-N${idx + 1}` }))
    const data = makeCurriculum(
      [grp('G01', lecs1), grp('G02', lecs2), grp('G03', [lec('g03', 99, { diff: 3, node: 'G03-N99' })])],
      [
        ['g01-l01', 'g03-l99'],
        ['g02-l01', 'g03-l99'],
      ],
    )

    const { wrapper } = mountReadyNodes({ curriculum: data, progressReady: true })

    // Band 1 has 8 items -> capped at 6 initially, dashed expand divider shown with remaining count 2
    const band1 = wrapper.find('[data-diff-band="1"]')
    expect(band1.findAll('.hrn-card')).toHaveLength(6)
    expect(band1.find('.hrn-band-count').text()).toBe(zhCN['home.ready.bandCount'].replace('{n}', '8'))
    const expandBtn = band1.find('[data-diff-expand="1"]')
    expect(expandBtn.exists()).toBe(true)
    expect(expandBtn.attributes('aria-expanded')).toBe('false')
    expect(expandBtn.text()).toContain(zhCN['home.ready.expandMore'].replace('{n}', '2'))

    // Band 2 has exactly 6 items -> all 6 shown, no expand divider
    const band2 = wrapper.find('[data-diff-band="2"]')
    expect(band2.findAll('.hrn-card')).toHaveLength(6)
    expect(band2.find('[data-diff-expand="2"]').exists()).toBe(false)

    // Click expand -> all 8 items shown, button switches to collapse state
    await expandBtn.trigger('click')
    expect(band1.findAll('.hrn-card')).toHaveLength(8)
    expect(expandBtn.attributes('aria-expanded')).toBe('true')
    expect(expandBtn.text()).toContain(zhCN['home.ready.collapseMore'])

    // Click collapse -> back to 6 items
    await expandBtn.trigger('click')
    expect(band1.findAll('.hrn-card')).toHaveLength(6)
    expect(expandBtn.attributes('aria-expanded')).toBe('false')
    wrapper.unmount()
  })
})

describe('HomeBody.vue placement & static compliance gates', () => {
  beforeEach(() => {
    vpLang.value = 'zh-CN'
    vpLocaleIndex.value = 'root'
    vpBase.value = '/'
    mockProgressReady.value = true
    mockCurriculumLoaded.value = true
    mockStatuses.value = {}
    mockRecentReads.value = []
    mockCurriculumData.value = makeCurriculum(
      [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })])],
      [['g01-l01', 'g01-l02']],
    )
  })

  it('places HomeReadyNodes directly after <!-- 继续阅读模块 --> </section> and renders when recent.length === 0', async () => {
    const homeBodySrc = fs.readFileSync(
      path.resolve(__dirname, '../../docs/.vitepress/theme/HomeBody.vue'),
      'utf8',
    )
    expect(homeBodySrc).toMatch(/<!-- 继续阅读模块 -->[\s\S]*?<\/section>\s*<HomeReadyNodes\b/)

    // Mount HomeBody with recent.length === 0
    const wrapper = mount(HomeBody, {
      global: { stubs: { AtlasMap: true, CanvasMap: true } },
    })
    await nextTick()
    expect(wrapper.find('.hb-recent').exists()).toBe(false)
    const readySection = wrapper.find('[data-home-ready-nodes]')
    expect(readySection.exists()).toBe(true)
    expect(readySection.findAll('[data-ready-lecture]').map((c) => c.attributes('data-ready-lecture'))).toEqual(['g01-l01'])
    wrapper.unmount()

    // Mount HomeBody with recent.length > 0 -> ready section is immediate next sibling of recent section
    mockRecentReads.value = [{ path: '/g01/L01', title: 'L01', group: 'g01', pct: 0.4, ts: 1 }]
    const wrapperWithRecent = mount(HomeBody, {
      global: { stubs: { AtlasMap: true, CanvasMap: true } },
    })
    await nextTick()
    const recentSec = wrapperWithRecent.find('.hb-recent').element.closest('section')
    const readySec = wrapperWithRecent.find('[data-home-ready-nodes]').element
    expect(recentSec).not.toBeNull()
    expect(recentSec?.nextElementSibling).toBe(readySec)
    wrapperWithRecent.unmount()

    // When progressReady is false -> HomeBody hides HomeReadyNodes for SSR parity
    mockProgressReady.value = false
    const wrapperSsr = mount(HomeBody, {
      global: { stubs: { AtlasMap: true, CanvasMap: true } },
    })
    await nextTick()
    expect(wrapperSsr.find('[data-home-ready-nodes]').exists()).toBe(false)
    expect(wrapperSsr.find('.home-body').attributes('data-home-settled')).toBeUndefined()
    wrapperSsr.unmount()

    // When curriculum.loaded is false -> data-home-settled stays unset AND HomeReadyNodes stays hidden until curriculum finishes loading
    mockProgressReady.value = true
    mockCurriculumLoaded.value = false
    const wrapperLoading = mount(HomeBody, {
      global: { stubs: { AtlasMap: true, CanvasMap: true } },
    })
    await nextTick()
    await nextTick()
    expect(wrapperLoading.find('.home-body').attributes('data-home-settled')).toBeUndefined()
    expect(wrapperLoading.find('[data-home-ready-nodes]').exists()).toBe(false)
    mockCurriculumLoaded.value = true
    await nextTick()
    expect(wrapperLoading.find('.home-body').attributes('data-home-settled')).toBe('1')
    expect(wrapperLoading.find('[data-home-ready-nodes]').exists()).toBe(true)
    wrapperLoading.unmount()
  })

  it('verifies HomeReadyNodes.vue has zero :global() violations, zero raw colours, valid --lec-* tokens, and zero hard-coded CJK', () => {
    const file = path.resolve(__dirname, '../../docs/.vitepress/theme/home/HomeReadyNodes.vue')
    const src = fs.readFileSync(file, 'utf8')

    // 1) No `:global(X) .y` inside <style scoped>
    const brokenGlobal = /:global\([^)]*\)[ \t]+[.#[a-zA-Z*:]/
    for (const block of src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
      const css = block[1] ?? ''
      for (const line of css.split('\n')) {
        expect(brokenGlobal.test(line), line).toBe(false)
      }
    }

    // 2) Zero raw color literals and only contract-approved --lec-* tokens (matching check_theme_contract.mjs)
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1')
    const hexRe = /(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g
    const fnRe = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/g
    expect(stripped.match(hexRe) ?? []).toEqual([])
    expect(stripped.match(fnRe) ?? []).toEqual([])

    const lecNames = new Set(stripped.match(/--lec-[a-z0-9-]*/g) ?? [])
    for (const name of lecNames) {
      const valid =
        CONTRACT_NAMES.has(name) ||
        (name.endsWith('-') && [...CONTRACT_NAMES].some((c) => c.startsWith(name)))
      expect(valid, `unknown token ${name}`).toBe(true)
    }

    // 3) Zero hard-coded CJK lines outside comments (matching check_i18n_strings.mjs)
    const cjkRe = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/
    const consoleRe = /\bconsole\s*\.\s*(?:log|info|warn|error|debug)\s*\(/
    const cjkLines = stripped
      .split('\n')
      .filter((line) => cjkRe.test(line) && !consoleRe.test(line))
    expect(cjkLines).toEqual([])
  })
})

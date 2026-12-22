import { describe, expect, it } from 'vitest'
import type { CurriculumData, CurriculumGroup, CurriculumLecture } from '../../docs/.vitepress/curriculum/data'
import type { ProgressStatus } from '../../docs/.vitepress/theme/progress/types'
import {
  DIFFICULTY_LEVELS,
  buildReadyNodes,
  filterReadyGroups,
  type DifficultyBucketKey,
  type ReadyNodesSummary,
} from '../../docs/.vitepress/theme/home/readyNodes'
import { en } from '../../docs/.vitepress/i18n/en.ts'
import { MESSAGE_KEY_RE, translate } from '../../docs/.vitepress/i18n/index.ts'
import { zhCN } from '../../docs/.vitepress/i18n/zh-CN.ts'

function lec(
  groupDir: string,
  n: number,
  overrides: Partial<CurriculumLecture> = {},
): CurriculumLecture {
  const id = `${groupDir}-l${String(n).padStart(2, '0')}`
  return {
    id,
    n,
    title: `Title ${id}`,
    link: `/${groupDir}/L${String(n).padStart(2, '0')}`,
    ...overrides,
  }
}

function grp(
  id: string,
  lectures: CurriculumLecture[],
  overrides: Partial<CurriculumGroup> = {},
): CurriculumGroup {
  const dir = overrides.dir ?? id.toLowerCase()
  return {
    id,
    dir,
    title: `${id} Title`,
    category: 'Foundations',
    catSlot: 2,
    lectures,
    phases: [],
    ...overrides,
  }
}

function makeCurriculum(
  groups: CurriculumGroup[],
  edges: Array<[string, string]>,
): CurriculumData {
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

const statusMap =
  (map: Record<string, ProgressStatus>) =>
  (id: string): ProgressStatus =>
    map[id] ?? 'not_started'

function assertEmptySummary(summary: ReadyNodesSummary): void {
  expect(summary.hasEligibleGraph).toBe(false)
  expect(summary.eligibleTotal).toBe(0)
  expect(summary.completedTotal).toBe(0)
  expect(summary.inProgressTotal).toBe(0)
  expect(summary.totalReady).toBe(0)
  expect(summary.levels).toHaveLength(5)
  expect(summary.levels.map((b) => b.key)).toEqual([1, 2, 3, 4, 5])
  expect(summary.levels.map((b) => b.diff)).toEqual([1, 2, 3, 4, 5])
  for (const bucket of summary.levels) {
    expect(bucket.items).toEqual([])
  }
  expect(summary.unrated).toBeNull()
  expect(summary.nonEmptyGroups).toEqual([])
  expect(summary.items).toEqual([])
}

describe('buildReadyNodes: null and empty curricula', () => {
  it('handles data = null cleanly', () => {
    assertEmptySummary(buildReadyNodes(null, () => 'not_started'))
  })

  it('handles empty groups and empty edges', () => {
    const empty = makeCurriculum([], [])
    assertEmptySummary(buildReadyNodes(empty, () => 'not_started'))
  })

  it('returns hasEligibleGraph: false when non-temp groups have no edges', () => {
    const data = makeCurriculum(
      [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })])],
      [],
    )
    assertEmptySummary(buildReadyNodes(data, () => 'not_started'))
  })

  it('ignores self-loop edges when determining graphGroups', () => {
    const data = makeCurriculum(
      [grp('G01', [lec('g01', 1, { diff: 1 })])],
      [['g01-l01', 'g01-l01']],
    )
    assertEmptySummary(buildReadyNodes(data, () => 'not_started'))
  })
})

describe('buildReadyNodes: fixed temporary group exclusion', () => {
  it('excludes temp: true groups (LR, SPI, SDM, etc.) even when they have internal edges', () => {
    const data = makeCurriculum(
      [
        grp('LR', [lec('lr', 1, { diff: 1 }), lec('lr', 2, { diff: 2 })], { temp: true }),
        grp('SPI', [lec('spi', 1, { diff: 3 }), lec('spi', 2, { diff: 4 })], { temp: true }),
        grp('SDM', [lec('sdm', 1, { diff: 1 }), lec('sdm', 2, { diff: 2 })], { temp: true }),
      ],
      [
        ['lr-l01', 'lr-l02'],
        ['spi-l01', 'spi-l02'],
        ['sdm-l01', 'sdm-l02'],
      ],
    )
    const summary = buildReadyNodes(
      data,
      statusMap({ 'lr-l01': 'completed', 'spi-l01': 'in_progress' }),
    )
    assertEmptySummary(summary)
  })

  it('ignores stray cross-group edges from unread temp lectures into non-temp lectures', () => {
    const data = makeCurriculum(
      [
        grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })]),
        grp('SPI', [lec('spi', 1, { diff: 1 })], { temp: true }),
      ],
      [
        ['g01-l01', 'g01-l02'],
        ['spi-l01', 'g01-l01'],
        ['spi-l01', 'g01-l02'],
      ],
    )
    const summary = buildReadyNodes(
      data,
      statusMap({ 'spi-l01': 'not_started', 'g01-l01': 'completed' }),
    )
    expect(summary.hasEligibleGraph).toBe(true)
    expect(summary.eligibleTotal).toBe(2)
    expect(summary.completedTotal).toBe(1)
    expect(summary.totalReady).toBe(1)
    expect(summary.items).toHaveLength(1)
    expect(summary.items[0]?.id).toBe('g01-l02')
    expect(summary.items[0]?.preCount).toBe(1)
  })

  it('ignores stray cross-group edges from non-temp lectures to temp lectures (no postCount inflation, no fake graphGroups)', () => {
    const data = makeCurriculum(
      [
        grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })]),
        grp('G02', [lec('g02', 1, { diff: 1 })]),
        grp('LR', [lec('lr', 1, { diff: 1 }), lec('lr', 2, { diff: 2 })], { temp: true }),
      ],
      [
        ['g01-l01', 'g01-l02'],
        ['g01-l01', 'lr-l01'],
        ['g02-l01', 'lr-l02'],
        ['lr-l01', 'lr-l02'],
      ],
    )
    const summary = buildReadyNodes(data, () => 'not_started')
    expect(summary.eligibleTotal).toBe(2)
    expect(summary.totalReady).toBe(1)
    expect(summary.items.map((x) => x.id)).toEqual(['g01-l01'])
    expect(summary.items[0]?.postCount).toBe(1)
  })
})

describe('buildReadyNodes: readiness rule and counters', () => {
  it('enforces 0-pre readiness, multi-pre ALL-completed gating, status exclusion, and graphGroups isolation', () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1 }),
          lec('g01', 2, { diff: 2 }),
          lec('g01', 3, { diff: 3 }),
          lec('g01', 4, { diff: 4 }),
        ]),
        grp('G02', [lec('g02', 1, { diff: 1 }), lec('g02', 2, { diff: 2 })]),
        // G03 has NO edges, so it must be excluded from eligibleTotal, completedTotal, inProgressTotal, and ready items
        grp('G03', [lec('g03', 1, { diff: 1 }), lec('g03', 2, { diff: 2 })]),
      ],
      [
        ['g01-l01', 'g01-l03'],
        ['g01-l02', 'g01-l03'],
        ['g01-l03', 'g01-l04'],
        ['g01-l01', 'g02-l02'],
        ['g02-l01', 'g02-l02'],
      ],
    )

    // Initial: g01-l01, g01-l02, g02-l01 have 0 prereqs -> ready
    const s0 = buildReadyNodes(data, () => 'not_started')
    expect(s0.hasEligibleGraph).toBe(true)
    expect(s0.eligibleTotal).toBe(6)
    expect(s0.completedTotal).toBe(0)
    expect(s0.inProgressTotal).toBe(0)
    expect(s0.items.map((x) => x.id)).toEqual(['g01-l01', 'g01-l02', 'g02-l01'])

    // One prereq completed and one in_progress -> g01-l03 still blocked; in_progress g01-l02 not in ready items
    // G03 completed/in_progress must NOT count toward eligible counters
    const s1 = buildReadyNodes(
      data,
      statusMap({
        'g01-l01': 'completed',
        'g01-l02': 'in_progress',
        'g02-l01': 'in_progress',
        'g03-l01': 'completed',
        'g03-l02': 'in_progress',
      }),
    )
    expect(s1.eligibleTotal).toBe(6)
    expect(s1.completedTotal).toBe(1)
    expect(s1.inProgressTotal).toBe(2)
    expect(s1.totalReady).toBe(0)
    expect(s1.items).toEqual([])

    // Now both prereqs of g01-l03 are completed, and cross-group prereqs of g02-l02 (g01-l01 + g02-l01) are completed
    const s2 = buildReadyNodes(
      data,
      statusMap({
        'g01-l01': 'completed',
        'g01-l02': 'completed',
        'g02-l01': 'completed',
      }),
    )
    expect(s2.completedTotal).toBe(3)
    expect(s2.inProgressTotal).toBe(0)
    expect(s2.totalReady).toBe(2)
    expect(s2.items.map((x) => x.id)).toEqual(['g01-l03', 'g02-l02'])
  })

  it('yields totalReady = 0 and completedTotal === eligibleTotal when all eligible lectures are completed', () => {
    const data = makeCurriculum(
      [
        grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })]),
        grp('LR', [lec('lr', 1, { diff: 1 }), lec('lr', 2, { diff: 2 })], { temp: true }),
      ],
      [
        ['g01-l01', 'g01-l02'],
        ['lr-l01', 'lr-l02'],
      ],
    )
    const summary = buildReadyNodes(
      data,
      statusMap({ 'g01-l01': 'completed', 'g01-l02': 'completed' }),
    )
    expect(summary.hasEligibleGraph).toBe(true)
    expect(summary.eligibleTotal).toBe(2)
    expect(summary.completedTotal).toBe(2)
    expect(summary.completedTotal).toBe(summary.eligibleTotal)
    expect(summary.inProgressTotal).toBe(0)
    expect(summary.totalReady).toBe(0)
    expect(summary.levels).toHaveLength(5)
    expect(summary.unrated).toBeNull()
    expect(summary.nonEmptyGroups).toEqual([])
    expect(summary.items).toEqual([])
  })

  it('yields totalReady = 0 with completedTotal < eligibleTotal when unread lectures form a dependency cycle', () => {
    const data = makeCurriculum(
      [grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })])],
      [
        ['g01-l01', 'g01-l02'],
        ['g01-l02', 'g01-l01'],
      ],
    )
    const summary = buildReadyNodes(data, () => 'not_started')
    expect(summary.hasEligibleGraph).toBe(true)
    expect(summary.eligibleTotal).toBe(2)
    expect(summary.completedTotal).toBe(0)
    expect(summary.inProgressTotal).toBe(0)
    expect(summary.totalReady).toBe(0)
    expect(summary.items).toEqual([])
  })
})

describe('buildReadyNodes: difficulty normalization, grouping, and filterReadyGroups', () => {
  it('exposes DIFFICULTY_LEVELS = [1, 2, 3, 4, 5]', () => {
    expect([...DIFFICULTY_LEVELS]).toEqual([1, 2, 3, 4, 5])
  })

  it('normalizes valid 1..5 integers and routes invalid/missing values to unrated', () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1 }),
          lec('g01', 2, { diff: 2, node: 'n-2' }),
          lec('g01', 3, { diff: 3, node: 'n-3' }),
          lec('g01', 4, { diff: 4, node: 'n-4' }),
          lec('g01', 5, { diff: 5, node: 'n-5' }),
          lec('g01', 6, { node: 'n-6' }),
          lec('g01', 7, { diff: 0, node: 'n-7' }),
          lec('g01', 8, { diff: 6, node: 'n-8' }),
          lec('g01', 9, { diff: -1, node: 'n-9' }),
          lec('g01', 10, { diff: 2.5, node: 'n-10' }),
          lec('g01', 11, { diff: Number.NaN, node: 'n-11' }),
          lec('g01', 12, { diff: Number.POSITIVE_INFINITY, node: 'n-12' }),
          lec('g01', 13, { diff: Number.NEGATIVE_INFINITY, node: 'n-13' }),
          lec('g01', 14, { diff: 1 }), // blocked by g01-l01
        ]),
      ],
      [['g01-l01', 'g01-l14']],
    )
    const summary = buildReadyNodes(data, () => 'not_started')
    expect(summary.levels).toHaveLength(5)
    expect(summary.levels.map((b) => [b.key, b.diff, b.items.map((x) => x.n)])).toEqual([
      [1, 1, [1]],
      [2, 2, [2]],
      [3, 3, [3]],
      [4, 4, [4]],
      [5, 5, [5]],
    ])
    expect(summary.unrated).not.toBeNull()
    expect(summary.unrated?.key).toBe('unrated')
    expect(summary.unrated?.diff).toBeNull()
    expect(summary.unrated?.items.map((x) => x.n)).toEqual([6, 7, 8, 9, 10, 11, 12, 13])
    for (const item of summary.unrated?.items ?? []) {
      expect(item.diff).toBeNull()
    }
    expect(summary.nonEmptyGroups.map((b) => b.key)).toEqual([1, 2, 3, 4, 5, 'unrated'])
  })

  it('keeps levels length 5 with empty buckets, unrated = null when unused, and nonEmptyGroups sorted 1..5 then unrated', () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 4 }),
          lec('g01', 2, { diff: 2, node: 'n-2' }),
          lec('g01', 3, { diff: 5 }), // blocked
        ]),
      ],
      [['g01-l01', 'g01-l03']],
    )
    const summary = buildReadyNodes(data, () => 'not_started')
    expect(summary.levels).toHaveLength(5)
    expect(summary.levels.map((b) => b.items.length)).toEqual([0, 1, 0, 1, 0])
    expect(summary.unrated).toBeNull()
    expect(summary.nonEmptyGroups.map((b) => b.key)).toEqual([2, 4])

    expect(filterReadyGroups(summary, 'all')).toBe(summary.nonEmptyGroups)
    expect(filterReadyGroups(summary, 2).map((b) => b.key)).toEqual([2])
    expect(filterReadyGroups(summary, 1)).toEqual([])
    expect(filterReadyGroups(summary, 'unrated')).toEqual([])

    // When unrated is populated, filterReadyGroups('unrated') returns [summary.unrated]
    const withUnrated = buildReadyNodes(
      makeCurriculum([grp('G01', [lec('g01', 1), lec('g01', 2, { diff: 3 })])], [['g01-l01', 'g01-l02']]),
      () => 'not_started',
    )
    const filteredUnrated = filterReadyGroups(withUnrated, 'unrated')
    expect(filteredUnrated).toHaveLength(1)
    expect(filteredUnrated[0]).toBe(withUnrated.unrated)
    const keys: DifficultyBucketKey[] = [1, 2, 3, 4, 5, 'unrated']
    expect(keys.flatMap((k) => filterReadyGroups(withUnrated, k)).map((b) => b.key)).toEqual(['unrated'])
  })
})

describe('buildReadyNodes: stable ordering, immutability, and item metadata', () => {
  it('preserves curriculum group order (even non-lexicographic) and sorts lectures by n ascending without mutating inputs', () => {
    const g10Lectures = [
      lec('g10', 4, { diff: 1, node: 'n-g10-4' }),
      lec('g10', 1, { diff: 1 }),
      lec('g10', 3, { diff: 2 }),
    ]
    const g02Lectures = [lec('g02', 5, { diff: 1 }), lec('g02', 2, { diff: 1 })]
    const g10 = grp('G10', g10Lectures, { dir: 'g10', catSlot: 4, category: 'GroupCat10' })
    const g02 = grp('G02', g02Lectures, { dir: 'g02', catSlot: 7, category: 'GroupCat02' })
    const data = makeCurriculum([g10, g02], [
      ['g10-l01', 'g10-l03'],
      ['g02-l02', 'g02-l05'],
    ])
    const snapshot = structuredClone(data)

    const summary = buildReadyNodes(data, () => 'not_started')
    // Input must remain completely untouched
    expect(data).toEqual(snapshot)

    // G10 appears before G02 in data.groups -> G10 items precede G02 items; within G10, n=1 precedes n=4
    expect(summary.items.map((x) => x.id)).toEqual(['g10-l01', 'g10-l04', 'g02-l02'])
    expect(summary.levels[0]?.items.map((x) => x.id)).toEqual(['g10-l01', 'g10-l04', 'g02-l02'])
  })

  it('populates item metadata accurately including optional untranslated, min, category fallback, preCount, postCount', () => {
    const data = makeCurriculum(
      [
        grp(
          'G05',
          [
            lec('g05', 1, {
              title: 'Op-Amps',
              link: '/en/g05/L01',
              untranslated: true,
              category: 'Analog',
              diff: 2,
              min: 25,
            }),
            lec('g05', 2, {
              title: 'Filters',
              link: '/en/g05/L02',
              diff: 3,
            }),
            lec('g05', 3, {
              title: 'Oscillators',
              link: '/en/g05/L03',
              diff: 4,
              min: 0,
            }),
          ],
          { dir: 'courses/g05', title: 'Analog Systems', category: 'GroupFallbackCat', catSlot: 6 },
        ),
        grp('G06', [lec('g06', 1, { diff: 1 })], { dir: 'courses/g06', title: 'Signals', category: 'SignalsCat', catSlot: 3 }),
      ],
      [
        ['g05-l01', 'g05-l02'],
        ['g05-l01', 'g05-l03'],
        ['g06-l01', 'g05-l02'],
      ],
    )

    const summary = buildReadyNodes(
      data,
      statusMap({ 'g05-l01': 'completed', 'g06-l01': 'completed' }),
    )
    expect(summary.items.map((x) => x.id)).toEqual(['g05-l02', 'g05-l03'])

    const item2 = summary.items[0]!
    expect(item2).toEqual({
      id: 'g05-l02',
      n: 2,
      title: 'Filters',
      link: '/en/g05/L02',
      groupId: 'G05',
      groupDir: 'courses/g05',
      groupTitle: 'Analog Systems',
      catSlot: 6,
      category: 'GroupFallbackCat',
      diff: 3,
      preCount: 2,
      postCount: 0,
    })
    expect('untranslated' in item2).toBe(false)
    expect('min' in item2).toBe(false)
    const item3 = summary.items[1]!
    expect('min' in item3).toBe(false)

    // Verify untranslated + min + l.category when l01 itself is ready
    const s0 = buildReadyNodes(data, () => 'not_started')
    const item1 = s0.items.find((x) => x.id === 'g05-l01')!
    expect(item1.untranslated).toBe(true)
    expect(item1.min).toBe(25)
    expect(item1.category).toBe('Analog')
    expect(item1.catSlot).toBe(6)
    expect(item1.groupDir).toBe('courses/g05')
    expect(item1.groupTitle).toBe('Analog Systems')
    expect(item1.preCount).toBe(0)
    expect(item1.postCount).toBe(2)
  })

  it('gates partially-mapped groups on lecture-level graph participation (node, pre, or post)', () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1 }), // requires:-only (node undefined, post > 0) -> included
          lec('g01', 2, { diff: 2 }), // requires:-only (node undefined, pre > 0) -> included (blocked initially)
          lec('g01', 3, { diff: 1, node: 'n-g01-3' }), // mapped with 0 edges -> included
          lec('g01', 4, { diff: 1 }), // unmapped (node undefined, pre=0, post=0) -> excluded
          lec('g01', 5, { diff: 2 }), // unmapped & completed -> excluded from eligible/completed/inProgress
        ]),
      ],
      [['g01-l01', 'g01-l02']],
    )

    const s0 = buildReadyNodes(
      data,
      statusMap({ 'g01-l04': 'in_progress', 'g01-l05': 'completed' }),
    )
    expect(s0.hasEligibleGraph).toBe(true)
    expect(s0.eligibleTotal).toBe(3) // only l01, l02, l03
    expect(s0.completedTotal).toBe(0)
    expect(s0.inProgressTotal).toBe(0)
    expect(s0.totalReady).toBe(2)
    expect(s0.items.map((x) => x.id)).toEqual(['g01-l01', 'g01-l03'])

    const s1 = buildReadyNodes(
      data,
      statusMap({ 'g01-l01': 'completed', 'g01-l05': 'completed' }),
    )
    expect(s1.eligibleTotal).toBe(3)
    expect(s1.completedTotal).toBe(1)
    expect(s1.items.map((x) => x.id)).toEqual(['g01-l02', 'g01-l03'])
  })

  it('deduplicates duplicate edges for preCount/postCount and ignores self-loops', () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1 }),
          lec('g01', 2, { diff: 2 }),
          lec('g01', 3, { diff: 3 }),
          lec('g01', 4, { diff: 1 }), // unmapped except for self-loop -> still excluded
        ]),
      ],
      [
        ['g01-l01', 'g01-l02'],
        ['g01-l01', 'g01-l02'], // duplicate
        ['g01-l01', 'g01-l03'],
        ['g01-l01', 'g01-l03'], // duplicate
        ['g01-l01', 'g01-l01'], // self-loop
        ['g01-l02', 'g01-l02'], // self-loop
        ['g01-l04', 'g01-l04'], // self-loop on unmapped lecture
      ],
    )

    const s0 = buildReadyNodes(data, () => 'not_started')
    expect(s0.eligibleTotal).toBe(3)
    expect(s0.items.map((x) => x.id)).toEqual(['g01-l01'])
    expect(s0.items[0]?.preCount).toBe(0)
    expect(s0.items[0]?.postCount).toBe(2)

    const s1 = buildReadyNodes(data, statusMap({ 'g01-l01': 'completed' }))
    expect(s1.items.map((x) => [x.id, x.preCount, x.postCount])).toEqual([
      ['g01-l02', 1, 0],
      ['g01-l03', 1, 0],
    ])
  })

  it('rounds positive finite min values and omits non-positive or non-finite min values', () => {
    const data = makeCurriculum(
      [
        grp('G01', [
          lec('g01', 1, { diff: 1, min: 12.7 }),
          lec('g01', 2, { diff: 1, min: 0.3, node: 'n-2' }),
          lec('g01', 3, { diff: 1, min: -5, node: 'n-3' }),
          lec('g01', 4, { diff: 1, min: Number.NaN, node: 'n-4' }),
          lec('g01', 5, { diff: 1, min: Number.POSITIVE_INFINITY, node: 'n-5' }),
          lec('g01', 6, { diff: 2 }),
        ]),
      ],
      [['g01-l01', 'g01-l06']],
    )

    const summary = buildReadyNodes(data, () => 'not_started')
    const byId = new Map(summary.items.map((x) => [x.id, x]))
    expect(byId.get('g01-l01')?.min).toBe(13)
    for (const id of ['g01-l02', 'g01-l03', 'g01-l04', 'g01-l05']) {
      const item = byId.get(id)
      expect(item).toBeDefined()
      expect('min' in item!).toBe(false)
    }
  })

  it('wraps and normalizes invalid or out-of-range catSlot into 1..CATEGORY_SLOTS', () => {
    const data = makeCurriculum(
      [
        grp('G01', [lec('g01', 1, { diff: 1 }), lec('g01', 2, { diff: 2 })], { catSlot: 0 }),
        grp('G02', [lec('g02', 1, { diff: 1 }), lec('g02', 2, { diff: 2 })], { catSlot: -2 }),
        grp('G03', [lec('g03', 1, { diff: 1 }), lec('g03', 2, { diff: 2 })], { catSlot: 9 }),
        grp('G04', [lec('g04', 1, { diff: 1 }), lec('g04', 2, { diff: 2 })], { catSlot: Number.NaN }),
        grp('G05', [lec('g05', 1, { diff: 1 }), lec('g05', 2, { diff: 2 })], { catSlot: 10 }),
        grp('G06', [lec('g06', 1, { diff: 1 }), lec('g06', 2, { diff: 2 })], { catSlot: 8 }),
      ],
      [
        ['g01-l01', 'g01-l02'],
        ['g02-l01', 'g02-l02'],
        ['g03-l01', 'g03-l02'],
        ['g04-l01', 'g04-l02'],
        ['g05-l01', 'g05-l02'],
        ['g06-l01', 'g06-l02'],
      ],
    )

    const summary = buildReadyNodes(data, () => 'not_started')
    expect(summary.items.map((x) => [x.groupId, x.catSlot])).toEqual([
      ['G01', 1],
      ['G02', 1],
      ['G03', 1],
      ['G04', 1],
      ['G05', 2],
      ['G06', 8],
    ])
  })
})

describe('home.ready.* i18n contract', () => {
  const REQUIRED_KEYS: ReadonlyArray<{ key: keyof typeof zhCN; placeholders: string[] }> = [
    { key: 'home.ready.title', placeholders: [] },
    { key: 'home.ready.subtitle', placeholders: ['count'] },
    { key: 'home.ready.subtitleEmpty', placeholders: [] },
    { key: 'home.ready.filterLabel', placeholders: [] },
    { key: 'home.ready.all', placeholders: [] },
    { key: 'home.ready.level1', placeholders: [] },
    { key: 'home.ready.level2', placeholders: [] },
    { key: 'home.ready.level3', placeholders: [] },
    { key: 'home.ready.level4', placeholders: [] },
    { key: 'home.ready.level5', placeholders: [] },
    { key: 'home.ready.unrated', placeholders: [] },
    { key: 'home.ready.diffStars', placeholders: ['label', 'n'] },
    { key: 'home.ready.bandCount', placeholders: ['n'] },
    { key: 'home.ready.expandMore', placeholders: ['n'] },
    { key: 'home.ready.collapseMore', placeholders: [] },
    { key: 'home.ready.noPre', placeholders: [] },
    { key: 'home.ready.preDone', placeholders: ['n'] },
    { key: 'home.ready.unlocks', placeholders: ['n'] },
    { key: 'home.ready.minutes', placeholders: ['n'] },
    { key: 'home.ready.emptyAllDone', placeholders: [] },
    { key: 'home.ready.emptyNone', placeholders: [] },
  ]

  const extractPlaceholders = (s: string): string[] =>
    [...new Set([...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1] as string))].sort()

  it('defines all 21 required home.ready.* keys in zhCN and en with identical placeholders and non-empty values', () => {
    expect(REQUIRED_KEYS).toHaveLength(21)
    expect('home.ready.openAria' in zhCN).toBe(false)
    expect('home.ready.openAria' in en).toBe(false)
    for (const { key, placeholders } of REQUIRED_KEYS) {
      expect(MESSAGE_KEY_RE.test(key), key).toBe(true)
      const zhVal = zhCN[key]
      const enVal = en[key]
      expect(typeof zhVal, `zhCN[${key}]`).toBe('string')
      expect(typeof enVal, `en[${key}]`).toBe('string')
      expect(zhVal.trim().length, `zhCN[${key}] non-empty`).toBeGreaterThan(0)
      expect(enVal.trim().length, `en[${key}] non-empty`).toBeGreaterThan(0)
      expect(extractPlaceholders(zhVal), `zhCN[${key}] placeholders`).toEqual(placeholders)
      expect(extractPlaceholders(enVal), `en[${key}] placeholders`).toEqual(placeholders)
    }
  })

  it('interpolates parameterized home.ready.* keys cleanly in both languages', () => {
    expect(translate('zh-CN', 'home.ready.subtitle', { count: 5 })).toContain('5')
    expect(translate('en', 'home.ready.subtitle', { count: 5 })).toContain('5')
    expect(translate('zh-CN', 'home.ready.diffStars', { n: 2, label: zhCN['home.ready.level2'] })).toContain('2')
  })
})

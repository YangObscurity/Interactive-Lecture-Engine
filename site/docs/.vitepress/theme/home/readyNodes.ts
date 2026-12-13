/**
 * home/readyNodes.ts - pure domain projection for the home page "Ready to start" module.
 *
 * Pure TypeScript: zero Vue, zero DOM, zero Node imports.
 * Reuses `indexCurriculum`, `isReady`, and `lecStatusOf` from `../group/model`, and excludes
 * temporary groups (`temp: true`) before indexing so temp groups never appear in ready nodes,
 * never count toward eligible/completed/in-progress totals, and never block non-temp lectures via
 * stray cross-group edges.
 */
import type { CurriculumData } from '../../curriculum/data'
import { indexCurriculum, isReady, lecStatusOf, type LecStatus } from '../group/model'
import type { ProgressStatus } from '../progress/types'
import { CATEGORY_SLOTS } from '../tokens/contract'

export const DIFFICULTY_LEVELS = [1, 2, 3, 4, 5] as const
export type DifficultyLevel = (typeof DIFFICULTY_LEVELS)[number]
export type DifficultyBucketKey = DifficultyLevel | 'unrated'
export type DifficultyFilter = 'all' | DifficultyBucketKey

export interface ReadyNodeItem {
  id: string
  n: number
  title: string
  link: string
  untranslated?: true
  groupId: string
  groupDir: string
  groupTitle: string
  catSlot: number
  category: string
  diff: DifficultyLevel | null
  min?: number
  preCount: number
  postCount: number
}

export interface RatedDifficultyGroup {
  key: DifficultyLevel
  diff: DifficultyLevel
  items: ReadyNodeItem[]
}

export interface UnratedDifficultyGroup {
  key: 'unrated'
  diff: null
  items: ReadyNodeItem[]
}

export type DifficultyGroup = RatedDifficultyGroup | UnratedDifficultyGroup

export interface ReadyNodesSummary {
  hasEligibleGraph: boolean
  eligibleTotal: number
  completedTotal: number
  inProgressTotal: number
  totalReady: number
  levels: RatedDifficultyGroup[]
  unrated: UnratedDifficultyGroup | null
  nonEmptyGroups: DifficultyGroup[]
  items: ReadyNodeItem[]
}

function normalizeDifficulty(d: unknown): DifficultyLevel | null {
  if (typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 5) {
    return d as DifficultyLevel
  }
  return null
}

/**
 * Compute all currently startable ("ready") lectures grouped by difficulty level (1..5 + unrated),
 * preserving curriculum group order and ascending lecture number within each bucket.
 */
export function buildReadyNodes(
  data: CurriculumData | null,
  statusOf: (lectureId: string) => ProgressStatus,
): ReadyNodesSummary {
  const levels: RatedDifficultyGroup[] = DIFFICULTY_LEVELS.map((d) => ({
    key: d,
    diff: d,
    items: [],
  }))
  const levelByDiff = new Map<DifficultyLevel, RatedDifficultyGroup>(
    levels.map((group) => [group.diff, group]),
  )

  if (!data) {
    return {
      hasEligibleGraph: false,
      eligibleTotal: 0,
      completedTotal: 0,
      inProgressTotal: 0,
      totalReady: 0,
      levels,
      unrated: null,
      nonEmptyGroups: [],
      items: [],
    }
  }

  const nonTempGroups = data.groups.filter((g) => g.temp !== true)
  const index = indexCurriculum({ ...data, groups: nonTempGroups })

  const statusCache = new Map<string, LecStatus>()
  const lecStatus = (id: string): LecStatus => {
    const cached = statusCache.get(id)
    if (cached !== undefined) return cached
    const s = lecStatusOf(statusOf(id))
    statusCache.set(id, s)
    return s
  }

  let eligibleTotal = 0
  let completedTotal = 0
  let inProgressTotal = 0
  const items: ReadyNodeItem[] = []
  const unratedItems: ReadyNodeItem[] = []

  for (const g of nonTempGroups) {
    if (!index.graphGroups.has(g.id)) continue
    const catSlot =
      Number.isInteger(g.catSlot) && g.catSlot >= 1 ? ((g.catSlot - 1) % CATEGORY_SLOTS) + 1 : 1
    const sortedLectures = [...g.lectures].sort((a, b) => a.n - b.n)
    for (const l of sortedLectures) {
      const inGraph =
        l.node !== undefined ||
        (index.rel.pre.get(l.id)?.length ?? 0) > 0 ||
        (index.rel.post.get(l.id)?.length ?? 0) > 0
      if (!inGraph) continue

      const st = lecStatus(l.id)
      eligibleTotal++
      if (st === 'read') completedTotal++
      else if (st === 'reading') inProgressTotal++

      if (!isReady(l.id, index, lecStatus)) continue

      const diff = normalizeDifficulty(l.diff)
      const min = typeof l.min === 'number' && Number.isFinite(l.min) ? Math.round(l.min) : 0
      const item: ReadyNodeItem = {
        id: l.id,
        n: l.n,
        title: l.title,
        link: l.link,
        ...(l.untranslated === true ? { untranslated: true as const } : {}),
        groupId: g.id,
        groupDir: g.dir,
        groupTitle: g.title,
        catSlot,
        category: l.category ?? g.category,
        diff,
        ...(min > 0 ? { min } : {}),
        preCount: new Set(index.rel.pre.get(l.id)).size,
        postCount: new Set(index.rel.post.get(l.id)).size,
      }

      items.push(item)
      if (diff !== null) {
        levelByDiff.get(diff)?.items.push(item)
      } else {
        unratedItems.push(item)
      }
    }
  }

  const hasEligibleGraph = eligibleTotal > 0
  const unrated: UnratedDifficultyGroup | null =
    unratedItems.length > 0 ? { key: 'unrated', diff: null, items: unratedItems } : null
  const nonEmptyGroups: DifficultyGroup[] = [
    ...levels.filter((g) => g.items.length > 0),
    ...(unrated ? [unrated] : []),
  ]

  return {
    hasEligibleGraph,
    eligibleTotal,
    completedTotal,
    inProgressTotal,
    totalReady: items.length,
    levels,
    unrated,
    nonEmptyGroups,
    items,
  }
}

/** Return the non-empty difficulty buckets matching the active difficulty filter. */
export function filterReadyGroups(summary: ReadyNodesSummary, selected: DifficultyFilter): DifficultyGroup[] {
  if (selected === 'all') return summary.nonEmptyGroups
  if (selected === 'unrated') return summary.unrated && summary.unrated.items.length > 0 ? [summary.unrated] : []
  const match = summary.levels.find((g) => g.key === selected && g.items.length > 0)
  return match ? [match] : []
}

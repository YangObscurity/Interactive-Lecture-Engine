/**
 * curriculum/loader.ts - the client loader of the curriculum (P4a WP-H1, docs-dev/MAP.md).
 *
 *   loadCurriculum(locale)          the inline curriculum merged with the slices of every tier the reader may read
 *   loadCurriculumSlices(locale)    just those slices
 *   loadInlineCurriculum(locale)    the inline part (the data loader's chunk)
 *
 * `locale` is a locale bucket: `root` or a locale key (`en`) - what VitePress `useData().localeIndex` returns.
 * The readable tiers come from the P3b access store (`getAccess`): a site with no restricted tier, and an anonymous
 * reader of a site whose tiers are all closed, make NO request; each readable tier costs one GET of
 * `/_access/<tier>/curriculum.<locale>.json`. The answer counts only for a 200 with a valid slice of that tier.
 * One resolution of the access store is merged once per locale (re-resolving after a sign-in gives a fresh merge).
 */
import { isCurriculumData, emptyCurriculum } from '../../curriculum/data'
import type { CurriculumData } from '../../curriculum/data'
import { isCurriculumSlice, mergeCurriculum } from '../../curriculum/split'
import type { CurriculumSlice } from '../../curriculum/split'
import { fetchTierJson, tierUrl } from '../access/resolve'
import type { AccessDeps, AccessResult } from '../access/resolve'
import { accessDeps, accessVersion, getAccess } from '../access/store'
import { ReclaimablePool, reclamationManager, POOL_DEFAULTS, type ReclaimableAdapter, type TrimMode } from '../core/reclamation'

export interface CurriculumDeps {
  /** The inline data of every locale bucket (the data loader chunk). */
  inline: () => Promise<Record<string, CurriculumData>>
  /** The readable tiers. */
  access: () => Promise<AccessResult>
  /** fetch / withBase for the tier files; null (no global fetch, store not configured) = no slice can be loaded. */
  http: () => AccessDeps | null
}

/** The inline part of `locale`; an unknown locale falls back to `root`, a missing or malformed chunk to an empty curriculum. */
export async function inlineOf(deps: Pick<CurriculumDeps, 'inline'>, locale: string): Promise<CurriculumData> {
  try {
    const all = await deps.inline()
    const hit = all[locale] ?? all.root
    return isCurriculumData(hit) ? hit : emptyCurriculum(locale)
  } catch {
    return emptyCurriculum(locale)
  }
}

export async function slicesOf(deps: Pick<CurriculumDeps, 'access' | 'http'>, locale: string): Promise<CurriculumSlice[]> {
  const access = await deps.access()
  if (access.tiers.length === 0) return []
  const http = deps.http()
  if (!http) return []
  const parts = await Promise.all(
    access.tiers.map(async (t) => {
      const json = await fetchTierJson(http, tierUrl(http, t.id, `curriculum.${locale}.json`))
      return isCurriculumSlice(json) && json.tier === t.id ? json : null
    }),
  )
  return parts.filter((s): s is CurriculumSlice => s !== null)
}

/** Inline part merged with the readable tiers' slices. Pure over `deps`; the exported loaders bind the real ones. */
export async function loadCurriculumWith(deps: CurriculumDeps, locale: string): Promise<CurriculumData> {
  const [inline, slices] = await Promise.all([inlineOf(deps, locale), slicesOf(deps, locale)])
  return mergeCurriculum(inline, slices)
}

const realDeps: CurriculumDeps = {
  inline: () => import('./curriculum.data.mts').then((m) => m.data),
  access: () => getAccess(),
  http: () => accessDeps(),
}

export const loadInlineCurriculum = (locale: string = 'root'): Promise<CurriculumData> => inlineOf(realDeps, locale)
export const loadCurriculumSlices = (locale: string = 'root'): Promise<CurriculumSlice[]> => slicesOf(realDeps, locale)

interface CachedCurriculumEntry {
  access: AccessResult
  data: CurriculumData
}

function estimateCurriculumBytes(data: CurriculumData): number {
  try {
    return JSON.stringify(data).length * 2
  } catch {
    return (data.groups.length + data.edges.length) * 256
  }
}

const curriculumPool = new ReclaimablePool<string, CachedCurriculumEntry>({
  id: 'curriculum',
  maxEntries: POOL_DEFAULTS.curriculum.maxEntries,
  sizeOf: (entry) => estimateCurriculumBytes(entry.data),
})
const inflightCurriculum = new Map<string, { access: AccessResult; promise: Promise<CurriculumData> }>()

let lastAccessVersionSeen = accessVersion()
let clearGeneration = 0
curriculumPool.setAccessEpoch(lastAccessVersionSeen)

function purgeOtherEpochs(epoch: number): number {
  const prefix = `${epoch}::`
  let evicted = 0
  for (const k of [...curriculumPool.keys()]) {
    if (!k.startsWith(prefix) && curriculumPool.evict(k, 'access')) {
      evicted++
    }
  }
  let droppedInflight = false
  for (const k of [...inflightCurriculum.keys()]) {
    if (!k.startsWith(prefix)) {
      inflightCurriculum.delete(k)
      droppedInflight = true
    }
  }
  if (droppedInflight) clearGeneration++
  return evicted
}

function syncAccessEpoch(epoch: number): void {
  if (epoch !== lastAccessVersionSeen) {
    lastAccessVersionSeen = epoch
    curriculumPool.setAccessEpoch(epoch)
    purgeOtherEpochs(epoch)
  }
}

const curriculumReclaimAdapter: ReclaimableAdapter = {
  id: 'curriculum',
  stats: () => curriculumPool.stats(),
  trim(mode: TrimMode): number {
    if (mode === 'all' || mode === 'access') {
      clearGeneration++
      inflightCurriculum.clear()
      return curriculumPool.clear(mode === 'access' ? 'access' : 'trim')
    }
    return curriculumPool.pruneExpired()
  },
  onAccessChange(nextAccessEpoch: number): void {
    lastAccessVersionSeen = accessVersion()
    curriculumPool.setAccessEpoch(nextAccessEpoch)
    purgeOtherEpochs(nextAccessEpoch)
  },
}
reclamationManager.register(curriculumReclaimAdapter)

/** Merged curriculum of `locale` for the current access resolution (cached per epoch and locale in bounded LRU). */
export async function loadCurriculum(locale: string = 'root'): Promise<CurriculumData> {
  const access = await getAccess()
  const epoch = accessVersion()
  syncAccessEpoch(epoch)

  const key = `${epoch}::${locale}`
  const hit = curriculumPool.get(key)
  if (hit) {
    if (hit.access === access) return hit.data
    curriculumPool.evict(key, 'access')
  }

  const pending = inflightCurriculum.get(key)
  if (pending && pending.access === access) return pending.promise

  const startGen = clearGeneration
  const promise = loadCurriculumWith({ ...realDeps, access: () => Promise.resolve(access) }, locale)
    .then((data) => {
      if (clearGeneration === startGen && accessVersion() === epoch) {
        curriculumPool.set(key, { access, data })
      }
      return data
    })
    .finally(() => {
      if (inflightCurriculum.get(key)?.promise === promise) {
        inflightCurriculum.delete(key)
      }
    })
  inflightCurriculum.set(key, { access, promise })
  return promise
}

export function __resetCurriculumCacheForTests(): void {
  clearGeneration++
  inflightCurriculum.clear()
  curriculumPool.clear('trim')
  lastAccessVersionSeen = accessVersion()
  curriculumPool.setAccessEpoch(lastAccessVersionSeen)
}

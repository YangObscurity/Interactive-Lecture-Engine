/**
 * charts/sidecar.ts — lazy loader for per-lecture chart sources (`<chartsDir>/<lecture>.json`).
 *
 * - URL = withBase(`${DATA_FILES.chartsDir}/${lecture}.json`) — V1 hard-coded `/charts/…` and broke
 *   under a non-root `base`.
 * - Successful payloads are cached by `${prefix}::${lecture}` inside a bounded LRU `ReclaimablePool`
 *   registered as `'charts.sidecar'`; concurrent requests for the same key share one fetch.
 *   Failures are NOT cached (V1 semantics: the next visit retries).
 * - Cleared synchronously on `accessVersion()` / `onAccessChange` transitions (P3b tier isolation).
 * - No dependency on `vitepress` here so it is unit-testable; the feature entry injects `withBase`.
 */
import { DATA_FILES } from '../../site.config.mts'
import { accessVersion } from '../access/store'
import { ReclaimablePool, reclamationManager, type ReclaimableAdapter, type TrimMode } from '../core/reclamation'

export interface ChartDef {
  type: string
  title?: string
  caption?: string
  code?: string
  options?: unknown
  option?: unknown
}
export type SidecarData = Record<string, ChartDef>

/** Return the textual chart definition, handling both `"code"` strings and inline `"options"`/`"option"` objects. */
export function chartSourceOf(def: ChartDef): string {
  if (typeof def.code === 'string') return def.code
  if (def.options !== undefined) return JSON.stringify(def.options, null, 2)
  if (def.option !== undefined) return JSON.stringify(def.option, null, 2)
  return ''
}

export interface SidecarLoaderOptions {
  /** Defaults to `DATA_FILES.chartsDir`. */
  dir?: string
  /** Base-path resolver (vitepress `withBase`). Defaults to identity. */
  withBase?: (path: string) => string
  /** Defaults to the global `fetch` at call time. */
  fetch?: typeof fetch
  /**
   * P3b: prefix of the page being shown (`''` or `/_access/<tier>`, see access/paths.ts `tierAssetPrefix`), put in front of
   * `dir`. Read on every call, because the page changes under a single-page navigation. Default: no prefix.
   */
  prefix?: () => string
  /** Maximum cached sidecar payloads in LRU pool. Defaults to `12`. */
  maxEntries?: number
  /** Register with central `reclamationManager` as `'charts.sidecar'`. Defaults to `true`. */
  registerPool?: boolean
  /** Clock override for deterministic testing. */
  now?: () => number
}

export interface SidecarLoader {
  load(lecture: string): Promise<SidecarData | null>
  url(lecture: string): string
  has(lecture: string): boolean
  clear(): void
  readonly size: number
}

function isSidecarData(v: unknown): v is SidecarData {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function estimateSidecarBytes(data: SidecarData): number {
  try {
    return JSON.stringify(data).length * 2
  } catch {
    return 0
  }
}

export function createSidecarLoader(opts: SidecarLoaderOptions = {}): SidecarLoader {
  const dir = (opts.dir ?? DATA_FILES.chartsDir).replace(/\/+$/, '')
  const resolve = opts.withBase ?? ((p: string) => p)
  const maxEntries = opts.maxEntries ?? 12
  const pool = new ReclaimablePool<string, SidecarData>({
    id: 'charts.sidecar',
    maxEntries,
    sizeOf: estimateSidecarBytes,
    now: opts.now,
  })
  const inflight = new Map<string, Promise<SidecarData | null>>()

  let lastAccessVersionSeen = accessVersion()
  let clearGeneration = 0
  pool.setAccessEpoch(lastAccessVersionSeen)

  const currentPrefix = () => opts.prefix?.() ?? ''
  const cacheKeyOf = (lecture: string) => `${currentPrefix()}::${lecture}`
  const url = (lecture: string) => resolve(`${currentPrefix()}${dir}/${lecture}.json`)

  function syncAccessEpoch(): void {
    const cur = accessVersion()
    if (cur !== lastAccessVersionSeen) {
      lastAccessVersionSeen = cur
      clearGeneration++
      pool.setAccessEpoch(cur)
      pool.clear('access')
      inflight.clear()
    }
  }

  if (opts.registerPool !== false) {
    const adapter: ReclaimableAdapter = {
      id: 'charts.sidecar',
      stats: () => pool.stats(),
      trim(mode: TrimMode): number {
        if (mode === 'all' || mode === 'access') {
          clearGeneration++
          inflight.clear()
          return pool.clear(mode === 'access' ? 'access' : 'trim')
        }
        if (mode === 'idle') {
          return pool.trimTo(2, 'trim')
        }
        return pool.pruneExpired() + pool.trimTo(Math.max(2, Math.floor(maxEntries / 2)), 'trim')
      },
      onAccessChange(nextAccessEpoch: number): void {
        lastAccessVersionSeen = accessVersion()
        clearGeneration++
        pool.setAccessEpoch(nextAccessEpoch)
        pool.clear('access')
        inflight.clear()
      },
    }
    reclamationManager.register(adapter)
  }

  async function fetchOnce(lecture: string, cacheKey: string, retried = false): Promise<SidecarData | null> {
    const u = url(lecture)
    const f = opts.fetch ?? (typeof fetch === 'function' ? fetch : null)
    if (!f) {
      console.error('[chart] fetch unavailable:', u)
      return null
    }
    const startGen = clearGeneration
    const startVer = lastAccessVersionSeen
    try {
      const res = await f(u, { credentials: 'same-origin' })
      if (!res.ok) {
        console.error('[chart] fetch non-200:', u, res.status)
        return null
      }
      const data: unknown = await res.json()
      if (!isSidecarData(data)) {
        console.error('[chart] sidecar is not an object:', u)
        return null
      }
      syncAccessEpoch()
      if (lastAccessVersionSeen !== startVer && !retried) {
        const retryKey = cacheKeyOf(lecture)
        const hit = pool.get(retryKey)
        if (hit) return hit
        return startFetch(lecture, retryKey, true)
      }
      if (clearGeneration !== startGen || lastAccessVersionSeen !== startVer) {
        return null
      }
      pool.set(cacheKey, data)
      return data
    } catch (e) {
      console.error('[chart] fetch threw:', u, e)
      return null
    }
  }

  function startFetch(lecture: string, cacheKey: string, retried: boolean): Promise<SidecarData | null> {
    const pending = inflight.get(cacheKey)
    if (pending) return pending
    const p = fetchOnce(lecture, cacheKey, retried).finally(() => {
      if (inflight.get(cacheKey) === p) inflight.delete(cacheKey)
    })
    inflight.set(cacheKey, p)
    return p
  }

  return {
    url,
    load(lecture) {
      syncAccessEpoch()
      const cacheKey = cacheKeyOf(lecture)
      const hit = pool.get(cacheKey)
      if (hit) return Promise.resolve(hit)
      return startFetch(lecture, cacheKey, false)
    },
    has(lecture) {
      syncAccessEpoch()
      return pool.has(cacheKeyOf(lecture))
    },
    clear() {
      clearGeneration++
      pool.clear('trim')
      inflight.clear()
    },
    get size() {
      return pool.size
    },
  }
}

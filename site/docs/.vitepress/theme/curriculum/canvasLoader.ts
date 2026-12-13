/**
 * curriculum/canvasLoader.ts - lazy client loader of the pre-computed dependency canvas bundle (P4b).
 *
 * Uses dynamic `import('./canvas.data.mts')` so the canvas coordinates live in their own async chunk (never bloated into
 * lecture pages or initial atlas renders). Merges readable restricted-tier `/_access/<tier>/canvas.json` slices when
 * P3b tiers are configured; makes zero requests when no restricted tier is readable.
 */
import type { CanvasBundle, CanvasTierSlice } from '../../curriculum/canvasTypes'
import { emptyCanvasBundle, isCanvasBundle, isCanvasTierSlice } from '../../curriculum/canvasTypes'
import { fetchTierJson, tierUrl } from '../access/resolve'
import type { AccessDeps, AccessResult } from '../access/resolve'
import { accessDeps, accessVersion, getAccess } from '../access/store'
import { getLocaleKeys } from '../core/locales'
import { POOL_DEFAULTS, ReclaimablePool, reclamationManager, type ReclaimableAdapter, type TrimMode } from '../core/reclamation'
import { isHome } from '../core/route'
import { composeCanvas } from './canvasCompose'

export interface CanvasLoadDeps {
  inline: () => Promise<CanvasBundle>
  access: () => Promise<AccessResult>
  http: () => AccessDeps | null
}

async function loadInlineCanvas(deps: Pick<CanvasLoadDeps, 'inline'>): Promise<CanvasBundle> {
  try {
    const b = await deps.inline()
    return isCanvasBundle(b) ? b : emptyCanvasBundle()
  } catch {
    return emptyCanvasBundle()
  }
}

async function loadCanvasSlices(deps: Pick<CanvasLoadDeps, 'access' | 'http'>): Promise<CanvasTierSlice[]> {
  const access = await deps.access()
  if (access.tiers.length === 0) return []
  const http = deps.http()
  if (!http) return []
  const parts = await Promise.all(
    access.tiers.map(async (t) => {
      const json = await fetchTierJson(http, tierUrl(http, t.id, 'canvas.json'))
      return isCanvasTierSlice(json) && json.tier === t.id ? json : null
    }),
  )
  return parts.filter((s): s is CanvasTierSlice => s !== null)
}

export async function loadCanvasWith(
  deps: CanvasLoadDeps,
  mergedEdges: ReadonlyArray<readonly [string, string]>,
): Promise<CanvasBundle> {
  const [inline, slices] = await Promise.all([loadInlineCanvas(deps), loadCanvasSlices(deps)])
  return composeCanvas(inline, slices, mergedEdges)
}

const realDeps: CanvasLoadDeps = {
  inline: () => import('./canvas.data.mts').then((m) => m.data),
  access: () => getAccess(),
  http: () => accessDeps(),
}

export const CANVAS_ROUTE_GRACE_MS = 60_000

interface CachedCanvasEntry {
  access: AccessResult
  bundle: CanvasBundle
}

function estimateCanvasBytes(bundle: CanvasBundle): number {
  try {
    return JSON.stringify(bundle).length * 2
  } catch {
    return 0
  }
}

const canvasPool = new ReclaimablePool<string, CachedCanvasEntry>({
  id: 'canvas',
  maxEntries: POOL_DEFAULTS.canvas.maxEntries,
  sizeOf: (entry) => estimateCanvasBytes(entry.bundle),
})
const inflightCanvas = new Map<string, { access: AccessResult; promise: Promise<CanvasBundle> }>()

let lastAccessVersionSeen = accessVersion()
let clearGeneration = 0
let canvasGraceTimer: ReturnType<typeof setTimeout> | null = null
let currentRoutePath: string | null = null
canvasPool.setAccessEpoch(lastAccessVersionSeen)

function isHomeRoute(p: string): boolean {
  return isHome(p, '/', getLocaleKeys())
}

function cancelCanvasGraceTimer(): void {
  if (canvasGraceTimer !== null) {
    clearTimeout(canvasGraceTimer)
    canvasGraceTimer = null
  }
}

function clearCanvasCache(reason: 'access' | 'trim' | 'route' = 'trim'): number {
  clearGeneration++
  inflightCanvas.clear()
  return canvasPool.clear(reason)
}

function syncAccessEpoch(epoch: number): void {
  if (epoch !== lastAccessVersionSeen) {
    cancelCanvasGraceTimer()
    lastAccessVersionSeen = epoch
    canvasPool.setAccessEpoch(epoch)
    clearCanvasCache('access')
  }
}

const canvasReclaimAdapter: ReclaimableAdapter = {
  id: 'canvas',
  stats: () => canvasPool.stats(),
  trim(mode: TrimMode): number {
    if (mode === 'all' || mode === 'access') {
      cancelCanvasGraceTimer()
      return clearCanvasCache(mode === 'access' ? 'access' : 'trim')
    }
    if (mode === 'idle') {
      const onHome =
        currentRoutePath !== null
          ? isHomeRoute(currentRoutePath)
          : typeof window !== 'undefined' && isHomeRoute(window.location.pathname)
      if (!onHome) {
        cancelCanvasGraceTimer()
        return clearCanvasCache('trim')
      }
      return canvasPool.pruneExpired()
    }
    return canvasPool.pruneExpired()
  },
  onRouteLeave(fromPath: string | null, toPath: string): void {
    currentRoutePath = toPath
    if (isHomeRoute(toPath)) {
      cancelCanvasGraceTimer()
      return
    }
    if (
      fromPath !== null &&
      isHomeRoute(fromPath) &&
      (canvasPool.size > 0 || inflightCanvas.size > 0) &&
      canvasGraceTimer === null
    ) {
      canvasGraceTimer = setTimeout(() => {
        canvasGraceTimer = null
        clearCanvasCache('route')
      }, CANVAS_ROUTE_GRACE_MS)
    }
  },
  onAccessChange(nextAccessEpoch: number): void {
    cancelCanvasGraceTimer()
    lastAccessVersionSeen = accessVersion()
    canvasPool.setAccessEpoch(nextAccessEpoch)
    clearCanvasCache('access')
  },
}
reclamationManager.register(canvasReclaimAdapter)

export async function loadCanvas(mergedEdges: ReadonlyArray<readonly [string, string]>): Promise<CanvasBundle> {
  const access = await getAccess()
  const epoch = accessVersion()
  syncAccessEpoch(epoch)

  const key = `${epoch}::${mergedEdges.length}`
  const hit = canvasPool.get(key)
  if (hit) {
    if (hit.access === access) return hit.bundle
    canvasPool.evict(key, 'access')
  }

  const pending = inflightCanvas.get(key)
  if (pending && pending.access === access) return pending.promise

  const startGen = clearGeneration
  const promise = loadCanvasWith({ ...realDeps, access: () => Promise.resolve(access) }, mergedEdges)
    .then((bundle) => {
      if (clearGeneration === startGen && accessVersion() === epoch) {
        canvasPool.set(key, { access, bundle })
      }
      return bundle
    })
    .finally(() => {
      if (inflightCanvas.get(key)?.promise === promise) {
        inflightCanvas.delete(key)
      }
    })
  inflightCanvas.set(key, { access, promise })
  return promise
}

export function __resetCanvasCacheForTests(): void {
  cancelCanvasGraceTimer()
  clearCanvasCache('trim')
  currentRoutePath = null
  lastAccessVersionSeen = accessVersion()
  canvasPool.setAccessEpoch(lastAccessVersionSeen)
}

/**
 * core/reclamation.ts — central runtime resource reclamation & observability (Phase 2 W4).
 *
 *   - ReclaimablePool<K, V>: Map-ordered LRU with entry cap, optional byte cap, idle TTL, and hit/miss/eviction stats.
 *   - ReclamationManager: central coordinator for all 7 bounded runtime pools, route-leave hooks, synchronous
 *     accessVersion sweeps, background visibilitychange trims, and `__LECTURE_DEBUG__.panel('memory')`.
 *   - reclamationAppFeature: AppFeature installed once per app lifetime (1 visibilitychange listener + subscribeAccess,
 *     zero `unload` listeners so browser BFCache stays intact).
 *
 * SSR-safe: nothing touches `window` or `document` at import time.
 */
import type { AppFeature } from './types'
import { accessVersion, subscribeAccess } from '../access/store'
import { registerDebugPanel } from '../debug/registry'

export type TrimMode = 'soft' | 'idle' | 'access' | 'all'

export type PoolId =
  | 'charts.sidecar'
  | 'search.shards'
  | 'curriculum'
  | 'canvas'
  | 'concepts.hover'
  | 'ai.highlight'
  | 'ai.sessions'

export type EvictReason = 'lru' | 'bytes' | 'ttl' | 'trim' | 'access' | 'route'

export interface PoolStats {
  entries: number
  maxEntries: number
  approxBytes: number
  maxBytes: number | null
  hits: number
  misses: number
  evictions: number
  accessEpoch: number
  memoryFallbackEntries?: number
  memoryFallbackBytes?: number
}

export interface ReclaimableAdapter {
  readonly id: PoolId
  stats(): PoolStats
  trim(mode: TrimMode): number
  onRouteLeave?(fromPath: string | null, toPath: string): void
  onAccessChange?(nextAccessEpoch: number): void
}

export interface PoolOptions<K, V> {
  id: PoolId
  maxEntries: number
  maxBytes?: number | null
  idleTtlMs?: number | null
  sizeOf?: (value: V, key: K) => number
  onEvict?: (key: K, value: V, reason: EvictReason) => void
  now?: () => number
}

export interface MemoryManagerStats {
  accessEpoch: number
  routeLeaves: number
  trims: number
  hiddenTrims: number
}

export interface MemoryDebugSnapshot {
  manager: MemoryManagerStats
  pools: Record<PoolId, PoolStats>
}

export const HIDDEN_TRIM_DELAY_MS = 60_000

export const ALL_POOL_IDS: readonly PoolId[] = [
  'charts.sidecar',
  'search.shards',
  'curriculum',
  'canvas',
  'concepts.hover',
  'ai.highlight',
  'ai.sessions',
] as const

export const POOL_DEFAULTS: Record<PoolId, { maxEntries: number; maxBytes: number | null }> = {
  'charts.sidecar': { maxEntries: 12, maxBytes: null },
  'search.shards': { maxEntries: 24, maxBytes: 4 * 1024 * 1024 },
  curriculum: { maxEntries: 2, maxBytes: null },
  canvas: { maxEntries: 1, maxBytes: null },
  'concepts.hover': { maxEntries: 1, maxBytes: null },
  'ai.highlight': { maxEntries: 128, maxBytes: 512 * 1024 },
  'ai.sessions': { maxEntries: 50, maxBytes: null },
}

interface PoolEntry<V> {
  value: V
  bytes: number
  lastAccess: number
}

export class ReclaimablePool<K, V> {
  readonly id: PoolId
  readonly maxEntries: number
  readonly maxBytes: number | null
  readonly idleTtlMs: number | null

  private readonly map = new Map<K, PoolEntry<V>>()
  private readonly sizeOf: (value: V, key: K) => number
  private readonly onEvict?: (key: K, value: V, reason: EvictReason) => void
  private readonly now: () => number

  private approxBytes = 0
  private hits = 0
  private misses = 0
  private evictions = 0
  private accessEpoch = 0

  constructor(options: PoolOptions<K, V>) {
    this.id = options.id
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries))
    this.maxBytes =
      options.maxBytes === undefined || options.maxBytes === null
        ? null
        : Math.max(0, Math.floor(options.maxBytes))
    this.idleTtlMs =
      options.idleTtlMs === undefined || options.idleTtlMs === null
        ? null
        : Math.max(0, Math.floor(options.idleTtlMs))
    this.sizeOf = options.sizeOf ?? (() => 0)
    this.onEvict = options.onEvict
    this.now = options.now ?? (() => Date.now())
  }

  private isExpired(entry: PoolEntry<V>, nowTs: number): boolean {
    return this.idleTtlMs !== null && this.idleTtlMs > 0 && nowTs - entry.lastAccess >= this.idleTtlMs
  }

  private evictEntry(key: K, entry: PoolEntry<V>, reason: EvictReason): void {
    this.map.delete(key)
    this.approxBytes = Math.max(0, this.approxBytes - entry.bytes)
    this.evictions += 1
    this.onEvict?.(key, entry.value, reason)
  }

  get size(): number {
    return this.map.size
  }

  setAccessEpoch(epoch: number): void {
    this.accessEpoch = epoch
  }

  /** Read without updating LRU order, TTL eviction, or hit/miss counters. */
  peek(key: K): V | undefined {
    return this.map.get(key)?.value
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) {
      this.misses += 1
      return undefined
    }
    const ts = this.now()
    if (this.isExpired(entry, ts)) {
      this.evictEntry(key, entry, 'ttl')
      this.misses += 1
      return undefined
    }
    // Refresh Map insertion order (MRU at tail)
    this.map.delete(key)
    entry.lastAccess = ts
    this.map.set(key, entry)
    this.hits += 1
    return entry.value
  }

  has(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    if (this.isExpired(entry, this.now())) {
      this.evictEntry(key, entry, 'ttl')
      return false
    }
    return true
  }

  set(key: K, value: V): void {
    const ts = this.now()
    const rawBytes = this.sizeOf(value, key)
    const bytes = Number.isFinite(rawBytes) && rawBytes > 0 ? Math.round(rawBytes) : 0

    const prev = this.map.get(key)
    if (prev) {
      this.map.delete(key)
      this.approxBytes = Math.max(0, this.approxBytes - prev.bytes)
    }

    this.map.set(key, { value, bytes, lastAccess: ts })
    this.approxBytes += bytes

    while (this.map.size > this.maxEntries) {
      const oldest = this.map.entries().next()
      if (oldest.done) break
      this.evictEntry(oldest.value[0], oldest.value[1], 'lru')
    }

    if (this.maxBytes !== null) {
      while (this.approxBytes > this.maxBytes && this.map.size > 0) {
        const oldest = this.map.entries().next()
        if (oldest.done) break
        this.evictEntry(oldest.value[0], oldest.value[1], 'bytes')
      }
    }
  }

  delete(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    this.map.delete(key)
    this.approxBytes = Math.max(0, this.approxBytes - entry.bytes)
    return true
  }

  evict(key: K, reason: EvictReason = 'trim'): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    this.evictEntry(key, entry, reason)
    return true
  }

  clear(reason: EvictReason = 'trim'): number {
    if (this.map.size === 0) return 0
    const entries = [...this.map.entries()]
    let count = 0
    for (const [k, entry] of entries) {
      if (this.map.get(k) !== entry) continue
      this.evictEntry(k, entry, reason)
      count += 1
    }
    return count
  }

  pruneExpired(nowTs: number = this.now()): number {
    if (this.idleTtlMs === null || this.idleTtlMs <= 0 || this.map.size === 0) return 0
    let evicted = 0
    for (const [k, entry] of [...this.map.entries()]) {
      if (this.isExpired(entry, nowTs)) {
        this.evictEntry(k, entry, 'ttl')
        evicted += 1
      }
    }
    return evicted
  }

  trimTo(targetEntries: number, reason: EvictReason = 'trim'): number {
    const cap = Math.max(0, Math.floor(targetEntries))
    let evicted = 0
    while (this.map.size > cap) {
      const oldest = this.map.entries().next()
      if (oldest.done) break
      this.evictEntry(oldest.value[0], oldest.value[1], reason)
      evicted += 1
    }
    return evicted
  }

  keys(): IterableIterator<K> {
    return this.map.keys()
  }

  *values(): IterableIterator<V> {
    for (const entry of this.map.values()) {
      yield entry.value
    }
  }

  *entries(): IterableIterator<[K, V]> {
    for (const [k, entry] of this.map.entries()) {
      yield [k, entry.value]
    }
  }

  stats(): PoolStats {
    return {
      entries: this.map.size,
      maxEntries: this.maxEntries,
      approxBytes: this.approxBytes,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      accessEpoch: this.accessEpoch,
    }
  }
}

function emptyPoolStats(id: PoolId, accessEpoch: number): PoolStats {
  const def = POOL_DEFAULTS[id]
  return {
    entries: 0,
    maxEntries: def.maxEntries,
    approxBytes: 0,
    maxBytes: def.maxBytes,
    hits: 0,
    misses: 0,
    evictions: 0,
    accessEpoch,
  }
}

function isPoolId(name: string): name is PoolId {
  return (ALL_POOL_IDS as readonly string[]).includes(name)
}

export class ReclamationManager {
  private readonly adapters = new Map<PoolId, ReclaimableAdapter>()
  private accessEpoch = 0
  private routeLeaves = 0
  private trims = 0
  private hiddenTrims = 0

  register(adapter: ReclaimableAdapter): () => void {
    this.adapters.set(adapter.id, adapter)
    return () => {
      if (this.adapters.get(adapter.id) === adapter) {
        this.adapters.delete(adapter.id)
      }
    }
  }

  unregister(id: PoolId, adapter?: ReclaimableAdapter): void {
    if (!adapter || this.adapters.get(id) === adapter) {
      this.adapters.delete(id)
    }
  }

  hasAdapter(id: PoolId): boolean {
    return this.adapters.has(id)
  }

  getAccessEpoch(): number {
    return this.accessEpoch
  }

  trim(mode: TrimMode = 'soft'): number {
    this.trims += 1
    let evicted = 0
    for (const adapter of this.adapters.values()) {
      try {
        evicted += adapter.trim(mode)
      } catch {
        // isolate failing pool adapters so one error never aborts reclamation
      }
    }
    return evicted
  }

  recordHiddenTrim(): number {
    this.hiddenTrims += 1
    return this.trim('idle')
  }

  evictPool(name: string): PoolStats {
    if (!isPoolId(name)) {
      throw new Error(`[reclamation] unknown pool "${name}"`)
    }
    const adapter = this.adapters.get(name)
    if (!adapter) {
      return emptyPoolStats(name, this.accessEpoch)
    }
    adapter.trim('all')
    return adapter.stats()
  }

  onRouteLeave(fromPath: string | null, toPath: string): void {
    this.routeLeaves += 1
    for (const adapter of this.adapters.values()) {
      try {
        adapter.onRouteLeave?.(fromPath, toPath)
      } catch {
        // isolate route-leave adapter errors
      }
    }
  }

  onAccessChange(nextAccessEpoch: number): void {
    this.accessEpoch = nextAccessEpoch
    for (const adapter of this.adapters.values()) {
      try {
        adapter.onAccessChange?.(nextAccessEpoch)
      } catch {
        // isolate access-change adapter errors
      }
    }
  }

  describe(): MemoryDebugSnapshot {
    const pools = {} as Record<PoolId, PoolStats>
    for (const id of ALL_POOL_IDS) {
      const adapter = this.adapters.get(id)
      if (!adapter) {
        pools[id] = emptyPoolStats(id, this.accessEpoch)
        continue
      }
      try {
        pools[id] = adapter.stats()
      } catch {
        pools[id] = emptyPoolStats(id, this.accessEpoch)
      }
    }
    return {
      manager: {
        accessEpoch: this.accessEpoch,
        routeLeaves: this.routeLeaves,
        trims: this.trims,
        hiddenTrims: this.hiddenTrims,
      },
      pools,
    }
  }

  resetForTests(): void {
    this.adapters.clear()
    this.accessEpoch = 0
    this.routeLeaves = 0
    this.trims = 0
    this.hiddenTrims = 0
  }
}

export function createReclamationManager(): ReclamationManager {
  return new ReclamationManager()
}

export const reclamationManager = createReclamationManager()

function parseTrimMode(arg: unknown): TrimMode {
  if (arg === 'soft' || arg === 'idle' || arg === 'access' || arg === 'all') return arg
  return 'soft'
}

registerDebugPanel('memory', {
  describe: () => reclamationManager.describe(),
  actions: {
    trim: (mode?: unknown) => reclamationManager.trim(parseTrimMode(mode)),
    evictPool: (name: unknown) => reclamationManager.evictPool(String(name ?? '')),
  },
})

/**
 * Installed once per app lifetime (client only) via `createLifecycle(..., [..., reclamationAppFeature])`.
 * Registers a single `visibilitychange` listener (no `unload` listener, preserving BFCache) and
 * subscribes synchronously to `accessVersion()` updates.
 */
export const reclamationAppFeature: AppFeature = {
  id: 'reclamation',
  install(signal: AbortSignal) {
    let hiddenTimer: ReturnType<typeof setTimeout> | null = null

    const clearHiddenTimer = () => {
      if (hiddenTimer !== null) {
        clearTimeout(hiddenTimer)
        hiddenTimer = null
      }
    }

    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || signal.aborted) return
      if (document.visibilityState === 'hidden') {
        if (hiddenTimer === null) {
          hiddenTimer = setTimeout(() => {
            hiddenTimer = null
            if (signal.aborted) return
            if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') return
            reclamationManager.recordHiddenTrim()
          }, HIDDEN_TRIM_DELAY_MS)
        }
      } else {
        clearHiddenTimer()
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange, { signal })
    }

    const unsubscribeAccess = subscribeAccess(() => {
      reclamationManager.onAccessChange(accessVersion())
    })

    signal.addEventListener(
      'abort',
      () => {
        clearHiddenTimer()
        unsubscribeAccess()
      },
      { once: true },
    )
  },
}

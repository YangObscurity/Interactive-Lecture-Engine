// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALL_POOL_IDS,
  HIDDEN_TRIM_DELAY_MS,
  POOL_DEFAULTS,
  ReclaimablePool,
  createReclamationManager,
  reclamationAppFeature,
  reclamationManager,
  type PoolStats,
} from '../../docs/.vitepress/theme/core/reclamation'
import { configureAccess, getAccess, invalidateAccess } from '../../docs/.vitepress/theme/access/store'
import { __setDevForTests, exposeDebug, teardownDebug } from '../../docs/.vitepress/theme/debug/registry'
import {
  configureConceptsRuntime,
  ensureHoverSummariesLoaded,
  resetConceptRuntimeForTest,
} from '../../docs/.vitepress/theme/reading/concepts'
import { createProgressStore } from '../../docs/.vitepress/theme/progress/progressStore'
import type { SeedData } from '../../docs/.vitepress/theme/progress/seed'
import type { SessionState } from '../../docs/.vitepress/theme/auth/session'
import { NeonRepository } from '../../docs/.vitepress/theme/components/ai/neonRepository'
import {
  createSessionStore,
  type SessionRepoLike,
} from '../../docs/.vitepress/theme/components/ai/sessionStore'
import { MemoryStorage, ScriptedBackend, FakeClock, FakeLocks, FakeScheduler, rec } from './progress-helpers'

class LocalMemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length(): number {
    return this.map.size
  }
  clear(): void {
    this.map.clear()
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
  [name: string]: unknown
}

if (typeof globalThis.localStorage === 'undefined' || globalThis.localStorage === null) {
  Object.defineProperty(globalThis, 'localStorage', { value: new LocalMemoryStorage(), configurable: true, writable: true })
}

beforeEach(() => {
  localStorage.clear()
  teardownDebug()
  __setDevForTests(null)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  teardownDebug()
  __setDevForTests(null)
  configureAccess({ siteData: { value: {} }, withBase: (p) => p })
  resetConceptRuntimeForTest()
})

describe('ReclaimablePool', () => {
  it('enforces Map-ordered LRU eviction, hit/miss stats, and refreshes recency on get()', () => {
    const evicted: Array<{ key: string; reason: string }> = []
    const pool = new ReclaimablePool<string, string>({
      id: 'charts.sidecar',
      maxEntries: 2,
      sizeOf: (v) => v.length * 2,
      onEvict: (key, _val, reason) => evicted.push({ key, reason }),
    })

    pool.set('a', '1234')
    pool.set('b', '5678')
    expect(pool.get('a')).toBe('1234') // promotes 'a' to MRU
    expect(pool.get('missing')).toBeUndefined()
    pool.set('c', '90') // must evict 'b'

    expect(pool.has('a')).toBe(true)
    expect(pool.has('b')).toBe(false)
    expect(pool.has('c')).toBe(true)
    expect(evicted).toEqual([{ key: 'b', reason: 'lru' }])
    expect(pool.stats()).toMatchObject({
      entries: 2,
      maxEntries: 2,
      approxBytes: (4 + 2) * 2,
      hits: 1,
      misses: 1,
      evictions: 1,
    })
  })

  it('enforces maxBytes budget by evicting oldest entries', () => {
    const reasons: string[] = []
    const pool = new ReclaimablePool<string, number>({
      id: 'search.shards',
      maxEntries: 10,
      maxBytes: 100,
      sizeOf: (v) => v,
      onEvict: (_k, _v, r) => reasons.push(r),
    })

    pool.set('k1', 40)
    pool.set('k2', 40)
    pool.set('k3', 40) // total 120 > 100 -> evicts k1 -> total 80
    expect(pool.has('k1')).toBe(false)
    expect(pool.has('k2')).toBe(true)
    expect(pool.has('k3')).toBe(true)
    expect(reasons).toEqual(['bytes'])
    expect(pool.stats().approxBytes).toBe(80)
  })

  it('expires entries past idleTtlMs via get(), has(), and pruneExpired()', () => {
    let nowMs = 1_000
    const pool = new ReclaimablePool<string, string>({
      id: 'search.shards',
      maxEntries: 10,
      idleTtlMs: 120_000,
      now: () => nowMs,
    })

    pool.set('s1', 'one')
    nowMs += 60_000
    pool.set('s2', 'two')
    nowMs += 60_000 // s1 is 120_000ms old (expired), s2 is 60_000ms old

    expect(pool.has('s1')).toBe(false)
    expect(pool.get('s2')).toBe('two')
    nowMs += 120_000
    expect(pool.pruneExpired()).toBe(1)
    expect(pool.size).toBe(0)
    expect(pool.stats().evictions).toBe(2)
  })
})

describe('ReclamationManager & __LECTURE_DEBUG__.panel("memory")', () => {
  it('always emits all 7 PoolId keys with exact defaults even before lazy adapters register', () => {
    const mgr = createReclamationManager()
    const snap = mgr.describe()
    expect(Object.keys(snap.pools)).toEqual([...ALL_POOL_IDS])
    for (const id of ALL_POOL_IDS) {
      expect(snap.pools[id]).toEqual({
        entries: 0,
        maxEntries: POOL_DEFAULTS[id].maxEntries,
        approxBytes: 0,
        maxBytes: POOL_DEFAULTS[id].maxBytes,
        hits: 0,
        misses: 0,
        evictions: 0,
        accessEpoch: 0,
      })
    }
    expect(snap.manager).toEqual({
      accessEpoch: 0,
      routeLeaves: 0,
      trims: 0,
      hiddenTrims: 0,
    })
  })

  it('exposes memory debug panel with trim() and evictPool() actions', () => {
    __setDevForTests(true)
    const pool = new ReclaimablePool<string, string>({
      id: 'curriculum',
      maxEntries: 2,
      sizeOf: (v) => v.length,
    })
    pool.set('0::root', 'data1')
    pool.set('0::en', 'data2')
    const off = reclamationManager.register({
      id: 'curriculum',
      stats: () => pool.stats(),
      trim: (mode) => (mode === 'all' || mode === 'idle' ? pool.clear('trim') : 0),
    })

    try {
      const dbg = exposeDebug()!
      expect(dbg.panels()).toContain('memory')
      const before = dbg.panel('memory') as { pools: Record<string, PoolStats> }
      expect(Object.keys(before.pools)).toEqual([...ALL_POOL_IDS])
      expect(before.pools.curriculum?.entries).toBe(2)

      const evictedStats = dbg.run('memory', 'evictPool', 'curriculum') as PoolStats
      expect(evictedStats.entries).toBe(0)
      expect(evictedStats.evictions).toBe(2)

      pool.set('0::root', 'data3')
      expect(dbg.run('memory', 'trim', 'idle')).toBeGreaterThanOrEqual(1)
    } finally {
      off()
    }
  })
})

describe('reclamationAppFeature', () => {
  it('installs visibilitychange (60s hidden trim, cancelled on visible/abort) and synchronous accessVersion subscription', async () => {
    vi.useFakeTimers()
    const addDocSpy = vi.spyOn(document, 'addEventListener')
    const addWinSpy = vi.spyOn(window, 'addEventListener')

    const pool = new ReclaimablePool<string, string>({ id: 'canvas', maxEntries: 1 })
    pool.set('0::10', 'bundle')
    let accessNotifications = 0
    const offAdapter = reclamationManager.register({
      id: 'canvas',
      stats: () => pool.stats(),
      trim: (mode) => (mode === 'idle' || mode === 'all' ? pool.clear('trim') : 0),
      onAccessChange: (epoch) => {
        accessNotifications += 1
        pool.setAccessEpoch(epoch)
        pool.clear('access')
      },
    })

    const ac = new AbortController()
    try {
      reclamationAppFeature.install(ac.signal)

      // Exactly 1 visibilitychange listener on document, 0 unload/pagehide listeners
      expect(addDocSpy.mock.calls.filter((c) => c[0] === 'visibilitychange')).toHaveLength(1)
      expect(addWinSpy.mock.calls.filter((c) => c[0] === 'unload' || c[0] === 'pagehide')).toHaveLength(0)

      // Hidden < 60s then back to visible cancels timer
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(HIDDEN_TRIM_DELAY_MS - 1_000)
      expect(pool.size).toBe(1)

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(pool.size).toBe(1)

      // Hidden >= 60s runs trim('idle') & increments hiddenTrims
      const beforeHiddenTrims = reclamationManager.describe().manager.hiddenTrims
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(HIDDEN_TRIM_DELAY_MS)
      expect(pool.size).toBe(0)
      expect(reclamationManager.describe().manager.hiddenTrims).toBe(beforeHiddenTrims + 1)

      // Synchronous accessVersion change triggers onAccessChange
      pool.set('0::11', 'bundle2')
      const siteObj = { themeConfig: { lectureAccess: { inlineTier: 'public', tiers: ['vip'] } } }
      configureAccess({
        siteData: { value: siteObj },
        withBase: (p) => p,
        fetch: (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch,
      })
      await getAccess()
      expect(accessNotifications).toBe(1)
      expect(pool.size).toBe(0)

      // Abort cancels pending hidden timer and unsubscribes access
      document.dispatchEvent(new Event('visibilitychange'))
      ac.abort()
      await vi.advanceTimersByTimeAsync(HIDDEN_TRIM_DELAY_MS * 2)
      invalidateAccess()
      await getAccess()
      expect(accessNotifications).toBe(1)
    } finally {
      ac.abort()
      offAdapter()
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    }
  })
})

describe('concepts.hover pool & 300s route-leave grace timer', () => {
  it('versions hoverCache by accessVersion, clears on access change, and evicts 300s after leaving lecture/concept routes', async () => {
    vi.useFakeTimers()
    resetConceptRuntimeForTest()

    let fetchCount = 0
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/__lecture/api/')) {
        return new Response('not found', { status: 404 })
      }
      fetchCount += 1
      return new Response(
        JSON.stringify({
          v: 1,
          tier: 'public',
          items: {
            ohm: { slug: 'ohm', term: 'Ohm', summary: `summary-${fetchCount}` },
          },
        }),
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchSpy)

    configureAccess({
      siteData: { value: {} },
      withBase: (p) => p,
      fetch: (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch,
    })
    configureConceptsRuntime({ base: '/', siteData: () => ({}) })

    const first = await ensureHoverSummariesLoaded()
    expect(first.ohm?.summary).toBe('summary-1')
    expect(fetchSpy).toHaveBeenCalledWith('/concepts-hover.json', expect.objectContaining({ credentials: 'same-origin' }))
    expect(reclamationManager.describe().pools['concepts.hover'].entries).toBe(1)
    expect(reclamationManager.describe().pools['concepts.hover'].approxBytes).toBeGreaterThan(0)

    // Leave lecture -> start 300_000ms timer -> re-enter concept route cancels timer
    reclamationManager.onRouteLeave('/mea/L01', '/')
    await vi.advanceTimersByTimeAsync(200_000)
    expect(reclamationManager.describe().pools['concepts.hover'].entries).toBe(1)
    reclamationManager.onRouteLeave('/', '/concepts/ohm')
    await vi.advanceTimersByTimeAsync(200_000)
    expect(reclamationManager.describe().pools['concepts.hover'].entries).toBe(1)

    // Leave lecture/concept route and stay off for 300_000ms -> evicted
    reclamationManager.onRouteLeave('/concepts/ohm', '/')
    await vi.advanceTimersByTimeAsync(300_000)
    const afterRouteEvict = reclamationManager.describe().pools['concepts.hover']
    expect(afterRouteEvict.entries).toBe(0)
    expect(afterRouteEvict.evictions).toBeGreaterThanOrEqual(1)

    // Re-load and verify synchronous clear on accessVersion change
    const second = await ensureHoverSummariesLoaded()
    expect(second.ohm?.summary).toBe('summary-2')

    const siteWithTier = { themeConfig: { lectureAccess: { inlineTier: 'public', tiers: ['vip'] } } }
    configureAccess({
      siteData: { value: siteWithTier },
      withBase: (p) => p,
      fetch: (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch,
    })
    await getAccess() // bumps accessVersion to 1
    const third = await ensureHoverSummariesLoaded()
    expect(third.ohm?.summary).toBe('summary-3')
  })
})

describe('progressStore raw baseSeedData release', () => {
  it('indexes seed without retaining baseSeedData and cleanly strips extraSeed on identity switch', async () => {
    const clock = new FakeClock()
    const storage = new MemoryStorage()
    const backend = new ScriptedBackend('rest', clock)
    const listeners = new Set<(s: SessionState) => void>()

    let seedObj: SeedData | null = {
      version: 'v1',
      records: [rec('g01-l01', 'completed')],
    }
    const store = createProgressStore({
      backend,
      storage,
      now: clock.now,
      locks: new FakeLocks(),
      scheduler: new FakeScheduler(),
      target: null,
      subscribeSession: (l) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      getSession: async () => ({
        status: 'authenticated',
        user: { id: 'alice', name: 'Alice', email: null },
        roles: [],
        groups: [],
        logoutUrl: null,
      }),
      loadSeed: async () => {
        const s = seedObj!
        seedObj = null
        return s
      },
    })

    await store.load()
    store.extendSeed({ version: 'tier', records: [rec('g09-l01', 'completed')] })
    expect(store.statusOf('g01-l01')).toBe('completed')
    expect(store.statusOf('g09-l01')).toBe('completed')

    // Identity switch (logout) must strip extraSeed ('g09-l01') while keeping base seed ('g01-l01')
    for (const l of listeners) l({ status: 'anonymous', source: 'server' })
    expect(store.statusOf('g01-l01')).toBe('completed')
    expect(store.statusOf('g09-l01')).toBe('not_started')
    store.destroy()
  })
})

describe('neonRepository LocalStorageAdapter memoryFallback discipline', () => {
  it('keeps memoryFallback at 0 entries when localStorage.setItem succeeds and falls back only on throw', async () => {
    const repo = new NeonRepository({ storagePrefix: 'test_neon_' })
    const stubFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: 's1',
            lecture_id: 'g01-l01',
            group_id: 'g01',
            title: 'Session 1',
            is_archived: false,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        ]),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', stubFetch)

    await repo.getSessions('g01-l01')
    expect(repo.memoryStats()).toEqual({ entries: 0, approxBytes: 0 })
    expect(localStorage.getItem('test_neon_sessions_g01-l01')).toContain('s1')

    // Simulate quota error in localStorage.setItem -> writes into memoryFallback
    const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    await repo.getSessions('g01-l02')
    expect(repo.memoryStats().entries).toBeGreaterThan(0)

    // Subsequent working write clears stale fallback for that key
    setSpy.mockRestore()
    repo.clearMemoryFallback()
    expect(repo.memoryStats().entries).toBe(0)

    // QuotaExceededError on an existing localStorage key must read newer memoryFallback rather than stale localStorage
    localStorage.setItem(
      'test_neon_sessions_g01-l03',
      JSON.stringify([
        {
          id: 'old-s3',
          lecture_id: 'g01-l03',
          group_id: 'g01',
          title: 'Old Session',
          is_archived: false,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ]),
    )
    const msgKey = 'test_neon_messages_new-s3'
    localStorage.setItem(
      msgKey,
      JSON.stringify([
        {
          id: 'm1',
          session_id: 'new-s3',
          role: 'user',
          content: 'old-msg',
          selected_context: null,
          model: 'proxy',
          prompt_tokens: 0,
          completion_tokens: 0,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ]),
    )
    const setQuotaSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(typeof init?.body === 'string' ? init.body : '{}', { status: 200 }),
      ),
    )
    await repo.appendMessage({ id: 'm2', session_id: 'new-s3', role: 'assistant', content: 'newer-fallback-msg' })
    expect(repo.memoryStats().entries).toBe(1)
    const cachedMsgs = await repo.getMessages('new-s3')
    expect(cachedMsgs.map((m) => m.content)).toEqual(['old-msg', 'newer-fallback-msg'])

    // Recovering localStorage on next write clears memoryFallback back to 0
    setQuotaSpy.mockRestore()
    await repo.appendMessage({ id: 'm3', session_id: 'new-s3', role: 'user', content: 'recovered-msg' })
    expect(repo.memoryStats()).toEqual({ entries: 0, approxBytes: 0 })
    expect(localStorage.getItem(msgKey)).toContain('recovered-msg')

    // clearLocalCache() removes AI session/message/checklist/legacy keys while preserving shared-prefix progress keys
    localStorage.setItem('test_neon_session_lec_new-s3', 'g01-l03')
    localStorage.setItem('test_neon_checklist_g01-l03', JSON.stringify([{ id: 'chk-1', lecture_id: 'g01-l03' }]))
    localStorage.setItem('test_neon_chk_lec_chk-1', 'g01-l03')
    localStorage.setItem('tutorial_ai_sessions_g01-l03', '[]')
    localStorage.setItem('tutorial_ai_messages_old-legacy', '[]')
    localStorage.setItem('test_neon_progress_all_map', JSON.stringify({ 'g01-l03': { status: 'completed' } }))
    localStorage.setItem('test_neon_tut_graph_ver', 'v-keep')

    let resolveInflightSessions: (res: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveInflightSessions = resolve
          }),
      ),
    )
    const inflightStale = repo.getSessions('g01-l03')
    const removed = repo.clearLocalCache()
    expect(removed).toBeGreaterThanOrEqual(7)
    expect(localStorage.getItem('test_neon_sessions_g01-l03')).toBeNull()
    expect(localStorage.getItem(msgKey)).toBeNull()
    expect(localStorage.getItem('test_neon_session_lec_new-s3')).toBeNull()
    expect(localStorage.getItem('test_neon_checklist_g01-l03')).toBeNull()
    expect(localStorage.getItem('test_neon_chk_lec_chk-1')).toBeNull()
    expect(localStorage.getItem('tutorial_ai_sessions_g01-l03')).toBeNull()
    expect(localStorage.getItem('tutorial_ai_messages_old-legacy')).toBeNull()
    expect(localStorage.getItem('test_neon_progress_all_map')).toContain('completed')
    expect(localStorage.getItem('test_neon_tut_graph_ver')).toBe('v-keep')

    // Pre-switch inflight revalidation must NOT write stale user data back into localStorage
    resolveInflightSessions(
      new Response(
        JSON.stringify([
          {
            id: 'stale-s-after-clear',
            lecture_id: 'g01-l03',
            group_id: 'g01',
            title: 'Stale',
            is_archived: false,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        ]),
        { status: 200 },
      ),
    )
    expect(await inflightStale).toEqual([])
    expect(localStorage.getItem('test_neon_sessions_g01-l03')).toBeNull()

    // Under QuotaExceededError, clearLocalCache() evicts AI memoryFallback keys via remove() without touching progress keys
    const quotaSpy2 = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(init?.method === 'POST' && typeof init?.body === 'string' ? init.body : '[]', { status: 200 }),
      ),
    )
    await repo.appendMessage({ id: 'm-fb', session_id: 'fb-sess', role: 'user', content: 'fallback-only' })
    expect(repo.memoryStats().entries).toBe(1)
    repo.clearLocalCache()
    quotaSpy2.mockRestore()
    expect(repo.memoryStats().entries).toBe(0)
    expect(await repo.getMessages('fb-sess')).toEqual([])
    expect(localStorage.getItem('test_neon_progress_all_map')).toContain('completed')
  })
})

describe('sessionStore LRU cap 50 & auth owner switch cleanup', () => {
  it('keeps persisted identity past LRU 50 eviction, preserves sessions on onAccessChange, and cancels stale loads on owner switch', async () => {
    let createCalls = 0
    let clearLocalCacheCalls = 0
    const seenSessionSkipCache: Array<boolean | undefined> = []
    const seenMessageSkipCache: Array<boolean | undefined> = []
    let resolveDelayedSessions: (list: Array<{
      id: string
      lecture_id: string
      group_id: string
      title: string
      is_archived: boolean
      created_at: string
      updated_at: string
    }>) => void = () => {}
    let delayNextGetSessions = false

    const repo: SessionRepoLike & {
      memoryStats(): { entries: number; approxBytes: number }
      clearMemoryFallback(): number
      trimMemoryFallback(maxKeep?: number): number
      clearLocalCache(): number
    } = {
      getSessions: async (_lectureId, opts) => {
        seenSessionSkipCache.push(opts?.skipCache)
        if (delayNextGetSessions) {
          delayNextGetSessions = false
          return new Promise((resolve) => {
            resolveDelayedSessions = resolve
          })
        }
        return [
          {
            id: 'persisted-old-1',
            lecture_id: 'mea-l01',
            group_id: 'mea',
            title: 'Persisted Lecture Session',
            is_archived: false,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        ]
      },
      createSession: async (p) => {
        createCalls += 1
        return {
          id: p.id || 's',
          lecture_id: p.lecture_id,
          group_id: p.group_id,
          title: p.title || 't',
          is_archived: false,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        }
      },
      updateSessionTitle: async () => true,
      getMessages: async (_sessionId, opts) => {
        seenMessageSkipCache.push(opts?.skipCache)
        return []
      },
      appendMessage: async (p) => ({
        id: p.id || 'm',
        session_id: p.session_id,
        role: p.role,
        content: p.content,
        selected_context: p.selected_context ?? null,
        model: 'test',
        prompt_tokens: 0,
        completion_tokens: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      }),
      clearSessions: async () => true,
      memoryStats: () => ({ entries: 0, approxBytes: 0 }),
      clearMemoryFallback: () => 0,
      trimMemoryFallback: () => 0,
      clearLocalCache: () => {
        clearLocalCacheCalls += 1
        return 1
      },
    }

    const sessionSubs = new Set<(s: SessionState) => void>()
    const store = createSessionStore(repo, {
      purgeOnFirstLoad: false,
      registerPool: true,
      subscribeSession: (l) => {
        sessionSubs.add(l)
        return () => sessionSubs.delete(l)
      },
      getInitialSession: () => ({
        status: 'authenticated',
        user: { id: 'alice', name: null, email: null },
        roles: [],
        groups: [],
        logoutUrl: null,
      }),
    })

    // Seed an active persisted session
    await store.loadForLecture('mea-l01')
    expect(store.activeSessionId.value).toBe('persisted-old-1')

    // Access epoch bump for the same user must retain active AI sessions
    reclamationManager.onAccessChange(3)
    expect(store.activeSessionId.value).toBe('persisted-old-1')
    expect(store.sessions.value).toHaveLength(1)

    // Insert 60 sessions (+ 1 initial persisted session = 61 total) -> LRU caps at 50 with 11 evictions
    for (let i = 1; i <= 60; i++) {
      await store.selectSession(`sess-${i}`)
      store.setConversationId(`sess-${i}`, `conv-${i}`)
    }
    const stats = reclamationManager.describe().pools['ai.sessions']
    expect(stats.maxEntries).toBe(50)
    expect(stats.entries).toBe(50)
    expect(stats.evictions).toBe(11)
    expect(stats.memoryFallbackEntries).toBe(0)
    expect(store.getConversationId('sess-1')).toBe('')
    expect(store.getConversationId('sess-60')).toBe('conv-60')

    // Re-selecting sess-1 (LRU-evicted from conversationId pool) must NOT call createSession again
    await store.selectSession('sess-1')
    const snap = store.beginTurn('mea-l01', 'mea', 'Follow-up')
    expect(snap.isDraft).toBe(false)
    await store.commitTurn({
      snapshot: snap,
      sessionTitle: 'Follow-up',
      userMessage: { id: 'u1', role: 'user', content: 'hi', createdAt: 1 },
      assistantMessage: { id: 'a1', role: 'assistant', content: 'ok', createdAt: 2 },
    })
    expect(createCalls).toBe(0)

    // In-flight loadForLecture must be discarded and ownerSwitchVersion bumped when owner changes (alice -> bob)
    delayNextGetSessions = true
    const beforeSwitchVer = store.ownerSwitchVersion.value
    const pendingLoad = store.loadForLecture('mea-l01')
    for (const l of sessionSubs) {
      l({ status: 'authenticated', user: { id: 'bob', name: null, email: null }, roles: [], groups: [], logoutUrl: null })
    }
    expect(store.ownerSwitchVersion.value).toBe(beforeSwitchVer + 1)
    expect(reclamationManager.describe().pools['ai.sessions'].entries).toBe(0)
    expect(store.getConversationId('sess-60')).toBe('')

    resolveDelayedSessions([
      {
        id: 'alice-late-sess',
        lecture_id: 'mea-l01',
        group_id: 'mea',
        title: 'Stale',
        is_archived: false,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ])
    const staleRes = await pendingLoad
    expect(staleRes.sessionId).toBe('')
    expect(store.sessions.value).toEqual([])
    expect(store.activeSessionId.value).toBe('')
    expect(clearLocalCacheCalls).toBe(1)

    // Reload immediately after owner switch uses skipCache: true, then returns to normal SWR on subsequent loads
    seenSessionSkipCache.length = 0
    seenMessageSkipCache.length = 0
    await store.loadForLecture('mea-l01')
    expect(seenSessionSkipCache[0]).toBe(true)
    expect(seenMessageSkipCache[0]).toBe(true)
    await store.loadForLecture('mea-l01')
    expect(seenSessionSkipCache[1]).toBeUndefined()
    expect(seenMessageSkipCache[1]).toBeUndefined()
  })

  it('clears early pre-auth session state and skips SWR cache when transitioning from unknown to concrete owner', async () => {
    let clearLocalCacheCalls = 0
    const seenSkipCache: Array<boolean | undefined> = []
    const sessionSubs = new Set<(s: SessionState) => void>()

    const repo: SessionRepoLike = {
      getSessions: async (_lec, opts) => {
        seenSkipCache.push(opts?.skipCache)
        return [
          {
            id: 'pre-auth-sess',
            lecture_id: 'mea-l01',
            group_id: 'mea',
            title: 'Pre-auth',
            is_archived: false,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        ]
      },
      createSession: async (p) => ({
        id: p.id || 's',
        lecture_id: p.lecture_id,
        group_id: p.group_id,
        title: p.title || 't',
        is_archived: false,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      }),
      updateSessionTitle: async () => true,
      getMessages: async () => [],
      appendMessage: async (p) => ({
        id: p.id || 'm',
        session_id: p.session_id,
        role: p.role,
        content: p.content,
        selected_context: p.selected_context ?? null,
        model: 'test',
        prompt_tokens: 0,
        completion_tokens: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      }),
      clearSessions: async () => true,
      clearLocalCache: () => {
        clearLocalCacheCalls += 1
        return 1
      },
    }

    const store = createSessionStore(repo, {
      purgeOnFirstLoad: false,
      registerPool: false,
      subscribeSession: (l) => {
        sessionSubs.add(l)
        return () => sessionSubs.delete(l)
      },
      getInitialSession: () => ({ status: 'unknown' }),
    })

    // Sidebar loads while session status is still unknown
    await store.loadForLecture('mea-l01')
    expect(store.activeSessionId.value).toBe('pre-auth-sess')
    expect(clearLocalCacheCalls).toBe(0)

    // Auth settles to concrete user bob -> must treat pre-auth activity as owner transition
    const beforeVer = store.ownerSwitchVersion.value
    for (const l of sessionSubs) {
      l({ status: 'authenticated', user: { id: 'bob', name: null, email: null }, roles: [], groups: [], logoutUrl: null })
    }
    expect(store.ownerSwitchVersion.value).toBe(beforeVer + 1)
    expect(clearLocalCacheCalls).toBe(1)
    expect(store.activeSessionId.value).toBe('')
    expect(store.sessions.value).toEqual([])

    await store.loadForLecture('mea-l01')
    expect(seenSkipCache).toEqual([undefined, true])
  })
})

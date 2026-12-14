import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LECTURES_CACHE_MAX_ENTRIES,
  DEFAULT_LECTURES_CACHE_TTL_MS,
  ToolDataStore,
} from '../../src/tools/loader.js'
import type { TierEntry } from '../../src/tools/types.js'

function createMultiTierFixture(): { distDir: string; tiers: TierEntry[] } {
  const distDir = mkdtempSync(join(tmpdir(), 'tools-loader-cache-'))
  const tiers: TierEntry[] = [
    { id: 'public', read: 'public', groups: [], path: '/tools/' },
    { id: 'authenticated', read: 'authenticated', groups: [], path: '/_access/authenticated/tools/' },
    { id: 'staff', read: 'groups', groups: ['staff'], path: '/_access/staff/tools/' },
  ]

  mkdirSync(join(distDir, 'tools'), { recursive: true })
  writeFileSync(join(distDir, 'tools/tiers.json'), JSON.stringify({ version: 1, tiers }))

  for (const t of tiers) {
    const dir = t.id === 'public' ? join(distDir, 'tools') : join(distDir, '_access', t.id, 'tools')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'concepts.json'),
      JSON.stringify({ version: 1, tier: t.id, concepts: [] }),
    )
    writeFileSync(
      join(dir, 'lectures.json'),
      JSON.stringify({
        version: 1,
        tier: t.id,
        lectures: [
          {
            route: `/${t.id}/L01`,
            id: `${t.id.toUpperCase()}-L01`,
            group: t.id.toUpperCase(),
            title: `${t.id} lecture`,
            sections: [{ heading: 'Intro', anchor: 'intro', text: `Body for ${t.id}` }],
          },
        ],
      }),
    )
  }

  return { distDir, tiers }
}

describe('ToolDataStore lecturesCache LRU & idle TTL bounds', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('evicts the least-recently-used tier when accessing >2 tiers (default maxEntries=2) and reloads on re-access', () => {
    const { distDir, tiers } = createMultiTierFixture()
    tempDirs.push(distDir)

    const [tPublic, tAuth, tStaff] = tiers as [TierEntry, TierEntry, TierEntry]
    const readsByTier = new Map<string, number>()
    let clock = 1_000_000

    const store = new ToolDataStore(distDir, {
      now: () => clock,
      readFileUtf8: (filePath) => {
        const tierKey = filePath.includes('authenticated')
          ? 'authenticated'
          : filePath.includes('staff')
            ? 'staff'
            : 'public'
        readsByTier.set(tierKey, (readsByTier.get(tierKey) ?? 0) + 1)
        return readFileSync(filePath, 'utf8')
      },
    })

    expect(store.getLecturesCacheStats()).toMatchObject({
      entries: 0,
      maxEntries: DEFAULT_LECTURES_CACHE_MAX_ENTRIES,
      ttlMs: DEFAULT_LECTURES_CACHE_TTL_MS,
    })

    // 1. Load public and authenticated -> both cached (2 entries)
    expect(store.loadLecturesForTier(tPublic)[0]?.id).toBe('PUBLIC-L01')
    clock += 1_000
    expect(store.loadLecturesForTier(tAuth)[0]?.id).toBe('AUTHENTICATED-L01')
    expect(store.getLecturesCacheStats().entries).toBe(2)

    // 2. Touch public again -> authenticated becomes least-recently-used
    clock += 1_000
    expect(store.loadLecturesForTier(tPublic)[0]?.id).toBe('PUBLIC-L01')
    expect(readsByTier.get('public')).toBe(1)

    // 3. Load staff -> evicts authenticated (LRU), keeps public + staff
    clock += 1_000
    expect(store.loadLecturesForTier(tStaff)[0]?.id).toBe('STAFF-L01')
    expect(store.getLecturesCacheStats().entries).toBe(2)

    // Public and staff are cache hits (no additional disk reads)
    expect(store.loadLecturesForTier(tPublic)[0]?.id).toBe('PUBLIC-L01')
    expect(store.loadLecturesForTier(tStaff)[0]?.id).toBe('STAFF-L01')
    expect(readsByTier.get('public')).toBe(1)
    expect(readsByTier.get('staff')).toBe(1)

    // Re-accessing evicted authenticated reloads from disk and evicts public (LRU)
    expect(store.loadLecturesForTier(tAuth)[0]?.id).toBe('AUTHENTICATED-L01')
    expect(readsByTier.get('authenticated')).toBe(2)
    expect(store.getLecturesCacheStats().entries).toBe(2)

    // Public was evicted so re-accessing it reloads from disk
    expect(store.loadLecturesForTier(tPublic)[0]?.id).toBe('PUBLIC-L01')
    expect(readsByTier.get('public')).toBe(2)
  })

  it('evicts stale entries when injectable clock advances past idle TTL (default 10 min)', () => {
    const { distDir, tiers } = createMultiTierFixture()
    tempDirs.push(distDir)

    const [tPublic, tAuth] = tiers as [TierEntry, TierEntry]
    const readsByTier = new Map<string, number>()
    let clock = 10_000_000

    const store = new ToolDataStore(distDir, {
      now: () => clock,
      readFileUtf8: (filePath) => {
        const tierKey = filePath.includes('authenticated') ? 'authenticated' : 'public'
        readsByTier.set(tierKey, (readsByTier.get(tierKey) ?? 0) + 1)
        return readFileSync(filePath, 'utf8')
      },
    })

    // Load public at t=0
    expect(store.loadLecturesForTier(tPublic)[0]?.id).toBe('PUBLIC-L01')
    expect(readsByTier.get('public')).toBe(1)

    // Advance 9 min -> touch authenticated; public is still within 10 min TTL
    clock += 9 * 60 * 1000
    expect(store.loadLecturesForTier(tAuth)[0]?.id).toBe('AUTHENTICATED-L01')
    expect(store.getLecturesCacheStats().entries).toBe(2)

    // Advance 2 more min (public idle 11 min > 10 min; auth idle 2 min < 10 min)
    clock += 2 * 60 * 1000
    // Accessing auth prunes expired public entry while auth stays a cache hit
    expect(store.loadLecturesForTier(tAuth)[0]?.id).toBe('AUTHENTICATED-L01')
    expect(readsByTier.get('authenticated')).toBe(1)
    expect(store.getLecturesCacheStats().entries).toBe(1)

    // Re-accessing public reloads from disk
    expect(store.loadLecturesForTier(tPublic)[0]?.id).toBe('PUBLIC-L01')
    expect(readsByTier.get('public')).toBe(2)

    // Advance > 10 min with no activity -> all cached entries expire
    clock += DEFAULT_LECTURES_CACHE_TTL_MS + 1
    expect(store.pruneExpiredLectures()).toBe(2)
    expect(store.getLecturesCacheStats().entries).toBe(0)
  })

  it('supports configurable lecturesCacheMaxEntries and lecturesCacheTtlMs', () => {
    const { distDir, tiers } = createMultiTierFixture()
    tempDirs.push(distDir)

    const [tPublic, tAuth, tStaff] = tiers as [TierEntry, TierEntry, TierEntry]
    let readCalls = 0
    let clock = 5_000

    const store = new ToolDataStore(distDir, {
      lecturesCacheMaxEntries: 1,
      lecturesCacheTtlMs: 30_000,
      now: () => clock,
      readFileUtf8: (filePath) => {
        readCalls++
        return readFileSync(filePath, 'utf8')
      },
    })

    store.loadLecturesForTier(tPublic)
    store.loadLecturesForTier(tAuth)
    expect(store.getLecturesCacheStats()).toMatchObject({ entries: 1, maxEntries: 1, ttlMs: 30_000 })
    expect(readCalls).toBe(2)

    // Within 30s TTL: auth stays cached
    clock += 15_000
    store.loadLecturesForTier(tAuth)
    expect(readCalls).toBe(2)

    // Exceed 30s TTL: auth expires and reloads
    clock += 30_001
    store.loadLecturesForTier(tAuth)
    expect(readCalls).toBe(3)

    // MaxEntries=0 disables caching altogether
    const uncached = new ToolDataStore(distDir, {
      lecturesCacheMaxEntries: 0,
      readFileUtf8: (filePath) => {
        readCalls++
        return readFileSync(filePath, 'utf8')
      },
    })
    uncached.loadLecturesForTier(tStaff)
    uncached.loadLecturesForTier(tStaff)
    expect(uncached.getLecturesCacheStats().entries).toBe(0)
    expect(readCalls).toBe(5)
  })
})

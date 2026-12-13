/**
 * tests/e2e/perf-reclamation.spec.ts - Phase 2 runtime performance & reclamation gates (R1-R2, M1-M3).
 *
 * Verifies against the prod bundle (`--project prod`, skipped cleanly under `--project dev`):
 *   - R1/R2: Cold-load network & JS byte budgets on /, /mea/, /mea/L01, /mea/L02 with AI sidebar closed
 *     under BOTH populated session fixture (`sessions.GET.json`) and empty `[]` AI session mock.
 *   - M1: `__LECTURE_DEBUG__.panel('memory')` schema for all 7 PoolIds & backward-compatible `charts` panel.
 *   - M2: `closeSearch()` aborts in-flight `pumpShards`; 12-checkpoint SPA loop + deterministic `trim('idle')`
 *     & `evictPool('charts.sidecar')`; `ai.sessions.memoryFallbackEntries === 0`.
 *   - M3: Post-GC `JSEventListeners` delta (`step11 - step0 <= +15`) and diagnostic heap tracking.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { CDPSession, Page, Request, Response } from '@playwright/test'
import { test, expect, gotoAndSettle, waitForLabelPaint } from './fixtures'

type SessionFixtureMode = 'populated' | 'empty'

interface ColdRouteMetrics {
  mode: SessionFixtureMode
  route: string
  jsRequestCount: number
  jsDecodedBytes: number
  totalStaticRequests: number
  totalDecodedBytes: number
  apiCalls: Array<{ method: string; url: string }>
  jsUrls: string[]
  heavyAiShikiKatexJsUrls: string[]
  photoswipeJsUrls: string[]
  heapUsedAfterGc: number
  nodesAfterGc: number
  jsEventListenersAfterGc: number
}

interface PoolStats {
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

const EXPECTED_POOL_IDS = [
  'charts.sidecar',
  'search.shards',
  'curriculum',
  'canvas',
  'concepts.hover',
  'ai.highlight',
  'ai.sessions',
] as const

type PoolId = (typeof EXPECTED_POOL_IDS)[number]

interface MemoryDebugSnapshot {
  manager: {
    accessEpoch: number
    routeLeaves: number
    trims: number
    hiddenTrims: number
  }
  pools: Record<PoolId, PoolStats>
}

interface ChartsPanelSnapshot {
  generation: number
  sidecarCache: number
  chartsDone: boolean | null
  live: Record<string, number>
}

interface LectureDebugClient {
  panel(id: string): unknown
  panels(): string[]
  run(id: string, action: string, ...args: unknown[]): unknown
}

const HEAVY_AI_SHIKI_KATEX_RE = /MarkdownRenderer|shiki|katex|marked|wasm|github-light|github-dark/i

const isBackend503Noise = (text: string) => /Failed to load resource.*\b503\b/.test(text)

function metricValue(metrics: Array<{ name: string; value: number }>, name: string): number {
  return metrics.find((m) => m.name === name)?.value ?? -1
}

async function collectGcMetrics(cdp: CDPSession): Promise<{
  jsHeapUsedSize: number
  nodes: number
  jsEventListeners: number
}> {
  await cdp.send('HeapProfiler.collectGarbage')
  const { metrics } = await cdp.send('Performance.getMetrics')
  return {
    jsHeapUsedSize: metricValue(metrics, 'JSHeapUsedSize'),
    nodes: metricValue(metrics, 'Nodes'),
    jsEventListeners: metricValue(metrics, 'JSEventListeners'),
  }
}

async function measureColdRoute(
  page: Page,
  routePath: string,
  mode: SessionFixtureMode,
): Promise<ColdRouteMetrics> {
  if (mode === 'empty') {
    await page.route(
      (u) => u.pathname.startsWith('/api/db/sessions'),
      async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: '[]' })
          return
        }
        await route.fallback()
      },
    )
  }

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  await cdp.send('Performance.enable')
  await cdp.send('HeapProfiler.enable')

  const pendingReads: Array<Promise<void>> = []
  const jsUrls: string[] = []
  let jsDecodedBytes = 0
  let totalDecodedBytes = 0
  let totalStaticRequests = 0

  const apiCalls: Array<{ method: string; url: string }> = []
  const onRequest = (req: Request) => {
    const u = new URL(req.url())
    if (u.pathname.startsWith('/api/')) {
      apiCalls.push({ method: req.method(), url: u.pathname + u.search })
    }
  }
  page.on('request', onRequest)

  const onResponse = (res: Response) => {
    const u = new URL(res.url())
    if (u.pathname.startsWith('/api/') || u.protocol === 'data:' || u.protocol === 'blob:') return
    const type = res.request().resourceType()
    totalStaticRequests += 1
    const p = res
      .body()
      .then((buf) => {
        const len = buf.length
        totalDecodedBytes += len
        if (type === 'script') {
          jsUrls.push(u.pathname)
          jsDecodedBytes += len
        }
      })
      .catch(() => {
        if (type === 'script') jsUrls.push(u.pathname)
      })
    pendingReads.push(p)
  }
  page.on('response', onResponse)

  await gotoAndSettle(page, routePath)
  await Promise.all(pendingReads)
  page.off('request', onRequest)
  page.off('response', onResponse)

  const gc = await collectGcMetrics(cdp)
  await cdp.detach().catch(() => {})

  const heavyAiShikiKatexJsUrls = jsUrls.filter((u) => HEAVY_AI_SHIKI_KATEX_RE.test(u))
  const photoswipeJsUrls = jsUrls.filter((u) => /photoswipe/i.test(u))

  return {
    mode,
    route: routePath,
    jsRequestCount: jsUrls.length,
    jsDecodedBytes,
    totalStaticRequests,
    totalDecodedBytes,
    apiCalls,
    jsUrls,
    heavyAiShikiKatexJsUrls,
    photoswipeJsUrls,
    heapUsedAfterGc: gc.jsHeapUsedSize,
    nodesAfterGc: gc.nodes,
    jsEventListenersAfterGc: gc.jsEventListeners,
  }
}

async function spaNavigate(page: Page, targetPath: string, hasCharts: boolean): Promise<void> {
  await page.evaluate(
    ({ u, waitCharts }) => {
      const w = window as unknown as { __perfNavSettled?: Promise<unknown> }
      if (waitCharts) {
        w.__perfNavSettled = new Promise((resolve) => {
          const onSettled = (ev: Event) => {
            const detail = (ev as CustomEvent<{ path?: string }>).detail
            if (detail?.path === u) {
              window.removeEventListener('lecture:charts-settled', onSettled)
              resolve(detail)
            }
          }
          window.addEventListener('lecture:charts-settled', onSettled)
        })
      } else {
        w.__perfNavSettled = undefined
      }
      const a = document.createElement('a')
      a.href = u
      a.textContent = 'perf-spa-nav'
      const host = document.querySelector('.vp-doc') ?? document.body
      host.appendChild(a)
      a.click()
      a.remove()
    },
    { u: targetPath, waitCharts: hasCharts },
  )

  await page.waitForFunction(
    (expected) => {
      const cur = location.pathname.replace(/\.html$/, '') || '/'
      const norm = cur.length > 1 && cur.endsWith('/') ? cur : cur
      return norm === expected || location.pathname === expected
    },
    targetPath,
    { timeout: 20_000 },
  )
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {})

  if (hasCharts) {
    await page.evaluate(() =>
      Promise.race([
        (window as unknown as { __perfNavSettled?: Promise<unknown> }).__perfNavSettled ?? Promise.resolve(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('charts-settled timeout')), 30_000)),
      ]),
    )
    await page.waitForFunction(
      () => (window as unknown as { __CHARTS_DONE__?: boolean }).__CHARTS_DONE__ === true,
      null,
      { timeout: 15_000 },
    )
  }
  await waitForLabelPaint(page)
}

async function readMemoryPanel(page: Page): Promise<MemoryDebugSnapshot> {
  return page.evaluate(() => {
    const dbg = (window as unknown as { __LECTURE_DEBUG__?: LectureDebugClient }).__LECTURE_DEBUG__
    if (!dbg) throw new Error('__LECTURE_DEBUG__ is not exposed')
    return dbg.panel('memory') as MemoryDebugSnapshot
  })
}

const coldReportStore: Record<string, ColdRouteMetrics> = {}

function maybeWriteDump(payload: Record<string, unknown>): void {
  const dumpPath = process.env.PERF_DUMP_PATH?.trim()
  if (!dumpPath) return
  fs.mkdirSync(path.dirname(dumpPath), { recursive: true })
  const existing = fs.existsSync(dumpPath) ? (JSON.parse(fs.readFileSync(dumpPath, 'utf8')) as Record<string, unknown>) : {}
  fs.writeFileSync(dumpPath, JSON.stringify({ ...existing, ...payload }, null, 2), 'utf8')
}

test.describe('Phase 2 perf & reclamation gates', () => {
  test.describe.configure({ mode: 'serial' })
  test.beforeEach(({ page: _page }, testInfo) => {
    test.skip(testInfo.project.name !== 'prod', 'prod bundle metrics')
  })

  for (const mode of ['populated', 'empty'] as const) {
    test(`R1 & R2 cold-load gates under ${mode} AI session fixture`, async ({ page, pageErrors, consoleErrors }) => {
      const home = await measureColdRoute(page, '/', mode)
      expect(home.apiCalls.filter((c) => c.url.startsWith('/api/db/sessions'))).toEqual([])
      expect(home.apiCalls.filter((c) => c.url.startsWith('/api/db/messages'))).toEqual([])
      expect(home.heavyAiShikiKatexJsUrls).toEqual([])
      expect(home.jsDecodedBytes, `/ (${mode}) decoded JS`).toBeLessThanOrEqual(650_000)
      expect(home.jsRequestCount, `/ (${mode}) JS request count`).toBeLessThanOrEqual(12)

      const meaIndex = await measureColdRoute(page, '/mea/', mode)
      expect(meaIndex.apiCalls.filter((c) => c.url.startsWith('/api/db/sessions'))).toEqual([])
      expect(meaIndex.apiCalls.filter((c) => c.url.startsWith('/api/db/messages'))).toEqual([])
      expect(meaIndex.heavyAiShikiKatexJsUrls).toEqual([])
      expect(meaIndex.jsDecodedBytes, `/mea/ (${mode}) decoded JS`).toBeLessThanOrEqual(650_000)
      expect(meaIndex.jsRequestCount, `/mea/ (${mode}) JS request count`).toBeLessThanOrEqual(12)

      const meaL01 = await measureColdRoute(page, '/mea/L01', mode)
      expect(meaL01.apiCalls.filter((c) => c.url.startsWith('/api/db/sessions'))).toEqual([])
      expect(meaL01.apiCalls.filter((c) => c.url.startsWith('/api/db/messages'))).toEqual([])
      expect(meaL01.heavyAiShikiKatexJsUrls).toEqual([])
      expect(meaL01.photoswipeJsUrls, `/mea/L01 (${mode}) eager photoswipe`).toEqual([])
      expect(meaL01.jsDecodedBytes, `/mea/L01 (${mode}) decoded JS`).toBeLessThanOrEqual(1_450_000)

      const meaL02 = await measureColdRoute(page, '/mea/L02', mode)
      expect(meaL02.heavyAiShikiKatexJsUrls).toEqual([])
      expect(meaL02.photoswipeJsUrls, `/mea/L02 (${mode}) eager photoswipe`).toEqual([])
      expect(meaL02.jsDecodedBytes, `/mea/L02 (${mode}) decoded JS`).toBeLessThanOrEqual(1_450_000)
      expect(meaL02.jsRequestCount, `/mea/L02 (${mode}) JS request count`).toBeLessThanOrEqual(16)

      expect(pageErrors).toEqual([])
      expect(consoleErrors.filter((e) => !isBackend503Noise(e))).toEqual([])

      coldReportStore[`${mode}:/`] = home
      coldReportStore[`${mode}:/mea/`] = meaIndex
      coldReportStore[`${mode}:/mea/L01`] = meaL01
      coldReportStore[`${mode}:/mea/L02`] = meaL02
      maybeWriteDump({ coldLoad: coldReportStore })
    })
  }

  test('M1-M3 deterministic reclamation, search abort, and 12-checkpoint SPA loop', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await cdp.send('Performance.enable')
    await cdp.send('HeapProfiler.enable')

    let delayShards = true
    let shardInterceptCount = 0
    let resolveFirstShardIntercept: (() => void) | null = null
    const firstShardIntercepted = new Promise<void>((resolve) => {
      resolveFirstShardIntercept = resolve
    })
    let shardResponsesAfterAbort = 0
    let trackPostAbortResponses = false
    await page.route(
      (u) => /\/search\/root\/shards\/[^/]+\.sz$/.test(u.pathname),
      async (route) => {
        if (delayShards) {
          shardInterceptCount += 1
          resolveFirstShardIntercept?.()
          resolveFirstShardIntercept = null
          await new Promise((r) => setTimeout(r, 200))
        }
        await route.continue().catch(() => {})
      },
    )
    page.on('response', (res) => {
      if (trackPostAbortResponses && /\/search\/root\/shards\/[^/]+\.sz$/.test(new URL(res.url()).pathname)) {
        shardResponsesAfterAbort += 1
      }
    })

    // Step 0: Initial /?debug=1
    await gotoAndSettle(page, '/?debug=1')
    const mem0 = await readMemoryPanel(page)
    expect(typeof mem0.manager.accessEpoch).toBe('number')
    expect(typeof mem0.manager.routeLeaves).toBe('number')
    expect(typeof mem0.manager.trims).toBe('number')
    expect(typeof mem0.manager.hiddenTrims).toBe('number')
    for (const id of EXPECTED_POOL_IDS) {
      expect(mem0.pools[id], `missing pool ${id}`).toBeDefined()
      const p = mem0.pools[id]
      expect(typeof p.entries).toBe('number')
      expect(typeof p.maxEntries).toBe('number')
      expect(typeof p.approxBytes).toBe('number')
      expect(p.maxBytes === null || typeof p.maxBytes === 'number').toBe(true)
      expect(typeof p.hits).toBe('number')
      expect(typeof p.misses).toBe('number')
      expect(typeof p.evictions).toBe('number')
      expect(typeof p.accessEpoch).toBe('number')
    }
    const step0Gc = await collectGcMetrics(cdp)

    // Step 1: Search open -> query with delayed shards -> closeSearch() aborts pumpShards -> reopen SLA <= 100 ms
    await page.keyboard.press('ControlOrMeta+k')
    const searchSlot = page.locator('[data-slot="SearchPanel"]')
    await expect(searchSlot).toBeVisible()
    const searchInput = page.locator('#lec-search-input')
    await searchInput.fill('误差')
    await Promise.race([firstShardIntercepted, page.waitForTimeout(3000)])
    expect(shardInterceptCount, 'shard request should be in-flight before closeSearch').toBeGreaterThan(0)
    await page.keyboard.press('Escape')
    await expect(searchSlot).toBeHidden()
    const entriesAtAbort = (await readMemoryPanel(page)).pools['search.shards'].entries
    trackPostAbortResponses = true
    await page.waitForTimeout(350)
    trackPostAbortResponses = false
    const entriesAfterWait = (await readMemoryPanel(page)).pools['search.shards'].entries
    expect(entriesAfterWait, 'search.shards settled after closeSearch abort').toBe(entriesAtAbort)
    expect(shardResponsesAfterAbort, 'delayed shard responses settled after closeSearch').toBe(0)

    delayShards = false
    await page.keyboard.press('ControlOrMeta+k')
    await expect(searchSlot).toBeVisible()
    await searchInput.fill('误差')
    await expect(page.locator('.sp-hit').first()).toBeVisible({ timeout: 15_000 })
    const metaText = await page.locator('.sp-scope .meta').innerText()
    const metaMatch = /(\d+)\s*条.*?(\d+)\s*ms/.exec(metaText)
    expect(metaMatch, `unexpected search metaText: ${metaText}`).not.toBeNull()
    expect(Number(metaMatch![2])).toBeLessThanOrEqual(100)
    await page.keyboard.press('Escape')
    await expect(searchSlot).toBeHidden()

    // Step 2: Home Canvas Map -> back to Atlas
    await page.locator('[data-map-mode="graph"]').click()
    await page.locator('.cv-stage[data-canvas-ready="true"]').waitFor({ state: 'attached' })
    await waitForLabelPaint(page)
    await page.locator('[data-map-mode="atlas"]').click()
    await waitForLabelPaint(page)

    // Step 3: /mea/ -> /mea/L01 -> Chart Modal open/close
    await spaNavigate(page, '/mea/', false)
    await spaNavigate(page, '/mea/L01', true)
    await page.locator('figure.chart .chart-enlarge').first().click()
    const chartModal = page.locator('.pswp.chart-modal')
    await expect(chartModal).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('html')).not.toHaveClass(/chart-modal-open/)

    // Step 4: Settings panel open/close
    await page.locator('[data-lec-settings-btn]').click()
    await expect(page.locator('[data-lec-settings-panel]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-lec-settings-panel]')).toHaveCount(0)

    // Step 5: AI Sidebar open/close
    await page.keyboard.press('Alt+a')
    await expect(page.locator('.ai-sidebar-shell.is-open')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.ai-sidebar-shell')).toHaveAttribute('inert', '')

    // Step 6: /mea/L02 + hover .lec-term
    await spaNavigate(page, '/mea/L02', false)
    const termLink = page.locator('.vp-doc a.lec-term').first()
    await expect(termLink).toBeVisible()
    await termLink.hover()
    await expect
      .poll(async () => (await readMemoryPanel(page)).pools['concepts.hover'].entries, { timeout: 10_000 })
      .toBeGreaterThan(0)

    // Steps 7-10: /mea/L03 -> /geo/L01 -> /dat/L01 -> /prb/L01
    await spaNavigate(page, '/mea/L03', true)
    await spaNavigate(page, '/geo/L01', true)
    await spaNavigate(page, '/dat/L01', true)
    await spaNavigate(page, '/prb/L01', true)

    // Step 11: Return /
    await spaNavigate(page, '/', false)

    const chartsPanel = await page.evaluate(() => {
      const dbg = (window as unknown as { __LECTURE_DEBUG__?: LectureDebugClient }).__LECTURE_DEBUG__
      return dbg?.panel('charts') as ChartsPanelSnapshot
    })
    expect(typeof chartsPanel.generation).toBe('number')
    expect(typeof chartsPanel.sidecarCache).toBe('number')
    expect(typeof chartsPanel.chartsDone).toBe('boolean')
    expect(typeof chartsPanel.live).toBe('object')

    const memBeforeTrim = await readMemoryPanel(page)
    expect(memBeforeTrim.pools['ai.sessions'].memoryFallbackEntries ?? 0).toBe(0)
    expect(memBeforeTrim.manager.routeLeaves).toBeGreaterThanOrEqual(7)

    const step11BeforeTrimGc = await collectGcMetrics(cdp)
    const listenerDelta = step11BeforeTrimGc.jsEventListeners - step0Gc.jsEventListeners
    expect(listenerDelta, `JSEventListeners delta ${listenerDelta} > +15`).toBeLessThanOrEqual(15)

    // Trigger deterministic idle trim
    const trimEvictions = await page.evaluate(() => {
      const dbg = (window as unknown as { __LECTURE_DEBUG__?: LectureDebugClient }).__LECTURE_DEBUG__
      return dbg?.run('memory', 'trim', 'idle') as number
    })
    expect(trimEvictions).toBeGreaterThan(0)

    const memAfterTrim = await readMemoryPanel(page)
    expect(memAfterTrim.pools['charts.sidecar'].entries).toBeLessThanOrEqual(2)
    expect(memAfterTrim.pools['search.shards'].entries).toBe(0)
    // canvasLoader retains its single entry while on `/` (canvas-compose.test.ts:119); verify off-home trim('idle') evicts it below
    expect(memAfterTrim.pools['concepts.hover'].entries).toBe(0)
    expect(memAfterTrim.pools['ai.highlight'].entries).toBe(0)

    const step11AfterTrimGc = await collectGcMetrics(cdp)

    // Trigger explicit evictPool('charts.sidecar')
    const afterEvictSidecar = await page.evaluate(() => {
      const dbg = (window as unknown as { __LECTURE_DEBUG__?: LectureDebugClient }).__LECTURE_DEBUG__
      return dbg?.run('memory', 'evictPool', 'charts.sidecar') as PoolStats
    })
    expect(afterEvictSidecar.entries).toBe(0)

    // Navigate off-home (/mea/) and verify trim('idle') deterministically evicts canvas
    await spaNavigate(page, '/mea/', false)
    await page.evaluate(() => {
      const dbg = (window as unknown as { __LECTURE_DEBUG__?: LectureDebugClient }).__LECTURE_DEBUG__
      return dbg?.run('memory', 'trim', 'idle') as number
    })
    const memOffHomeTrim = await readMemoryPanel(page)
    expect(memOffHomeTrim.pools.canvas.entries).toBe(0)
    expect(memOffHomeTrim.pools.canvas.evictions).toBeGreaterThan(0)

    expect(pageErrors).toEqual([])
    expect(consoleErrors.filter((e) => !isBackend503Noise(e))).toEqual([])

    maybeWriteDump({
      spaLoop: {
        step0Gc,
        step11BeforeTrimGc,
        step11AfterTrimGc,
        listenerDelta,
        trimEvictions,
        memBeforeTrim,
        memAfterTrim,
        chartsPanel,
        afterEvictSidecar,
      },
    })

    await cdp.detach().catch(() => {})
  })
})

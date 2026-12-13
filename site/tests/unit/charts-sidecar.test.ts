import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DATA_FILES } from '../../docs/.vitepress/site.config.mts'
import { configureAccess, getAccess } from '../../docs/.vitepress/theme/access/store'
import { reclamationManager } from '../../docs/.vitepress/theme/core/reclamation'
import { createSidecarLoader } from '../../docs/.vitepress/theme/charts/sidecar'

const payload = { c1: { type: 'mermaid', code: 'graph TD; A-->B' } }

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('charts/sidecar', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    configureAccess({ siteData: { value: {} }, withBase: (p) => p })
  })

  it('builds the URL from DATA_FILES.chartsDir through withBase', async () => {
    const fetchMock = vi.fn(async () => okResponse(payload))
    const loader = createSidecarLoader({ withBase: (p) => '/base' + p, fetch: fetchMock as unknown as typeof fetch })
    expect(loader.url('G01-L01')).toBe(`/base${DATA_FILES.chartsDir}/G01-L01.json`)
    await loader.load('G01-L01')
    expect(fetchMock).toHaveBeenCalledWith(`/base${DATA_FILES.chartsDir}/G01-L01.json`, { credentials: 'same-origin' })
  })

  it('caches successful payloads and dedupes concurrent loads', async () => {
    const fetchMock = vi.fn(async () => okResponse(payload))
    const loader = createSidecarLoader({ fetch: fetchMock as unknown as typeof fetch })
    const [a, b] = await Promise.all([loader.load('L'), loader.load('L')])
    expect(a).toEqual(payload)
    expect(b).toBe(a)
    const c = await loader.load('L')
    expect(c).toBe(a)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(loader.has('L')).toBe(true)
    expect(loader.size).toBe(1)
  })

  it('does not cache failures (non-200, throw, non-object) so the next visit retries', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('nope', { status: 404 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(okResponse([1, 2]))
      .mockResolvedValueOnce(okResponse(payload))
    const loader = createSidecarLoader({ fetch: fetchMock as unknown as typeof fetch })
    expect(await loader.load('X')).toBeNull()
    expect(await loader.load('X')).toBeNull()
    expect(await loader.load('X')).toBeNull()
    expect(await loader.load('X')).toEqual(payload)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('clear() empties the cache', async () => {
    const fetchMock = vi.fn(async () => okResponse(payload))
    const loader = createSidecarLoader({ fetch: fetchMock as unknown as typeof fetch, registerPool: false })
    await loader.load('L')
    loader.clear()
    await loader.load('L')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keys cache & inflight by ${prefix}::${lecture} for P3b tier isolation', async () => {
    let prefix = ''
    const pubPayload = { c1: { type: 'mermaid', code: 'graph TD; P-->Q' } }
    const vipPayload = { c1: { type: 'mermaid', code: 'graph TD; V-->W' } }
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      return url.includes('/_access/vip/') ? okResponse(vipPayload) : okResponse(pubPayload)
    })

    const loader = createSidecarLoader({
      prefix: () => prefix,
      fetch: fetchMock as unknown as typeof fetch,
      registerPool: false,
    })

    const a = await loader.load('L01')
    prefix = '/_access/vip'
    expect(loader.has('L01')).toBe(false)
    const b = await loader.load('L01')
    expect(a).toEqual(pubPayload)
    expect(b).toEqual(vipPayload)
    expect(loader.size).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('evicts LRU entries past maxEntries, shrinks to 2 on trim("idle"), and clears synchronously on accessVersion change', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => okResponse({ c: { type: 'mermaid', code: String(input) } }))
    const loader = createSidecarLoader({
      fetch: fetchMock as unknown as typeof fetch,
      maxEntries: 4,
      registerPool: true,
    })

    await loader.load('L01')
    await loader.load('L02')
    await loader.load('L03')
    await loader.load('L04')
    await loader.load('L05') // evicts L01 (LRU)
    expect(loader.size).toBe(4)
    expect(loader.has('L01')).toBe(false)
    expect(loader.has('L05')).toBe(true)

    const trimmed = reclamationManager.trim('idle')
    expect(trimmed).toBeGreaterThanOrEqual(2)
    expect(loader.size).toBe(2)
    expect(loader.has('L04')).toBe(true)
    expect(loader.has('L05')).toBe(true)

    // Access change clears synchronously via accessVersion() check
    const siteWithTier = { themeConfig: { lectureAccess: { inlineTier: 'public', tiers: ['vip'] } } }
    configureAccess({
      siteData: { value: siteWithTier },
      withBase: (p) => p,
      fetch: (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch,
    })
    await getAccess()
    expect(loader.has('L05')).toBe(false)
    expect(loader.size).toBe(0)
  })
})

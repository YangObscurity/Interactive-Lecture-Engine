// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadAiContract } from '../../docs/.vitepress/prompts/loadContract.mts'
import { generateConceptDraftInDev } from '../../docs/.vitepress/theme/components/ai/conceptAuthorClient'
import { clearByokConfig, readByokConfig, writeByokConfig } from '../../docs/.vitepress/theme/components/ai/byokClient'
import { setByokContentSharing } from '../../docs/.vitepress/theme/components/ai/contentSharing'

const CANARY = 'SYNTHETIC_AUTHOR_CONTEXT'
const cfg = { enabled: true, baseUrl: 'https://chosen.example/v1', apiKey: 'synthetic-key', model: 'synthetic-model', remember: false }
const input = { csrfToken: 'synthetic-csrf', mode: 'create' as const, lecturePath: '/g06/L01', selectedText: CANARY, lang: 'en' }
const payload = { slug: 'synthetic-concept', term: 'Synthetic term', english: 'Synthetic term', aliases: [], field: 'Synthetic',
  groups: ['G06'], summary: 'Synthetic summary.', related: [], paragraphs: [{ heading: 'Synthetic heading', body: 'Synthetic explanation.', sources: ['G06-L01'], verified: true }] }
const contextResponse = () => Response.json({ ok: true, contract: loadAiContract('concept-draft'), context: { selectedText: CANARY, existingConcepts: [] }, companionSystem: { en: CANARY, zh: CANARY } })

beforeEach(() => { clearByokConfig(); writeByokConfig(cfg) })
afterEach(() => { clearByokConfig(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('local-author browser BYOK uses the same explicit service consent', () => {
  it('refuses automatic context before any fetch when credentials alone are configured', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchFn)
    const result = await generateConceptDraftInDev(input)
    expect(result.ok).toBe(false); expect(result.message).toContain('sharing is off')
    expect(fetchFn).not.toHaveBeenCalled()
  })
  it('supports explicit consent, a real contract response and local draft persistence', async () => {
    setByokContentSharing(true, readByokConfig())
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/context')) return contextResponse()
      if (String(url).startsWith(cfg.baseUrl)) return Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] })
      if (String(url).endsWith('/draft')) return Response.json({ ok: true, slug: payload.slug })
      throw new Error('Unexpected synthetic request')
    })
    vi.stubGlobal('fetch', fetchFn)
    expect((await generateConceptDraftInDev(input)).ok).toBe(true)
    const provider = fetchFn.mock.calls.find(([url]) => String(url).startsWith(cfg.baseUrl))!
    expect(String(provider[1]!.body)).toContain(CANARY)
    expect(provider[1]).toMatchObject({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' })
    const localSave = fetchFn.mock.calls.find(([url]) => String(url).endsWith('/draft'))!
    expect(JSON.parse(String(localSave[1]!.body)).draftPayload).toEqual(payload)
  })
  it.each(['revoke', 'change'])('stops before a provider request after %s during context loading', async (mode) => {
    setByokContentSharing(true, readByokConfig())
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      if (mode === 'revoke') setByokContentSharing(false)
      else { writeByokConfig({ baseUrl: 'https://other.example/v1' }); setByokContentSharing(true, readByokConfig()) }
      return contextResponse()
    })
    vi.stubGlobal('fetch', fetchFn)
    expect((await generateConceptDraftInDev(input)).ok).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(String(fetchFn.mock.calls[0]![0])).toContain('/concepts/context')
  })
  it('rechecks consent before retrying a provider without structured-output support', async () => {
    setByokContentSharing(true, readByokConfig())
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/context')) return contextResponse()
      setByokContentSharing(false)
      return new Response('response_format is unsupported', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchFn)
    expect((await generateConceptDraftInDev(input)).ok).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })
})

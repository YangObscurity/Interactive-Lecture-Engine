import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateOrSaveConceptDraft } from '../../docs/.vitepress/concepts/devWorkflow.mts'
import { contentForDocsRoot } from '../../docs/.vitepress/concepts/node.mts'
import { useSyntheticGroups } from './demo-content'

const CANARY = 'SYNTHETIC_DEV_CONTEXT'
vi.mock('../../docs/.vitepress/prompts/load.mts', () => ({
  loadAndValidateSitePrompts: () => ({ prompts: { system: { en: 'SYNTHETIC_DEV_PROMPT', zh: 'SYNTHETIC_DEV_PROMPT' } } }),
}))
const payload = { slug: 'synthetic-concept', term: 'Synthetic term', english: 'Synthetic term', aliases: [], field: 'Synthetic',
  groups: ['G06'], summary: 'Synthetic summary.', related: [], paragraphs: [{ heading: 'Synthetic heading', body: 'Synthetic explanation.', sources: ['G06-L01'], verified: true }] }
const input = { mode: 'create' as const, lecturePath: '/g06/L01', selectedText: 'Synthetic term', lang: 'en' as const,
  byok: { baseUrl: 'https://chosen.example/v1', apiKey: 'synthetic-key', model: 'synthetic-model' } }
let root: string
let restoreGroups: () => void
beforeEach(() => {
  restoreGroups = useSyntheticGroups(['G06'])
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'author-sharing-'))
  fs.mkdirSync(path.join(root, 'g06'))
  fs.writeFileSync(path.join(root, 'g06/L01.md'), `---\ntitle: "Synthetic lecture"\norder: 1\n---\n\n# Synthetic lecture\n\n## Synthetic section\n\nSynthetic term. ${CANARY}.\n`)
  vi.stubEnv('AI_SHARE_SITE_CONTENT', undefined)
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); restoreGroups(); fs.rmSync(root, { recursive: true, force: true }) })
const draftPath = () => path.join(root, 'concepts/_drafts/synthetic-concept.md')

describe('local-author dev-server model calls require explicit content sharing', () => {
  it.each([undefined, 'false', 'unknown'])('does not send automatic context or create a draft when policy is %s', async (policy) => {
    vi.stubEnv('AI_SHARE_SITE_CONTENT', policy)
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] }))
    vi.stubGlobal('fetch', fetchFn)
    const result = await generateOrSaveConceptDraft(contentForDocsRoot(root), input)
    expect(result).toMatchObject({ ok: false, errors: ['ai_content_sharing_disabled'] })
    expect(fetchFn).not.toHaveBeenCalled(); expect(fs.existsSync(draftPath())).toBe(false)
  })
  it('allows explicitly authorized generation and persists a validated synthetic draft', async () => {
    vi.stubEnv('AI_SHARE_SITE_CONTENT', 'true')
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] }))
    vi.stubGlobal('fetch', fetchFn)
    const result = await generateOrSaveConceptDraft(contentForDocsRoot(root), input)
    expect(result.ok).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]![1]?.redirect).toBe('error')
    expect(String(fetchFn.mock.calls[0]![1]?.body)).toContain(CANARY)
    expect(String(fetchFn.mock.calls[0]![1]?.body)).toContain('SYNTHETIC_DEV_PROMPT')
    expect(fs.readFileSync(draftPath(), 'utf8')).toContain('Synthetic explanation.')
  })
  it('does not let model credentials alone authorize the environment-driven endpoint', async () => {
    vi.stubEnv('LECTURE_AI_BASE_URL', 'https://chosen.example/v1'); vi.stubEnv('LECTURE_AI_API_KEY', 'synthetic-key')
    const fetchFn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fetchFn)
    expect((await generateOrSaveConceptDraft(contentForDocsRoot(root), { ...input, byok: undefined })).ok).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
  })
  it('checks policy again before the response-format fallback request', async () => {
    vi.stubEnv('AI_SHARE_SITE_CONTENT', 'true')
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      vi.stubEnv('AI_SHARE_SITE_CONTENT', 'false')
      return new Response('response_format unsupported', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchFn)
    expect((await generateOrSaveConceptDraft(contentForDocsRoot(root), input)).ok).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1); expect(fs.existsSync(draftPath())).toBe(false)
  })
  it('keeps a local validated draft save available with sharing off and no model call', async () => {
    const fetchFn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fetchFn)
    expect((await generateOrSaveConceptDraft(contentForDocsRoot(root), { ...input, draftPayload: payload })).ok).toBe(true)
    expect(fetchFn).not.toHaveBeenCalled(); expect(fs.existsSync(draftPath())).toBe(true)
  })
})

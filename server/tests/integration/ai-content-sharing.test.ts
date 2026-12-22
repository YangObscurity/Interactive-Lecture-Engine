import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test'
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider'
import { closeAppResources, createApp, type AppOptions } from '../../src/app.js'
import { loadConfig } from '../../src/config/load.js'
import type { AppConfig } from '../../src/config/schema.js'
import { createDb } from '../../src/db/index.js'
import { runMigrations } from '../../src/db/migrate.js'
import type { Db } from '../../src/db/types.js'

const QUERY = 'Synthetic deliberate current question'
const CANARY = 'SYNTHETIC_SITE_CONTENT_MUST_STAY_LOCAL'
const HEADERS = { 'Remote-User': 'synthetic-reader', 'Remote-Groups': 'admins', 'Content-Type': 'application/json' }
const SITE_DIST = fileURLToPath(new URL('../fixtures/tools', import.meta.url))
const PROMPT_FIXTURE = fileURLToPath(new URL('../fixtures/companion-v1.json', import.meta.url))
const SSE = 'data: {"event":"message","answer":"Synthetic answer","conversation_id":"owned-context"}\n\ndata: {"event":"message_end","conversation_id":"owned-context"}\n\n'

describe('AI content sharing is explicit across server transports', () => {
  let db: Db
  let scratch: string
  let promptsFile: string
  let toolsFile: string
  const apps: ReturnType<typeof createApp>[] = []

  beforeAll(async () => {
    db = createDb('pglite:memory')
    await runMigrations(db)
    scratch = mkdtempSync(join(tmpdir(), 'ai-sharing-synthetic-'))
    promptsFile = join(scratch, 'prompts.json')
    toolsFile = join(scratch, 'tools.json')
    const prompts = JSON.parse(readFileSync(PROMPT_FIXTURE, 'utf8'))
    prompts.system = { en: CANARY, zh: CANARY }
    writeFileSync(promptsFile, JSON.stringify(prompts))
    writeFileSync(toolsFile, JSON.stringify({
      version: 1,
      engineTools: { search_concepts: { enabled: true } },
      mcpServers: [{ id: 'synthetic-mcp', name: CANARY, url: 'https://mcp.example.invalid', enabled: true,
        headerEnv: {}, tools: { synthetic_lookup: { enabled: true } }, timeoutMs: 100 }],
    }))
  })
  afterEach(async () => {
    for (const app of apps.splice(0)) await closeAppResources(app)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  afterAll(async () => { await db.close(); rmSync(scratch, { recursive: true, force: true }) })

  function config(overrides: Partial<AppConfig> = {}): AppConfig {
    return { ...loadConfig({ DATABASE_URL: 'pglite:memory', AUTH_ADAPTER: 'trusted-header',
      AUTH_ROLE_MAP: 'admins:admin', AI_PROVIDER: 'dify', DIFY_API_KEY: 'synthetic-dify-key',
      DIFY_API_BASE: 'https://dify.example.invalid/v1', DIFY_FINAL_MESSAGE_MODE: 'delta',
      AI_ACCESS_LOG: 'false', AI_RATE_PER_MINUTE: '600', AI_DAILY_LIMIT: '100000' }),
      aiPromptsFile: promptsFile, aiToolsFile: toolsFile, siteDistDir: SITE_DIST,
      aiMcpToken: 'synthetic-token', aiMcpTicketSecret: 'synthetic-ticket-secret', ...overrides }
  }
  function appFor(cfg = config(), options: AppOptions = {}) {
    const app = createApp(cfg, db, options); apps.push(app); return app
  }
  function mockDify() {
    const spy = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/files/upload')) return Response.json({ id: 'synthetic-file-id' }, { status: 201 })
      return new Response(SSE, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    vi.stubGlobal('fetch', spy)
    return spy
  }
  async function chat(app: ReturnType<typeof createApp>, body: unknown) {
    const response = await app.request('/api/ai/chat', { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })
    const text = await response.text()
    return { response, text }
  }
  function multipart() { const form = new FormData(); form.append('file', new File(['%PDF-synthetic'], 'synthetic.pdf', { type: 'application/pdf' })); return form }

  it('loads false by default and requires an explicit true value', () => {
    expect(loadConfig({ DATABASE_URL: 'pglite:memory' }).aiShareSiteContent).toBe(false)
    expect(loadConfig({ DATABASE_URL: 'pglite:memory', AI_SHARE_SITE_CONTENT: 'true' }).aiShareSiteContent).toBe(true)
    expect(loadConfig({ DATABASE_URL: 'pglite:memory', AI_SHARE_SITE_CONTENT: 'false' }).aiShareSiteContent).toBe(false)
    expect(() => loadConfig({ DATABASE_URL: 'pglite:memory', AI_SHARE_SITE_CONTENT: 'maybe' })).toThrow()
  })

  it.each([undefined, false])('sends only the current Dify query when sharing is %s', async (sharing) => {
    const spy = mockDify()
    const app = appFor(config({ aiShareSiteContent: sharing }))
    const result = await chat(app, { query: QUERY, inputs: { current_lecture: CANARY, group: CANARY, outline: CANARY }, history: [CANARY], conversation_id: 'owned-context' })
    expect(result.response.status).toBe(200)
    expect(result.text).toContain('Synthetic answer')
    expect(spy).toHaveBeenCalledTimes(1)
    const init = spy.mock.calls[0]![1]!
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ query: QUERY, inputs: {}, conversation_id: '' })
    expect(Object.keys(body).sort()).toEqual(['conversation_id', 'inputs', 'query', 'response_mode', 'user'])
    expect(String(init.body)).not.toContain(CANARY)
    expect(String(init.body)).not.toContain('tool_ticket')
    expect(body.user).not.toContain('synthetic-reader')
    expect(init.redirect).toBe('error')
  })

  it('does not reuse an owned Dify conversation after sharing is disabled', async () => {
    const spy = mockDify()
    const cfg = config({ aiShareSiteContent: true })
    const app = appFor(cfg)
    await chat(app, { query: 'Synthetic prior shared question', inputs: { current_lecture: CANARY } })
    const sharedUser = JSON.parse(String(spy.mock.calls[0]![1]!.body)).user
    cfg.aiShareSiteContent = false
    await chat(app, { query: QUERY, conversation_id: 'owned-context', inputs: { outline: CANARY } })
    await chat(app, { query: QUERY, conversation_id: 'owned-context' })
    const second = JSON.parse(String(spy.mock.calls[1]![1]!.body))
    const third = JSON.parse(String(spy.mock.calls[2]![1]!.body))
    expect(second.conversation_id).toBe(''); expect(third.conversation_id).toBe('')
    expect(second.user).not.toBe(sharedUser); expect(second.user).not.toBe(third.user)
    expect(second.inputs).toEqual({}); expect(second.query).toBe(QUERY)
  })

  it.each([
    { query: QUERY, inputs: { selection: CANARY } },
    { action: 'summarize', inputs: { outline: CANARY } },
    { query: QUERY, files: [{ type: 'document', transfer_method: 'local_file', upload_file_id: 'synthetic-file-id' }] },
  ])('refuses an explicit content-bearing request before upstream I/O: %j', async (body) => {
    const spy = mockDify(); const result = await chat(appFor(), body)
    expect(result.response.status).toBe(403)
    expect(JSON.parse(result.text).error).toBe('ai_content_sharing_disabled')
    expect(spy).not.toHaveBeenCalled()
  })

  it('blocks upload and MCP even when their provider credentials exist', async () => {
    const spy = mockDify(); const app = appFor()
    const upload = await app.request('/api/ai/upload', { method: 'POST', headers: { 'Remote-User': 'synthetic-reader' }, body: multipart() })
    expect(upload.status).toBe(403)
    const mcp = await app.request('/api/mcp', { method: 'POST', headers: { Authorization: 'Bearer synthetic-token', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
    expect(mcp.status).toBe(403)
    expect(spy).not.toHaveBeenCalled()
  })

  it.each(['dify', 'openai', 'off'] as const)('advertises policy and actual file capability for %s', async (provider) => {
    const app = appFor(config({ aiProvider: provider, aiShareSiteContent: true, aiUploadMaxBytes: 4096 }))
    const health = await (await app.request('/api/health')).json()
    expect(health.aiContentSharing).toBe(provider !== 'off')
    expect(health.aiFileUpload).toBe(provider === 'dify')
    expect(health.aiUploadMaxBytes).toBe(4096)
  })

  it('advertises a closed policy when omitted, and no externally enabled MCP endpoint', async () => {
    const app = appFor(config({ aiShareSiteContent: undefined }))
    const health = await (await app.request('/api/health')).json()
    expect(health.aiContentSharing).toBe(false); expect(health.aiFileUpload).toBe(false)
    const admin = await (await app.request('/api/admin/ai-tools', { headers: HEADERS })).json()
    expect(admin.mcpEndpoint.enabled).toBe(false)
  })

  it('preserves an explicitly enabled Dify action, file attachment, ticket and conversation', async () => {
    const spy = mockDify(); const app = appFor(config({ aiShareSiteContent: true }))
    const uploaded = await app.request('/api/ai/upload', { method: 'POST', headers: { 'Remote-User': 'synthetic-reader' }, body: multipart() })
    expect(uploaded.status).toBe(201)
    expect(spy.mock.calls[0]![1]!.redirect).toBe('error')
    await chat(app, { query: 'Synthetic first query' })
    const result = await chat(app, { action: 'explain', lang: 'en', inputs: { selection: CANARY }, conversation_id: 'owned-context', files: [{ type: 'document', transfer_method: 'local_file', upload_file_id: 'synthetic-file-id' }] })
    expect(result.response.status).toBe(200)
    const sent = JSON.parse(String(spy.mock.calls.at(-1)![1]!.body))
    expect(sent.query).toContain(CANARY)
    expect(sent.inputs.tool_ticket).toEqual(expect.any(String))
    expect(sent.conversation_id).toBe('owned-context')
    expect(sent.files).toEqual([{ type: 'document', transfer_method: 'local_file', upload_file_id: 'synthetic-file-id' }])
  })

  it('rejects an upstream upload without a valid id instead of claiming success', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: ' ' }, { status: 201 })))
    const response = await appFor(config({ aiShareSiteContent: true })).request('/api/ai/upload', { method: 'POST', headers: { 'Remote-User': 'synthetic-reader' }, body: multipart() })
    expect(response.status).toBe(502)
  })

  it('enforces the same upload byte limit advertised to the client, including the exact boundary', async () => {
    const spy = mockDify(); const app = appFor(config({ aiShareSiteContent: true, aiUploadMaxBytes: 1024 }))
    const health = await (await app.request('/api/health')).json()
    expect(health.aiUploadMaxBytes).toBe(1024)
    for (const size of [1024, 1025]) {
      const bytes = new Uint8Array(size); bytes.set(new TextEncoder().encode('%PDF-'))
      const form = new FormData(); form.append('file', new File([bytes], 'synthetic.pdf', { type: 'application/pdf' }))
      const response = await app.request('/api/ai/upload', { method: 'POST', headers: { 'Remote-User': 'synthetic-reader' }, body: form })
      expect(response.status).toBe(size === health.aiUploadMaxBytes ? 201 : 413)
    }
    expect(spy).toHaveBeenCalledTimes(1)
    const forwarded = spy.mock.calls[0]![1]!.body as FormData
    expect((forwarded.get('file') as File).size).toBe(health.aiUploadMaxBytes)

    // Multipart framing has a separate bounded allowance; extra form fields do not remove the body cap.
    const oversizedEnvelope = multipart()
    oversizedEnvelope.append('metadata', 'x'.repeat(20 * 1024))
    const oversized = await app.request('/api/ai/upload', { method: 'POST', headers: { 'Remote-User': 'synthetic-reader' }, body: oversizedEnvelope })
    expect(oversized.status).toBe(413)
    expect(oversized.headers.get('connection')).toBe('close')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, false])('keeps native site prompts and all tools local when sharing is %s', async (sharing) => {
    const factory = vi.fn(async () => { throw new Error('Synthetic MCP must stay disconnected') })
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream<LanguageModelV4StreamPart>({
      chunks: [ { type: 'stream-start', warnings: [] }, { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'Synthetic answer' }, { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        } } ], initialDelayInMs: null, chunkDelayInMs: null,
    }) }) })
    const app = appFor(config({ aiProvider: 'openai', openaiApiKey: 'synthetic-key', aiShareSiteContent: sharing }), { modelFactory: () => model, mcpClientFactory: factory })
    const result = await chat(app, { query: QUERY, inputs: { current_lecture: CANARY, outline: CANARY }, history: [CANARY] })
    expect(result.response.status).toBe(200)
    expect(result.text).toContain('Synthetic answer')
    expect(model.doStreamCalls).toHaveLength(1)
    const call = model.doStreamCalls[0]!
    expect(call.prompt).toEqual([{ role: 'user', content: [{ type: 'text', text: QUERY }] }])
    expect(call.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(call.prompt)).not.toContain(CANARY)
    expect(factory).not.toHaveBeenCalled()
  })
})

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildOpenAiChatRequest, clearByokConfig, readByokConfig, writeByokConfig } from '../../docs/.vitepress/theme/components/ai/byokClient'
import { uploadLectureFile } from '../../docs/.vitepress/theme/components/ai/pptxUploader'
import { useDifyChat } from '../../docs/.vitepress/theme/components/ai/useDifyChat'

const CANARY = 'SYNTHETIC_SITE_HISTORY_TOOL_CONTENT'
const QUERY = 'Synthetic deliberate question'
const baseConfig = { enabled: true, baseUrl: 'https://chosen.example/v1', apiKey: 'synthetic-key', model: 'synthetic-model', remember: false }
const input = { current_lecture: CANARY, group: CANARY, outline: CANARY }
const file = { type: 'document' as const, transfer_method: 'local_file' as const, upload_file_id: 'synthetic-upload' }
const directReply = () => new Response('data: {"choices":[{"delta":{"content":"Synthetic reply"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
const proxyReply = () => new Response('data: {"event":"message","conversation_id":"private-old-id","answer":"Synthetic reply"}\n\ndata: {"event":"message_end","conversation_id":"private-old-id"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); clearByokConfig() })
afterEach(() => { clearByokConfig(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('privacy default transport regressions', () => {
  it('builds a query-only direct request without prompts, lecture fields or transcript', () => {
    const req = buildOpenAiChatRequest(baseConfig, QUERY, input, [{ role: 'assistant', content: CANARY }])
    const body = JSON.parse(String(req.init.body))
    expect(body.messages).toEqual([{ role: 'user', content: QUERY }])
    expect(body.tools).toBeUndefined()
    expect(String(req.init.body)).not.toContain(CANARY)
    expect(req.init.redirect).toBe('error'); expect(req.init.credentials).toBe('omit')
    expect(req.init.referrerPolicy).toBe('no-referrer')
  })
  it('cannot bypass query-only construction with preassembled messages or tool descriptions', () => {
    const req = buildOpenAiChatRequest(baseConfig, QUERY, input, [], {
      messagesOverride: [{ role: 'system', content: CANARY }],
      tools: [{ type: 'function', function: { name: 'read_private', description: CANARY, parameters: {} } }],
    })
    expect(JSON.parse(String(req.init.body)).messages).toEqual([{ role: 'user', content: QUERY }])
    expect(String(req.init.body)).not.toContain(CANARY)
  })
  it('does not discover tools or transmit earlier messages in an unconsented BYOK turn', async () => {
    writeByokConfig(baseConfig)
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).includes('/api/tools')
      ? Response.json({ maxSteps: 2, tools: [{ name: 'read_private', description: CANARY, parameters: { type: 'object' } }] }) : directReply())
    const chat = useDifyChat({ adapter: 'openai-compatible', fetchFn, fallbackToMock: false })
    chat.messages.value.push({ id: 'old', role: 'assistant', content: CANARY, createdAt: 1 })
    const result = await chat.sendMessage(QUERY, input)
    expect(result?.ok).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(String(fetchFn.mock.calls[0]![0])).toBe('https://chosen.example/v1/chat/completions')
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body)).messages).toEqual([{ role: 'user', content: QUERY }])
  })
  it.each(['selection', 'action', 'file'])('refuses a direct %s without consent before any fetch', async (kind) => {
    writeByokConfig(baseConfig)
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => directReply())
    const chat = useDifyChat({ adapter: 'openai-compatible', fetchFn, fallbackToMock: false })
    const result = await chat.sendMessage(QUERY, kind === 'selection' ? { selection: CANARY } : {}, {
      ...(kind === 'action' ? { actionId: 'summarize' } : {}), ...(kind === 'file' ? { files: [file] } : {}),
    })
    expect(result?.isError).toBe(true); expect(result?.assistantMessage.error).toBeTruthy()
    expect(fetchFn).not.toHaveBeenCalled()
  })
  it('blocks an unknown proxy privacy contract before sending even the query', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => proxyReply())
    const chat = useDifyChat({ adapter: 'proxy', fetchFn, fallbackToMock: false })
    expect((await chat.sendMessage(QUERY, input))?.isError).toBe(true)
    expect(fetchFn).not.toHaveBeenCalled()
  })
  it('drops automatic metadata and old provider conversation ids on every known-private proxy turn', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => proxyReply())
    // This explicit callback represents a backend declaring its sharing policy false.
    const chat = useDifyChat({ adapter: 'proxy', fetchFn, fallbackToMock: false, canShareSiteContent: () => false, initialConversationId: 'private-old-id' })
    chat.messages.value.push({ id: 'old', role: 'assistant', content: CANARY, createdAt: 1 })
    expect((await chat.sendMessage(QUERY, input))?.ok).toBe(true)
    expect((await chat.sendMessage(QUERY, input))?.ok).toBe(true)
    for (const [, init] of fetchFn.mock.calls) {
      const sent = JSON.parse(String(init!.body))
      expect(sent.inputs).toEqual({}); expect(sent.conversation_id).toBe(''); expect(sent.query).toBe(QUERY)
      expect(String(init!.body)).not.toContain(CANARY)
      expect(init!.redirect).toBe('error')
    }
  })
  it.each(['selection', 'action', 'file'])('refuses a proxy %s without sharing before any fetch', async (kind) => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => proxyReply())
    const chat = useDifyChat({ adapter: 'proxy', fetchFn, fallbackToMock: false, canShareSiteContent: () => false })
    const result = await chat.sendMessage(QUERY, kind === 'selection' ? { selection: CANARY } : {}, {
      ...(kind === 'action' ? { actionId: 'summarize' } : {}), ...(kind === 'file' ? { files: [file] } : {}),
    })
    expect(result?.isError).toBe(true); expect(fetchFn).not.toHaveBeenCalled()
  })
  it('refuses upload before either XHR or fetch is created when no capability was advertised', async () => {
    let sent = 0
    class SyntheticXHR {
      status = 201
      responseText = '{"id":"synthetic-upload"}'
      upload = { addEventListener() {}, removeEventListener() {} }
      listeners: Record<string, () => void> = {}
      addEventListener(name: string, cb: () => void) { this.listeners[name] = cb }
      removeEventListener() {}
      open() {}
      send() { sent++; this.listeners.load?.() }
    }
    vi.stubGlobal('XMLHttpRequest', SyntheticXHR)
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'synthetic-upload' }, { status: 201 }))
    vi.stubGlobal('fetch', fetchFn)
    const result = await uploadLectureFile(new File(['%PDF-synthetic'], 'synthetic.pdf', { type: 'application/pdf' }))
    expect(result.success).toBe(false); expect(result.error).toBeTruthy()
    expect(sent).toBe(0); expect(fetchFn).not.toHaveBeenCalled()
    expect(readByokConfig().enabled).toBe(false)
  })
})

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearByokConfig, readByokConfig, writeByokConfig } from '../../docs/.vitepress/theme/components/ai/byokClient'
import { hasByokContentSharing, proxyContentSharing, proxyFileUpload, proxyPrivacyReady, proxyUploadMaxBytes, setByokContentSharing, setProxyContentCapabilities } from '../../docs/.vitepress/theme/components/ai/contentSharing'
import { formatFileSize, uploadLectureFile, validateLectureFile } from '../../docs/.vitepress/theme/components/ai/pptxUploader'
import { useDifyChat } from '../../docs/.vitepress/theme/components/ai/useDifyChat'
import { currentLang, translate } from '../../docs/.vitepress/i18n/index.ts'

const cfg = { enabled: true, baseUrl: 'https://chosen.example/v1', apiKey: 'synthetic-key', model: 'synthetic-model', remember: true }
const CANARY = 'SYNTHETIC_PRIVATE_CONTEXT'
const QUERY = 'Synthetic question'
const reply = () => new Response('data: {"choices":[{"delta":{"content":"Synthetic answer"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
const toolReply = () => new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"synthetic-call","type":"function","function":{"name":"read_private","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
const catalog = () => Response.json({ maxSteps: 2, tools: [{ name: 'read_private', description: 'Synthetic private reader', parameters: { type: 'object' } }] })

beforeEach(() => { clearByokConfig(); setProxyContentCapabilities(null); localStorage.clear() })
afterEach(() => { clearByokConfig(); setProxyContentCapabilities(null); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('capabilities and explicit service consent', () => {
  it.each([null, {}, { checks: { ai: 'ok' } }, { checks: { ai: 'ok' }, aiContentSharing: 'true' }, { checks: { ai: 'unknown' }, aiContentSharing: true }, { checks: { ai: 'off' }, aiContentSharing: true }])('fails closed for missing or malformed health policy: %j', async (health) => {
    setProxyContentCapabilities(health)
    expect(proxyPrivacyReady.value).toBe(false)
    expect(proxyContentSharing.value).toBe(false); expect(proxyFileUpload.value).toBe(false)
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => reply())
    const chat = useDifyChat({ adapter: 'proxy', fetchFn, fallbackToMock: false })
    expect((await chat.sendMessage(QUERY))?.isError).toBe(true)
    expect(fetchFn).not.toHaveBeenCalled()
  })
  it('allows query-only proxy with an explicitly false backend policy and closes again on failed refresh', async () => {
    setProxyContentCapabilities({ checks: { ai: 'ok' }, aiContentSharing: false, aiFileUpload: true })
    expect(proxyPrivacyReady.value).toBe(true); expect(proxyFileUpload.value).toBe(false)
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('data: {"event":"message","answer":"Synthetic answer"}\n\ndata: {"event":"message_end"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }))
    const chat = useDifyChat({ adapter: 'proxy', fetchFn, fallbackToMock: false })
    expect((await chat.sendMessage(QUERY, { outline: CANARY }))?.ok).toBe(true)
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body)).inputs).toEqual({})
    setProxyContentCapabilities(null)
    expect((await chat.sendMessage(QUERY))?.isError).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
  it.each([{ baseUrl: 'https://another.example/v1' }, { apiKey: 'other-synthetic-key' }, { model: 'other-model' }])('invalidates memory-only consent on service change %j, even after changing back', (change) => {
    writeByokConfig(cfg); expect(hasByokContentSharing(readByokConfig())).toBe(false)
    setByokContentSharing(true, readByokConfig()); expect(hasByokContentSharing(readByokConfig())).toBe(true)
    expect([...Object.values(localStorage)].join('')).not.toContain('contentSharing')
    writeByokConfig(change); expect(hasByokContentSharing(readByokConfig())).toBe(false)
    writeByokConfig(cfg); expect(hasByokContentSharing(readByokConfig())).toBe(false)
  })
  it('sends history/context and tool results only after explicit service consent', async () => {
    writeByokConfig(cfg); setByokContentSharing(true, readByokConfig())
    const modelBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = []
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url) === '/api/tools') return catalog()
      if (String(url) === '/api/tools/read_private') return Response.json({ content: CANARY + '_TOOL_RESULT' })
      modelBodies.push(JSON.parse(String(init!.body)))
      return modelBodies.length === 1 ? toolReply() : reply()
    })
    const chat = useDifyChat({ adapter: 'openai-compatible', fetchFn, fallbackToMock: false })
    chat.messages.value.push({ id: 'old', role: 'assistant', content: CANARY + '_HISTORY', createdAt: 1 })
    expect((await chat.sendMessage(QUERY, { current_lecture: CANARY + '_LECTURE' }))?.ok).toBe(true)
    expect(modelBodies).toHaveLength(2)
    expect(JSON.stringify(modelBodies[0])).toContain(CANARY + '_HISTORY')
    expect(JSON.stringify(modelBodies[0])).toContain(CANARY + '_LECTURE')
    expect(modelBodies[1]!.messages.some(m => m.role === 'tool' && String(m.content).includes(CANARY + '_TOOL_RESULT'))).toBe(true)
    setByokContentSharing(false)
    expect((await chat.sendMessage(QUERY))?.ok).toBe(true)
    expect(modelBodies[2]!.messages).toEqual([{ role: 'user', content: QUERY }])
  })
  it('does not revive consent when different service fields contain the same delimiter sequence', () => {
    const original = { ...cfg, apiKey: 'synthetic|key', model: 'model' }
    writeByokConfig(original); setByokContentSharing(true, readByokConfig())
    writeByokConfig({ apiKey: 'synthetic', model: 'key|model' })
    expect(hasByokContentSharing(readByokConfig())).toBe(false)
    writeByokConfig(original)
    expect(hasByokContentSharing(readByokConfig())).toBe(false)
  })
  it('rechecks consent after asynchronous tool discovery before transmitting context', async () => {
    writeByokConfig(cfg); setByokContentSharing(true, readByokConfig())
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      setByokContentSharing(false)
      return catalog()
    })
    const chat = useDifyChat({ adapter: 'openai-compatible', fetchFn, fallbackToMock: false })
    expect((await chat.sendMessage(QUERY, { outline: CANARY }))?.isError).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(String(fetchFn.mock.calls[0]![0])).toBe('/api/tools')
  })
  it.each(['revoke', 'service'])('does not send a captured tool result after %s during the turn', async (kind) => {
    writeByokConfig(cfg); setByokContentSharing(true, readByokConfig())
    let modelCalls = 0
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url) === '/api/tools') return catalog()
      if (String(url) === '/api/tools/read_private') {
        if (kind === 'revoke') setByokContentSharing(false)
        else { writeByokConfig({ baseUrl: 'https://other.example/v1' }); setByokContentSharing(true, readByokConfig()) }
        return Response.json({ content: CANARY })
      }
      modelCalls++; return toolReply()
    })
    const chat = useDifyChat({ adapter: 'openai-compatible', fetchFn, fallbackToMock: false })
    expect((await chat.sendMessage(QUERY))?.isError).toBe(true)
    expect(modelCalls).toBe(1)
    expect(fetchFn.mock.calls.some(([, init]) => String(init?.body ?? '').includes(CANARY))).toBe(false)
  })
})

describe('explicit file upload', () => {
  const syntheticFile = () => new File(['%PDF-synthetic'], 'synthetic.pdf', { type: 'application/pdf' })
  function enableUpload(max = 1024) { setProxyContentCapabilities({ checks: { ai: 'ok' }, aiContentSharing: true, aiFileUpload: true, aiUploadMaxBytes: max }) }
  it('uses the advertised size limit and reports its actual value before network I/O', async () => {
    enableUpload(1024)
    const file = new File([new Uint8Array(1025)], 'synthetic.pdf', { type: 'application/pdf' })
    const validation = validateLectureFile(file)
    expect(validation.valid).toBe(false); expect(validation.error).toContain(formatFileSize(1024))
    const fetchFn = vi.fn<typeof fetch>()
    expect((await uploadLectureFile(file, { fetchFn })).success).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
    setProxyContentCapabilities({ checks: { ai: 'ok' }, aiContentSharing: true, aiFileUpload: true, aiUploadMaxBytes: 'bad' })
    expect(proxyUploadMaxBytes.value).toBe(20 * 1024 * 1024)
  })
  it('requires both sharing and actual file capability, including native providers without file support', async () => {
    setProxyContentCapabilities({ checks: { ai: 'ok' }, aiContentSharing: true, aiFileUpload: false })
    const fetchFn = vi.fn<typeof fetch>()
    expect((await uploadLectureFile(syntheticFile(), { fetchFn })).success).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
  })
  it('uploads only to this origin, refuses redirects, and gives an honest upload receipt', async () => {
    enableUpload()
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'synthetic-upload', name: 'synthetic.pdf' }, { status: 201 }))
    const progress = vi.fn()
    const result = await uploadLectureFile(syntheticFile(), { fetchFn, onProgress: progress })
    expect(result).toMatchObject({ success: true, file: { id: 'synthetic-upload' } })
    expect(result.analysisText).toBeUndefined()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0]!
    expect(new URL(String(url)).origin).toBe(window.location.origin)
    expect(init?.redirect).toBe('error'); expect(init?.credentials).toBe('same-origin')
    expect((init?.body as FormData).get('file')).toBeInstanceOf(File)
    expect(progress.mock.calls.map(c => c[0])).toEqual([0, 100])
    const denied = await uploadLectureFile(syntheticFile(), { fetchFn, endpoint: 'https://other.example/upload' })
    expect(denied.success).toBe(false); expect(fetchFn).toHaveBeenCalledTimes(1)
  })
  it('does not report success for an invalid upload id or forward a pre-cancelled upload', async () => {
    enableUpload()
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: ' ' }, { status: 201 }))
    expect((await uploadLectureFile(syntheticFile(), { fetchFn })).success).toBe(false)
    const controller = new AbortController(); controller.abort()
    expect((await uploadLectureFile(syntheticFile(), { fetchFn, signal: controller.signal })).success).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
  it.each(['cancel', 'timeout'])('aborts a pending upload on %s without a success receipt', async (kind) => {
    enableUpload()
    vi.useFakeTimers()
    const controller = new AbortController()
    let uploadSignal: AbortSignal | undefined
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      uploadSignal = init?.signal as AbortSignal
      return await new Promise<Response>((_resolve, reject) => {
        uploadSignal!.addEventListener('abort', () => reject(new Error('synthetic abort')), { once: true })
      })
    })
    const resultPromise = uploadLectureFile(syntheticFile(), { fetchFn, signal: controller.signal })
    if (kind === 'cancel') controller.abort()
    else await vi.advanceTimersByTimeAsync(120_000)
    const result = await resultPromise
    expect(uploadSignal?.aborted).toBe(true)
    expect(result.success).toBe(false)
    expect(result.file).toBeUndefined()
    expect(result.error).toBe(translate(currentLang(), kind === 'cancel' ? 'ai.uploadAborted' : 'ai.uploadNetError'))
    expect(vi.getTimerCount()).toBe(0)
  })
  it('reports a malformed response and a blocked redirect without pretending analysis succeeded', async () => {
    enableUpload()
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('invalid json')).mockRejectedValueOnce(new TypeError('redirect refused'))
    expect((await uploadLectureFile(syntheticFile(), { fetchFn })).error).toBe(translate(currentLang(), 'ai.uploadBadJson'))
    expect((await uploadLectureFile(syntheticFile(), { fetchFn })).error).toBe(translate(currentLang(), 'ai.uploadNetError'))
    expect(fetchFn.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
  })
})

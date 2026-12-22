// @vitest-environment happy-dom
import { nextTick, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({ load: vi.fn(), commit: vi.fn() }))
const mockLang = ref('en')
vi.mock('vitepress', () => ({ useData: () => ({ lang: mockLang }) }))
vi.mock('../../docs/.vitepress/theme/debug/flags', () => ({ isEnabled: (flag: string) => flag === 'aiUpload', onFlagsChange: () => () => {} }))
vi.mock('../../docs/.vitepress/theme/components/ai/useLectureContext', async () => {
  const { ref: makeRef } = await import('vue')
  return { useLectureContext: () => ({
    lectureInfo: makeRef({ lectureId: 'SYN-L01', title: 'SYNTHETIC_PRIVATE_TITLE', groupId: 'SYN',
      groupDir: 'synthetic', groupTitle: 'SYNTHETIC_PRIVATE_GROUP' }),
    currentSection: makeRef('SYNTHETIC_PRIVATE_OUTLINE'),
  }) }
})
vi.mock('../../docs/.vitepress/theme/components/ai/sessionStore', async () => {
  const { ref: makeRef } = await import('vue')
  return {
    companionSessionStore: {
      activeSessionId: makeRef(''), ownerSwitchVersion: makeRef(0),
      registerAbort: vi.fn(), loadForLecture: store.load, commitTurn: store.commit,
      beginTurn: () => ({ sessionId: 'synthetic-session', epoch: 0 }),
      getConversationId: () => 'synthetic-old-shared-conversation',
    },
    dbMessagesToChatMessages: () => [],
  }
})
vi.mock('../../docs/.vitepress/theme/components/ai/neonRepository', () => ({ getAllSessions: async () => [] }))

import AiSidebarBody from '../../docs/.vitepress/theme/components/ai/AiSidebarBody.vue'
import ChatContainer from '../../docs/.vitepress/theme/components/ai/ChatContainer.vue'
import { aiState } from '../../docs/.vitepress/theme/components/ai/aiState'
import { setCompanionAdapter } from '../../docs/.vitepress/theme/components/ai/companionRuntime'
import { clearByokConfig, readByokConfig, writeByokConfig } from '../../docs/.vitepress/theme/components/ai/byokClient'
import { hasByokContentSharing, setProxyContentCapabilities } from '../../docs/.vitepress/theme/components/ai/contentSharing'

const QUERY = 'Synthetic deliberate question'
const healthy = { checks: { ai: 'ok' }, aiContentSharing: true, aiFileUpload: true, aiUploadMaxBytes: 1024 }
const uploaded = () => Response.json({ id: 'synthetic-upload-id', name: 'synthetic.pptx' }, { status: 201 })
const chatReply = () => new Response('data: {"event":"message","answer":"Synthetic completed file analysis"}\n\ndata: {"event":"message_end"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
const directReply = () => new Response('data: {"choices":[{"delta":{"content":"Synthetic reply"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
const syntheticFile = (size = 16) => new File([new Uint8Array(size)], 'synthetic.pptx', { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
let wrapper: VueWrapper | null = null

beforeEach(() => {
  clearByokConfig(); setProxyContentCapabilities(null); setCompanionAdapter('proxy')
  aiState.clearQuotedText(); aiState.consumePendingAction(); aiState.openSidebar()
  store.load.mockReset().mockResolvedValue({ sessionId: '', messages: [] })
  store.commit.mockReset().mockResolvedValue(true)
})
afterEach(() => {
  wrapper?.unmount(); wrapper = null
  aiState.closeSidebar(); clearByokConfig(); setProxyContentCapabilities(null); setCompanionAdapter('off')
  vi.unstubAllGlobals(); vi.restoreAllMocks()
})
async function openSidebar(fetchFn: typeof fetch) {
  vi.stubGlobal('fetch', fetchFn)
  wrapper = mount(AiSidebarBody, { global: { stubs: { SessionHistoryDrawer: true, MarkdownRenderer: true } } })
  await flushPromises()
  return wrapper.getComponent(ChatContainer)
}

describe('AI sharing controls use the real upload and chat clients', () => {
  it('uploads the selected file and attaches its returned id to an actual analysis request', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return Response.json(healthy)
      if (String(url).endsWith('/upload')) return uploaded()
      if (String(url).endsWith('/chat')) return chatReply()
      throw new Error(`Unexpected synthetic request: ${url}`)
    })
    const container = await openSidebar(fetchFn)
    expect(container.props('canUpload')).toBe(true)
    const input = wrapper!.get('input[type="file"]')
    const file = syntheticFile()
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()
    const upload = fetchFn.mock.calls.find(([url]) => String(url).endsWith('/upload'))!
    const chat = fetchFn.mock.calls.find(([url]) => String(url).endsWith('/chat'))!
    expect((upload[1]!.body as FormData).get('file')).toBe(file)
    expect(upload[1]!.redirect).toBe('error')
    expect(JSON.parse(String(chat[1]!.body)).files).toEqual([{ type: 'document', transfer_method: 'local_file', upload_file_id: 'synthetic-upload-id' }])
    expect(JSON.parse(String(chat[1]!.body)).query).toContain('attached course file')
    expect(store.commit).toHaveBeenCalledTimes(1)
    expect(store.commit.mock.calls[0]![0].assistantMessage.content).toBe('Synthetic completed file analysis')
  })

  it('hides upload by default and sends a typed query without automatic lecture metadata or the old conversation', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith('/health')
      ? Response.json({ ...healthy, aiContentSharing: false }) : chatReply())
    const container = await openSidebar(fetchFn)
    expect(container.props('canUpload')).toBe(false)
    expect(wrapper!.find('input[type="file"]').exists()).toBe(false)
    container.vm.$emit('send', { query: QUERY, scope: 'lecture' })
    await flushPromises()
    const chat = fetchFn.mock.calls.find(([url]) => String(url).endsWith('/chat'))!
    expect(JSON.parse(String(chat[1]!.body))).toMatchObject({ query: QUERY, inputs: {}, conversation_id: '' })
    expect(String(chat[1]!.body)).not.toContain('SYNTHETIC_PRIVATE')
  })

  it('blocks a server with no privacy contract and explains the paired upgrade', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ checks: { ai: 'ok' } }))
    const container = await openSidebar(fetchFn)
    container.vm.$emit('send', { query: QUERY, scope: 'lecture' })
    await flushPromises()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(container.props('messages')?.at(-1)?.error).toContain('frontend and backend together')
    expect(store.commit).not.toHaveBeenCalled()
  })

  it('uses the advertised size limit before uploading from the component', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json(healthy))
    const container = await openSidebar(fetchFn)
    container.vm.$emit('uploadPptx', syntheticFile(1025))
    await flushPromises()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(container.props('messages')?.at(-1)?.error).toContain('1.0 KB')
    expect(store.commit).not.toHaveBeenCalled()
  })

  it('keeps a cancelled upload from starting analysis after a pending session reload completes', async () => {
    let finishReload!: (value: { sessionId: string; messages: never[] }) => void
    store.load.mockReturnValue(new Promise(resolve => { finishReload = resolve }))
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith('/health') ? Response.json(healthy) : uploaded())
    const container = await openSidebar(fetchFn)
    container.vm.$emit('uploadPptx', syntheticFile())
    await flushPromises()
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith('/upload'))).toBe(true)
    container.vm.$emit('stop')
    finishReload({ sessionId: '', messages: [] })
    await flushPromises()
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith('/chat'))).toBe(false)
    expect(store.commit).not.toHaveBeenCalled()
  })

  it('aborts a pending upload when the sidebar unmounts and sends no analysis', async () => {
    let uploadSignal: AbortSignal | undefined
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith('/health')) return Response.json(healthy)
      uploadSignal = init?.signal as AbortSignal
      return await new Promise<Response>((_resolve, reject) => uploadSignal!.addEventListener('abort', () => reject(new Error('synthetic abort')), { once: true }))
    })
    const container = await openSidebar(fetchFn)
    container.vm.$emit('uploadPptx', syntheticFile())
    await flushPromises()
    wrapper!.unmount(); wrapper = null
    await flushPromises()
    expect(uploadSignal?.aborted).toBe(true)
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith('/chat'))).toBe(false)
    expect(store.commit).not.toHaveBeenCalled()
  })

  it('requires the visible BYOK checkbox and clears it when the endpoint changes', async () => {
    const cfg = { enabled: true, baseUrl: 'https://chosen.example/v1', apiKey: 'synthetic-key', model: 'synthetic-model', remember: false }
    writeByokConfig(cfg)
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url) === '/api/tools'
      ? Response.json({ tools: [], maxSteps: 1 }) : directReply())
    const container = await openSidebar(fetchFn)
    const toggle = wrapper!.get('[data-ai-content-sharing-toggle]')
    expect((toggle.element as HTMLInputElement).checked).toBe(false)
    container.vm.$emit('send', { query: QUERY, scope: 'lecture' }); await flushPromises()
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body)).messages).toEqual([{ role: 'user', content: QUERY }])
    await toggle.setValue(true)
    expect(hasByokContentSharing(readByokConfig())).toBe(true)
    container.vm.$emit('send', { query: QUERY, scope: 'lecture' }); await flushPromises()
    expect(String(fetchFn.mock.calls.at(-1)![1]!.body)).toContain('SYNTHETIC_PRIVATE_TITLE')
    writeByokConfig({ baseUrl: 'https://other.example/v1' }); await nextTick()
    expect((toggle.element as HTMLInputElement).checked).toBe(false)
    container.vm.$emit('send', { query: QUERY, scope: 'lecture' }); await flushPromises()
    expect(JSON.parse(String(fetchFn.mock.calls.at(-1)![1]!.body)).messages).toEqual([{ role: 'user', content: QUERY }])
  })
})

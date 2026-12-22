// @vitest-environment happy-dom
// Actual sidebar/toolbar/consumer; only transport, persistence and render-only dependencies are synthetic.
import { nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({ load: vi.fn(), commit: vi.fn() }))
vi.mock('../../../docs/.vitepress/i18n/index.ts', () => ({
  currentLang: () => 'zh-CN', translate: (_lang: string, key: string) => key,
}))
vi.mock('../../../docs/.vitepress/i18n/useT.ts', async () => {
  const { ref } = await import('vue')
  return { useT: () => ({ lang: ref('zh-CN'), t: (key: string) => key }) }
})
vi.mock('../../../docs/.vitepress/theme/debug/flags', () => ({ isEnabled: () => false }))
vi.mock('../../../docs/.vitepress/theme/components/ai/useLectureContext', async () => {
  const { ref } = await import('vue')
  return { useLectureContext: () => ({
    lectureInfo: ref({ lectureId: 'SYN-L03', title: 'Synthetic title', groupId: 'SYN', groupDir: 'synthetic', groupTitle: 'Synthetic group' }),
    currentSection: ref('Synthetic outline'),
  }) }
})
vi.mock('../../../docs/.vitepress/theme/components/ai/sessionStore', async () => {
  const { ref } = await import('vue')
  return { companionSessionStore: {
    activeSessionId: ref(''), ownerSwitchVersion: ref(0), registerAbort: vi.fn(),
    loadForLecture: store.load, commitTurn: store.commit,
    beginTurn: () => ({ sessionId: 'synthetic-session', epoch: 0 }),
    getConversationId: () => 'conv-qa-1',
  }, dbMessagesToChatMessages: () => [] }
})
vi.mock('../../../docs/.vitepress/theme/components/ai/neonRepository', () => ({ getAllSessions: async () => [] }))
vi.mock('../../../docs/.vitepress/theme/components/ai/pptxUploader', () => ({ uploadLectureFile: () => { throw new Error('No uploads in timing regression') } }))
vi.mock('../../../docs/.vitepress/theme/components/ai/ChatContainer.vue', () => ({ default: {
  name: 'ChatContainer', props: ['messages', 'isStreaming', 'statusState'], emits: ['send'], template: '<div class="synthetic-renderer"/>',
} }))
vi.mock('../../../docs/.vitepress/theme/components/ai/SessionHistoryDrawer.vue', () => ({ default: { template: '<div/>' } }))
vi.mock('../../../docs/.vitepress/theme/components/ai/ConceptAuthorPanel.vue', () => ({ default: { template: '<div/>' } }))
vi.mock('../../../docs/.vitepress/theme/components/ai/conceptAuthorClient', () => ({
  probeLocalAuthorSession: async () => ({ isLocalAuthor: false }), fetchDevConceptsList: async () => [],
}))
vi.mock('../../../docs/.vitepress/concepts/names.ts', () => ({ normalizeConceptName: (value: string) => value }))

import AiSidebar from '../../../docs/.vitepress/theme/components/ai/AiSidebar.vue'
import SelectionToolbarMenu from '../../../docs/.vitepress/theme/components/ai/SelectionToolbarMenu.vue'
import { aiState } from '../../../docs/.vitepress/theme/components/ai/aiState'
import { useDifyChat } from '../../../docs/.vitepress/theme/components/ai/useDifyChat'
import { setCompanionAdapter } from '../../../docs/.vitepress/theme/components/ai/companionRuntime'
import { BYOK_CHANGED_EVENT, clearByokConfig, readByokConfig, writeByokConfig } from '../../../docs/.vitepress/theme/components/ai/byokClient'
import { proxyPrivacyReady, proxyContentSharing, setByokContentSharing, setProxyContentCapabilities } from '../../../docs/.vitepress/theme/components/ai/contentSharing'

const health = { ok: true, checks: { db: 'ok', ai: 'ok', notion: 'off' }, aiContentSharing: true, aiFileUpload: false }
const directConfig = { enabled: true, baseUrl: 'https://chosen.example/v1', apiKey: 'synthetic-key', model: 'synthetic-model', remember: false }
const replacementConfig = { ...directConfig, baseUrl: 'https://replacement.example/v1', apiKey: 'synthetic-replacement-key', model: 'synthetic-replacement-model' }
type Payload = { action?: string; inputs?: { selection?: string }; query?: string; conversation_id?: string }
type HealthWaiter = { resolve: (response: Response) => void; reject: (reason: Error) => void }
let chatRequests: Payload[]
let directRequests: Array<{ url: string; body: string }>
let toolRequests: number
let healthReads: number
let healthResponse: unknown
let deferHealth: boolean
let healthWaiters: HealthWaiter[]
let deferChat: boolean
let chatResolvers: Array<() => void>
let reloadResolvers: Array<() => void>
let body: VueWrapper | undefined
let toolbar: VueWrapper | undefined

// Same inline wire protocol as ai-prompts.spec.ts, independent of the shared chat.sse fixture.
function inlineSse(payload: Payload): string {
  return `data: {"event":"agent_message","conversation_id":"conv-qa-1","answer":"Action=${payload.action || 'none'} Sel=${payload.inputs?.selection || ''}"}\n\ndata: {"event":"message_end","conversation_id":"conv-qa-1","metadata":{"usage":{"prompt_tokens":4,"completion_tokens":4,"total_tokens":8}}}\n\n`
}

beforeEach(() => {
  chatRequests = []; directRequests = []; toolRequests = 0; healthReads = 0
  healthResponse = health; deferHealth = false; healthWaiters = []
  deferChat = false; chatResolvers = []; reloadResolvers = []
  store.load.mockReset().mockResolvedValue({ sessionId: '', messages: [] })
  store.commit.mockReset().mockResolvedValue(true)
  clearByokConfig(); setByokContentSharing(false); setCompanionAdapter('proxy'); setProxyContentCapabilities(null)
  aiState.closeSidebar(); aiState.clearQuotedText(); aiState.consumePendingAction()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === '/api/health') {
      healthReads += 1
      if (deferHealth) return new Promise<Response>((resolve, reject) => healthWaiters.push({ resolve, reject }))
      return Response.json(healthResponse)
    }
    if (String(url) === '/api/ai/chat') {
      const payload = JSON.parse(String(init?.body || '{}')) as Payload
      chatRequests.push(payload)
      const response = () => new Response(inlineSse(payload), { headers: { 'Content-Type': 'text/event-stream' } })
      if (deferChat) return new Promise<Response>((resolve) => chatResolvers.push(() => resolve(response())))
      return response()
    }
    if (String(url) === '/api/tools') {
      toolRequests += 1
      return Response.json({ tools: [], maxSteps: 1 })
    }
    if ([directConfig, replacementConfig].some(config => String(url) === config.baseUrl + '/chat/completions')) {
      directRequests.push({ url: String(url), body: String(init?.body) })
      return new Response('data: {"choices":[{"delta":{"content":"Synthetic direct reply"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }
    throw new Error(`Unexpected synthetic transport URL: ${String(url)}`)
  }))
})

afterEach(async () => {
  toolbar?.unmount(); toolbar = undefined
  body?.unmount(); body = undefined
  healthWaiters.forEach(({ resolve }) => resolve(Response.json(health)))
  chatResolvers.forEach((resolve) => resolve())
  reloadResolvers.forEach((resolve) => resolve())
  await flushPromises()
  aiState.closeSidebar(); aiState.clearQuotedText(); aiState.consumePendingAction()
  clearByokConfig(); setByokContentSharing(false); setProxyContentCapabilities(null); setCompanionAdapter('off')
  vi.unstubAllGlobals(); vi.restoreAllMocks()
})

const container = () => body!.getComponent({ name: 'ChatContainer' })

async function openReady() {
  aiState.openSidebar()
  body = mount(AiSidebar)
  await vi.waitFor(() => {
    expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(true)
    expect(proxyPrivacyReady.value).toBe(true)
  })
}

async function firstSidebarAction() {
  await openReady()
  container().vm.$emit('send', { query: '', actionId: 'quiz', scope: 'lecture' })
  await flushPromises()
  expect(chatRequests).toHaveLength(1)
  expect(container().props('isStreaming')).toBe(false)
  expect(container().props('messages')[1]).toMatchObject({ content: 'Action=quiz Sel=', isStreaming: false })
  expect(Boolean(container().props('messages')[1].isError)).toBe(false)
}

async function clickSelectionAction(selectedText = 'Synthetic selection', immediatelyAfterClick?: () => void) {
  toolbar?.unmount()
  toolbar = mount(SelectionToolbarMenu, {
    props: { visible: true, selectedText, rect: { top: 20, left: 20, bottom: 40, width: 100 },
      meta: { sectionHeading: '', beforeContext: '', afterContext: '', lecturePath: '/synthetic/L03', conceptSlug: '' } },
    global: { stubs: { Teleport: true } },
  })
  await nextTick()
  const clicked = toolbar.get('[data-ai-toolbar-action="explain"]').trigger('click')
  immediatelyAfterClick?.()
  await clicked
  await flushPromises()
}

async function closeBody() {
  aiState.closeSidebar()
  await nextTick()
  expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(false)
  expect(proxyPrivacyReady.value).toBe(false)
}

async function pendingReopen() {
  await firstSidebarAction()
  await closeBody()
  deferHealth = true
  await clickSelectionAction()
  expect(chatRequests).toHaveLength(1)
  expect(healthWaiters).toHaveLength(1)
}

async function settleHealth(waiter = healthWaiters[0]!, response = Response.json(health)) {
  waiter.resolve(response)
  await flushPromises()
  await nextTick()
}

function holdReload() {
  store.load.mockImplementation(() => new Promise(resolve => {
    reloadResolvers.push(() => resolve({ sessionId: '', messages: [] }))
  }))
}

describe('quick actions wait for the current health result across the actual sidebar lifetime', () => {
  it('cancels a toolbar action closed before the first lazy body is created', async () => {
    body = mount(AiSidebar)
    await clickSelectionAction('Synthetic cancelled before body', () => {
      expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(false)
      expect(store.load).not.toHaveBeenCalled(); expect(healthReads).toBe(0)
      aiState.closeSidebar()
    })
    expect(body.findComponent({ name: 'ChatContainer' }).exists()).toBe(false)
    aiState.openSidebar()
    await vi.waitFor(() => expect(proxyPrivacyReady.value).toBe(true))
    expect(chatRequests).toHaveLength(0); expect(aiState.pendingAction).toBeNull()
  })

  it('cancels a toolbar action when the service changes before the first lazy body is created', async () => {
    writeByokConfig(directConfig); setByokContentSharing(true, readByokConfig())
    body = mount(AiSidebar)
    await clickSelectionAction('Synthetic old service before body', () => {
      expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(false)
      expect(store.load).not.toHaveBeenCalled(); expect(healthReads).toBe(0)
      writeByokConfig(replacementConfig); setByokContentSharing(true, readByokConfig())
    })
    expect(directRequests).toHaveLength(0); expect(toolRequests).toBe(0)
    expect(aiState.pendingAction).toBeNull()
    await clickSelectionAction('Synthetic new service deliberate action')
    expect(directRequests).toHaveLength(1)
    expect(directRequests[0]!.url).toBe(replacementConfig.baseUrl + '/chat/completions')
    expect(directRequests[0]!.body).toContain('Synthetic new service deliberate action')
  })

  it('cancels a toolbar action when its shell unmounts before the first lazy body is created', async () => {
    body = mount(AiSidebar)
    await clickSelectionAction('Synthetic unmounted shell selection', () => {
      expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(false)
      expect(store.load).not.toHaveBeenCalled(); expect(healthReads).toBe(0)
      body!.unmount(); body = undefined
    })
    body = mount(AiSidebar)
    await vi.waitFor(() => expect(proxyPrivacyReady.value).toBe(true))
    expect(chatRequests).toHaveLength(0); expect(aiState.pendingAction).toBeNull()
  })

  it('direct consumer completes both sequential requests with the original inline SSE', async () => {
    setProxyContentCapabilities(health)
    const finished = vi.fn()
    const chat = useDifyChat({ adapter: 'proxy', fallbackToMock: false, onFinish: finished })
    const first = await chat.sendMessage('', { current_lecture: 'SYN-L03', selection: '' }, { actionId: 'quiz' })
    const second = await chat.sendMessage('', { current_lecture: 'SYN-L03', selection: 'Synthetic selection' }, { actionId: 'explain' })
    expect(chatRequests).toHaveLength(2); expect(finished).toHaveBeenCalledTimes(2)
    expect(chat.isStreaming.value).toBe(false); expect(first?.ok).toBe(true); expect(second?.ok).toBe(true)
  })

  it('sends the second toolbar action while the sidebar remains open', async () => {
    await firstSidebarAction(); await clickSelectionAction()
    expect(chatRequests).toHaveLength(2)
    expect(chatRequests[1]).toMatchObject({ action: 'explain', inputs: { selection: 'Synthetic selection' } })
  })

  it('sends the second action after remount with immediate health', async () => {
    await firstSidebarAction(); await closeBody(); await clickSelectionAction()
    expect(chatRequests).toHaveLength(2)
    expect(chatRequests[1]).toMatchObject({ action: 'explain', inputs: { selection: 'Synthetic selection' } })
  })

  it('retains the second action until delayed fresh health explicitly permits it', async () => {
    await pendingReopen()
    expect(aiState.pendingAction?.actionId).toBe('explain')
    expect(proxyPrivacyReady.value).toBe(false)
    await settleHealth()
    expect(proxyPrivacyReady.value).toBe(true); expect(proxyContentSharing.value).toBe(true)
    expect(chatRequests).toHaveLength(2)
    expect(chatRequests[1]).toMatchObject({ action: 'explain', inputs: { selection: 'Synthetic selection' } })
    expect(aiState.pendingAction).toBeNull()
  })

  it('also sends when fresh health finishes before the toolbar action', async () => {
    await firstSidebarAction(); await closeBody()
    aiState.openSidebar()
    await vi.waitFor(() => expect(proxyPrivacyReady.value).toBe(true))
    await clickSelectionAction()
    expect(chatRequests).toHaveLength(2)
  })

  it.each(['denied', 'unknown', 'http-error', 'invalid-json', 'network-error'] as const)('settles %s health without sending or retaining an action for a future probe', async (kind) => {
    await pendingReopen()
    if (kind === 'network-error') {
      healthWaiters[0]!.reject(new Error('Synthetic health failure'))
      await flushPromises()
    } else {
      const response = kind === 'denied' ? Response.json({ ...health, aiContentSharing: false })
        : kind === 'unknown' ? Response.json({ checks: { ai: 'ok' } })
          : kind === 'http-error' ? new Response('', { status: 503 })
            : new Response('not json')
      await settleHealth(healthWaiters[0]!, response)
    }
    expect(chatRequests).toHaveLength(1); expect(directRequests).toHaveLength(0); expect(toolRequests).toBe(0)
    expect(aiState.pendingAction).toBeNull()
    expect(container().props('isStreaming')).toBe(false)
    expect(container().props('messages').at(-1)).toMatchObject({ isError: true,
      error: kind === 'denied' ? 'ai.errContentSharingDisabled' : 'ai.errContentSharingUnavailable' })
    deferHealth = false
    window.dispatchEvent(new CustomEvent(BYOK_CHANGED_EVENT))
    await flushPromises()
    expect(proxyContentSharing.value).toBe(true)
    expect(chatRequests).toHaveLength(1)
  })

  it('cancels on close and does not replay on a later plain reopen', async () => {
    await pendingReopen()
    aiState.closeSidebar(); await nextTick()
    expect(aiState.pendingAction).toBeNull()
    await settleHealth()
    expect(proxyPrivacyReady.value).toBe(false)
    deferHealth = false; aiState.openSidebar(); await flushPromises()
    expect(proxyPrivacyReady.value).toBe(true)
    expect(chatRequests).toHaveLength(1)
  })

  it('ignores an old mount health response while a new selected action waits for its own response', async () => {
    await pendingReopen()
    const old = healthWaiters[0]!
    await closeBody()
    await clickSelectionAction('Synthetic newer selection')
    expect(healthWaiters).toHaveLength(2)
    await settleHealth(old)
    expect(proxyPrivacyReady.value).toBe(false)
    expect(chatRequests).toHaveLength(1)
    expect(aiState.pendingAction?.selectedText).toBe('Synthetic newer selection')
    await settleHealth(healthWaiters[1]!)
    expect(chatRequests).toHaveLength(2)
    expect(chatRequests[1]?.inputs?.selection).toBe('Synthetic newer selection')
  })

  it('cancels the pending action and capability update when the entire wrapper unmounts', async () => {
    await pendingReopen()
    body!.unmount(); body = undefined
    expect(aiState.pendingAction).toBeNull()
    await settleHealth()
    expect(proxyPrivacyReady.value).toBe(false)
    expect(chatRequests).toHaveLength(1)
  })

  it('keeps only the latest selection while the current health probe is pending', async () => {
    await pendingReopen()
    await clickSelectionAction('Synthetic replacement selection')
    await settleHealth()
    expect(chatRequests).toHaveLength(2)
    expect(chatRequests[1]?.inputs?.selection).toBe('Synthetic replacement selection')
    expect(healthReads).toBe(2)
  })

  it('cancels a queued action on close even when the first stream keeps the body mounted', async () => {
    await openReady(); deferChat = true
    container().vm.$emit('send', { query: '', actionId: 'quiz', scope: 'lecture' })
    await flushPromises(); await clickSelectionAction()
    expect(container().props('isStreaming')).toBe(true)
    expect(aiState.pendingAction?.actionId).toBe('explain')
    aiState.closeSidebar(); await nextTick()
    expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(true)
    expect(aiState.pendingAction).toBeNull()
    deferChat = false; chatResolvers[0]!(); await flushPromises()
    expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(false)
    aiState.openSidebar(); await flushPromises()
    expect(chatRequests).toHaveLength(1)
  })

  it('ignores refreshed health after a streaming body is closed again', async () => {
    await openReady(); deferChat = true
    container().vm.$emit('send', { query: '', actionId: 'quiz', scope: 'lecture' })
    await flushPromises(); aiState.closeSidebar(); await nextTick()
    deferHealth = true; await clickSelectionAction()
    expect(healthWaiters).toHaveLength(1)
    aiState.closeSidebar(); await nextTick()
    expect(body!.findComponent({ name: 'ChatContainer' }).exists()).toBe(true)
    await settleHealth()
    expect(proxyPrivacyReady.value).toBe(false); expect(aiState.pendingAction).toBeNull()
    expect(chatRequests).toHaveLength(1)
  })

  it('does not start after close while session loading finishes later than health', async () => {
    await firstSidebarAction(); await closeBody(); holdReload()
    await clickSelectionAction()
    expect(proxyPrivacyReady.value).toBe(true); expect(reloadResolvers).toHaveLength(1)
    aiState.closeSidebar(); await nextTick()
    reloadResolvers[0]!(); await flushPromises()
    expect(chatRequests).toHaveLength(1)
  })

  it('does not retarget a consumed action to a new configured service after session loading', async () => {
    await firstSidebarAction(); await closeBody(); holdReload()
    await clickSelectionAction()
    expect(aiState.pendingAction).toBeNull(); expect(reloadResolvers).toHaveLength(1)
    writeByokConfig(directConfig)
    setByokContentSharing(true, readByokConfig())
    reloadResolvers[0]!(); await flushPromises()
    expect(chatRequests).toHaveLength(1); expect(directRequests).toHaveLength(0); expect(toolRequests).toBe(0)
    await clickSelectionAction('Synthetic deliberate new service action')
    expect(directRequests).toHaveLength(1)
    expect(directRequests[0]!.body).toContain('Synthetic deliberate new service action')
  })

  it('replaces an action waiting for session loading instead of sending the older selection', async () => {
    await firstSidebarAction(); await closeBody(); holdReload()
    await clickSelectionAction(); await clickSelectionAction('Synthetic replacement after health')
    reloadResolvers[0]!(); await flushPromises()
    expect(chatRequests).toHaveLength(2)
    expect(chatRequests[1]?.inputs?.selection).toBe('Synthetic replacement after health')
  })

  it('invalidates pending proxy health on BYOK change and keeps explicit consent required for a new action', async () => {
    await pendingReopen()
    writeByokConfig(directConfig)
    await settleHealth()
    expect(aiState.pendingAction).toBeNull(); expect(proxyPrivacyReady.value).toBe(false)
    expect(chatRequests).toHaveLength(1); expect(directRequests).toHaveLength(0)
    await clickSelectionAction('Synthetic unconsented selection')
    expect(directRequests).toHaveLength(0); expect(toolRequests).toBe(0)
    expect(container().props('messages').at(-1)).toMatchObject({ isError: true, error: 'ai.errContentSharingDisabled' })
    setByokContentSharing(true, readByokConfig())
    await clickSelectionAction('Synthetic explicitly consented selection')
    expect(directRequests).toHaveLength(1)
    expect(directRequests[0]!.body).toContain('Synthetic explicitly consented selection')
  })

  it('preserves a typed query-only turn when the known proxy policy denies automatic site content', async () => {
    healthResponse = { ...health, aiContentSharing: false }
    await openReady()
    container().vm.$emit('send', { query: 'Synthetic deliberate query', scope: 'lecture' })
    await flushPromises()
    expect(chatRequests).toEqual([{ query: 'Synthetic deliberate query', inputs: {}, conversation_id: '', response_mode: 'streaming', lang: 'zh' }])
    expect(JSON.stringify(chatRequests)).not.toContain('Synthetic title')
  })
})

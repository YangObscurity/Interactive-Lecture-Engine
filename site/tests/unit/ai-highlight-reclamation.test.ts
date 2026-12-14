// @vitest-environment happy-dom
/**
 * W1 unit tests:
 *  - MarkdownRenderer.vue: shiki/core + JS regex engine + on-demand allowlisted language loading + ai.highlight pool
 *    reclamation (`trim('idle')`/`trim('all')`, `onAccessChange` retention, 60_000 ms close grace timer + cancel)
 *  - useLectureContext.ts: scroll & selectionchange listeners gated on aiState.isOpen
 *  - AiSidebar.vue: closed-state shell deferral (0 /api/db/* fetches while closed)
 */
import { defineComponent, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Window } from 'happy-dom'
import { installHappyDomWhatwgShims } from '../setup/happyDomPurify'

// Install happy-dom v20 WHATWG shims BEFORE importing MarkdownRenderer (which initializes DOMPurify)
installHappyDomWhatwgShims(window as unknown as Window)

const mockRoutePath = ref('/mea/L01')
const mockLang = ref('zh-CN')
const mockSite = ref({
  base: '/',
  locales: {
    root: { lang: 'zh-CN' },
    en: { lang: 'en' },
  },
})

vi.mock('vitepress', () => ({
  useRoute: () => ({ path: mockRoutePath.value, data: { frontmatter: {} } }),
  useData: () => ({
    lang: mockLang,
    site: mockSite,
    theme: ref({ groups: [{ id: 'MEA', dir: 'mea', title: 'Measurement' }] }),
    frontmatter: ref({}),
    page: ref({ title: 'L01', frontmatter: {} }),
    isDark: ref(false),
  }),
}))

const { reclamationManager, POOL_DEFAULTS } = await import('../../docs/.vitepress/theme/core/reclamation')
const { aiState } = await import('../../docs/.vitepress/theme/components/ai/aiState')
const { __getLectureContextListenerCountForTests, useLectureContext } = await import(
  '../../docs/.vitepress/theme/components/ai/useLectureContext'
)
const { default: MarkdownRenderer } = await import('../../docs/.vitepress/theme/components/ai/MarkdownRenderer.vue')

describe('MarkdownRenderer shiki/core & ai.highlight reclamation', () => {
  beforeEach(() => {
    aiState.closeSidebar()
    reclamationManager.trim('all')
  })

  afterEach(() => {
    vi.useRealTimers()
    aiState.closeSidebar()
    reclamationManager.trim('all')
  })

  it('loads allowlisted Shiki language on demand without caching fallback, then populates ai.highlight pool', async () => {
    const wrapper = mount(MarkdownRenderer, {
      props: {
        content: '```python\ndef add(a, b):\n    return a + b\n```',
      },
    })

    await vi.waitFor(
      () => {
        const spans = wrapper.element.querySelectorAll('span.line > span[style*="--shiki-light"]')
        expect(spans.length).toBeGreaterThanOrEqual(4)
      },
      { timeout: 5000 },
    )

    const stats = reclamationManager.describe().pools['ai.highlight']
    expect(stats.maxEntries).toBe(POOL_DEFAULTS['ai.highlight'].maxEntries)
    expect(stats.maxBytes).toBe(POOL_DEFAULTS['ai.highlight'].maxBytes)
    expect(stats.entries).toBe(1)
    expect(stats.approxBytes).toBeGreaterThan(0)

    // onAccessChange retains cached syntax HTML while updating accessEpoch
    reclamationManager.onAccessChange(42)
    const afterAccess = reclamationManager.describe().pools['ai.highlight']
    expect(afterAccess.entries).toBe(1)
    expect(afterAccess.accessEpoch).toBe(42)

    // trim('idle') clears ai.highlight pool
    const evicted = reclamationManager.trim('idle')
    expect(evicted).toBeGreaterThanOrEqual(1)
    const afterTrim = reclamationManager.describe().pools['ai.highlight']
    expect(afterTrim.entries).toBe(0)
    expect(afterTrim.evictions).toBeGreaterThanOrEqual(1)

    wrapper.unmount()
  })

  it('clears ai.highlight 60_000 ms after AI sidebar closes and cancels timer if reopened', async () => {
    aiState.openSidebar()
    const wrapper = mount(MarkdownRenderer, {
      props: {
        content: '```c\nint main(void) { return 0; }\n```',
      },
    })

    await vi.waitFor(
      () => {
        expect(reclamationManager.describe().pools['ai.highlight'].entries).toBeGreaterThanOrEqual(1)
      },
      { timeout: 5000 },
    )

    vi.useFakeTimers()

    // Close sidebar, advance 50s (< 60s), reopen -> cancels eviction
    aiState.closeSidebar()
    await nextTick()
    await vi.advanceTimersByTimeAsync(50_000)
    expect(reclamationManager.describe().pools['ai.highlight'].entries).toBeGreaterThanOrEqual(1)

    aiState.openSidebar()
    await nextTick()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reclamationManager.describe().pools['ai.highlight'].entries).toBeGreaterThanOrEqual(1)

    // Close sidebar and stay closed >= 60_000 ms -> pool cleared
    aiState.closeSidebar()
    await nextTick()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reclamationManager.describe().pools['ai.highlight'].entries).toBe(0)
    expect(reclamationManager.describe().pools['ai.highlight'].evictions).toBeGreaterThanOrEqual(1)

    wrapper.unmount()
  })
})

describe('useLectureContext & AiSidebar closed-state deferral', () => {
  beforeEach(() => {
    aiState.closeSidebar()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    aiState.closeSidebar()
  })

  it('attaches scroll/selectionchange listeners only while aiState.isOpen is true', async () => {
    const Probe = defineComponent({
      setup() {
        const ctx = useLectureContext()
        return { ctx }
      },
      template: '<div />',
    })

    const w = mount(Probe)
    await nextTick()
    expect(__getLectureContextListenerCountForTests()).toBe(0)

    aiState.openSidebar()
    await nextTick()
    expect(__getLectureContextListenerCountForTests()).toBe(1)

    aiState.closeSidebar()
    await nextTick()
    expect(__getLectureContextListenerCountForTests()).toBe(0)

    aiState.openSidebar()
    await nextTick()
    expect(__getLectureContextListenerCountForTests()).toBe(1)

    w.unmount()
    expect(__getLectureContextListenerCountForTests()).toBe(0)
  })

  it('keeps AiSidebarBody deferred with 0 /api/db/* fetches while sidebar is closed', async () => {
    const fetchSpy = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)

    const aiSidebarSpecifier = '../../docs/.vitepress/theme/components/ai/AiSidebar.vue'
    const { default: AiSidebar } = (await import(/* @vite-ignore */ aiSidebarSpecifier)) as {
      default: ReturnType<typeof defineComponent>
    }
    const w = mount(AiSidebar)
    await nextTick()

    expect(w.find('.ai-trigger-tab').exists()).toBe(true)
    const shell = w.find('.ai-sidebar-shell')
    expect(shell.exists()).toBe(true)
    expect(shell.attributes('inert')).toBeDefined()
    expect(w.find('.chat-container').exists()).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()

    w.unmount()
  })
})

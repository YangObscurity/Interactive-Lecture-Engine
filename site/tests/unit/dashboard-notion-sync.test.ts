// @vitest-environment happy-dom
/**
 * Unit tests for Dashboard Notion Dynamic Sync:
 * - Config load, dirty tracking, validation (inline regex & threshold), and save (PUT /api/admin/notion-sync/config)
 * - !tokenConfigured banner & server-side token safety (no token input field in DOM)
 * - Preview / dry-run diff rendering across all 4 tabs (statusChanges, newNodes, prereqChanges, unmatched)
 * - Apply confirmation flow via ask() modal (cancel vs confirm -> POST /api/admin/notion-sync/apply)
 * - PageRuntime.vue mounting in dev vs online modes
 * - Static compliance: zero raw colors, zero hardcoded CJK, matching zh-CN/en dsh.ns.* keys & placeholders
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ref } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

enableAutoUnmount(afterEach)

const mockLang = ref('zh-CN')
vi.mock('vitepress', () => ({
  useData: () => ({
    lang: mockLang,
    theme: ref({}),
    site: ref({ base: '/' }),
  }),
  withBase: (p: string) => p,
}))

import { dashboardEn } from '../../docs/.vitepress/i18n/dashboard.en'
import { dashboardZhCN } from '../../docs/.vitepress/i18n/dashboard.zh-CN'
import {
  createDefaultNotionSyncConfig,
  setApiOrigin,
  type NotionSyncConfig,
  type NotionSyncConfigPayload,
  type NotionSyncRunResult,
} from '../../docs/.vitepress/theme/api/admin'
import NotionSyncPanel from '../../docs/.vitepress/theme/dashboard/pages/NotionSyncPanel.vue'
import PageRuntime from '../../docs/.vitepress/theme/dashboard/pages/PageRuntime.vue'
import {
  answerAsk,
  askState,
  dashboardState,
  isPageDirty,
  resetAuthState,
} from '../../docs/.vitepress/theme/dashboard/useDashboard'

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makePreviewResult(dryRun = true): NotionSyncRunResult {
  return {
    ok: true,
    dryRun,
    ranAt: '2026-12-15T10:00:00.000Z',
    targetUserId: 'u-admin',
    stats: {
      totalNotionPages: 5,
      matchedCount: 4,
      statusChangeCount: 1,
      newNodeCount: 1,
      prereqChangeCount: 1,
      unmatchedCount: 1,
    },
    statusChanges: [
      {
        lectureId: 'g01/L01',
        nodeId: 'G01-L01',
        notionPageId: 'page-1',
        title: 'Lecture 1 Intro',
        fromStatus: '未开始',
        toStatus: '已完成',
        matchedBy: 'lecture_id_prop',
        rawNotionStatus: 'Done',
      },
    ],
    newNodes: [
      {
        notionPageId: 'page-2',
        nodeId: 'G02-L01',
        lectureId: 'g02/L01',
        title: 'New Lecture Node',
        status: '学习中',
        prerequisites: ['G01-L01'],
      },
    ],
    prereqChanges: [
      {
        nodeId: 'G01-L02',
        lectureId: 'g01/L02',
        title: 'Lecture 2 Timing',
        added: ['G01-L01'],
        removed: ['G01-L00'],
        before: ['G01-L00'],
        after: ['G01-L01'],
      },
    ],
    unmatched: [
      {
        notionPageId: 'page-9',
        title: 'Ambiguous Topic',
        rawId: 'RAW-9',
        rawStatus: 'Reading',
        reason: 'ambiguous_title_match',
        candidates: [
          { lectureId: 'g01/L03', nodeId: 'G01-L03', title: 'Topic A', score: 0.75 },
          { lectureId: 'g01/L04', nodeId: 'G01-L04', title: 'Topic B', score: 0.75 },
        ],
      },
    ],
    ...(dryRun
      ? {}
      : {
          progressUpsertedCount: 1,
          graphUpdated: true,
          graphFilePath: '/var/data/notion_knowledge_graph.json',
        }),
  }
}

describe('Dashboard Notion Dynamic Sync', () => {
  const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = []
  let tokenConfiguredState: boolean
  let savedConfigState: NotionSyncConfig
  let graphPathState: string | null

  beforeEach(() => {
    fetchCalls.length = 0
    mockLang.value = 'zh-CN'
    setApiOrigin('')
    resetAuthState()
    dashboardState.mode = 'online'
    dashboardState.page = 'runtime'
    dashboardState.tabs = { runtime: 'sync' }
    dashboardState.roles = ['admin']
    dashboardState.canAccessAdmin = true
    dashboardState.canAccessAuthor = true
    dashboardState.visibleSections = []
    if (askState.open) answerAsk(null)

    tokenConfiguredState = true
    graphPathState = '/var/data/notion_knowledge_graph.json'
    savedConfigState = {
      ...createDefaultNotionSyncConfig(),
      databaseId: '00000000000040008000000000000401',
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method?.toUpperCase() ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        fetchCalls.push({ url, method, body })

        if (url.endsWith('/api/admin/notion-sync/config') && method === 'GET') {
          const payload: NotionSyncConfigPayload = {
            ok: true,
            tokenConfigured: tokenConfiguredState,
            graphFileResolved: graphPathState,
            config: savedConfigState,
            lastSync: null,
          }
          return jsonRes(payload)
        }
        if (url.endsWith('/api/admin/notion-sync/config') && method === 'PUT') {
          const next = (body as { config: NotionSyncConfig }).config
          savedConfigState = next
          return jsonRes({
            ok: true,
            tokenConfigured: tokenConfiguredState,
            graphFileResolved: graphPathState,
            config: savedConfigState,
          })
        }
        if (url.endsWith('/api/admin/notion-sync/preview') && method === 'POST') {
          return jsonRes(makePreviewResult(true))
        }
        if (url.endsWith('/api/admin/notion-sync/apply') && method === 'POST') {
          return jsonRes(makePreviewResult(false))
        }
        return jsonRes({ ok: true })
      }),
    )
  })

  afterEach(() => {
    if (askState.open) answerAsk(null)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loads config, validates regex inline, tracks dirty state, and saves config', async () => {
    const wrapper = mount(NotionSyncPanel)
    await flushPromises()

    expect(wrapper.find('[data-ns-token-badge]').text()).toContain(dashboardZhCN['dsh.ns.tokenConfigured'])
    expect(wrapper.find('[data-ns-token-banner]').exists()).toBe(false)
    expect(wrapper.find('[data-ns-graph-path]').text()).toContain('/var/data/notion_knowledge_graph.json')
    expect(isPageDirty('runtime')).toBe(false)

    // No password/token input in UI
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)

    // Invalid regex & ReDoS unsafe regex trigger aria-invalid and inline error, disabling save/preview/apply
    const regexInput = wrapper.get('[data-ns-input="lectureIdPattern"]')
    await regexInput.setValue('[unclosed(')
    await flushPromises()
    expect(regexInput.attributes('aria-invalid')).toBe('true')
    expect(wrapper.find('[data-ns-regex-error]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-save]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-ns-preview]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-ns-apply]').attributes('disabled')).toBeDefined()

    await regexInput.setValue('(a+)+')
    await flushPromises()
    expect(regexInput.attributes('aria-invalid')).toBe('true')
    expect(wrapper.get('[data-ns-regex-error]').text()).toContain(dashboardZhCN['dsh.ns.errRegexUnsafe'])
    expect(wrapper.get('[data-ns-save]').attributes('disabled')).toBeDefined()

    // Non-capturing / named / lookahead groups are accepted when not nested-quantified
    for (const validPattern of ['(?:a)+', '(?<id>G\\d)+', '(?=G)\\w+']) {
      await regexInput.setValue(validPattern)
      await flushPromises()
      expect(wrapper.find('[data-ns-regex-error]').exists(), validPattern).toBe(false)
    }
    for (const unsafePattern of ['(?:a+)+', '(?<id>G\\d+)+']) {
      await regexInput.setValue(unsafePattern)
      await flushPromises()
      expect(wrapper.get('[data-ns-regex-error]').text(), unsafePattern).toContain(dashboardZhCN['dsh.ns.errRegexUnsafe'])
    }

    // Fix regex and edit databaseId -> dirty becomes true, save sends PUT
    await regexInput.setValue('([a-zA-Z]\\d{2,}-L\\d{2,})')
    const dbInput = wrapper.get('[data-ns-input="databaseId"]')
    await dbInput.setValue('00000000000040008000000000000402')
    const kwInput = wrapper.get('[data-ns-input="keywordsCompleted"]')
    await kwInput.setValue('done, mastered, passed')
    await flushPromises()

    expect(wrapper.find('[data-ns-regex-error]').exists()).toBe(false)
    expect(isPageDirty('runtime')).toBe(true)

    await wrapper.get('[data-ns-save]').trigger('click')
    await flushPromises()

    const putCall = fetchCalls.find((c) => c.url.endsWith('/api/admin/notion-sync/config') && c.method === 'PUT')
    expect(putCall).toBeDefined()
    expect((putCall?.body as { config: NotionSyncConfig }).config.databaseId).toBe('00000000000040008000000000000402')
    expect((putCall?.body as { config: NotionSyncConfig }).config.statusKeywords.completed).toEqual([
      'done',
      'mastered',
      'passed',
    ])
    expect(isPageDirty('runtime')).toBe(false)
    expect(wrapper.get('[data-ns-status]').text()).toContain(dashboardZhCN['dsh.ns.savedOk'])

    // Out-of-range threshold stays invalid even when title fallback is turned off
    const thresholdInput = wrapper.get('[data-ns-input="titleFallbackThreshold"]')
    const fallbackToggle = wrapper.get('[data-ns-input="enableTitleFallback"]')
    await fallbackToggle.setValue(true)
    await thresholdInput.setValue('1.5')
    await flushPromises()
    expect(wrapper.get('[data-ns-save]').attributes('disabled')).toBeDefined()
    await fallbackToggle.setValue(false)
    await flushPromises()
    expect(wrapper.get('[data-ns-save]').attributes('disabled')).toBeDefined()
  })

  it('shows !tokenConfigured guidance banner and blocks preview/apply when token is absent', async () => {
    tokenConfiguredState = false
    const wrapper = mount(NotionSyncPanel)
    await flushPromises()

    expect(wrapper.find('[data-ns-token-banner]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-token-banner]').text()).toContain('NOTION_TOKEN')
    expect(wrapper.find('[data-ns-token-badge]').text()).toContain(dashboardZhCN['dsh.ns.tokenMissing'])
    expect(wrapper.get('[data-ns-preview]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-ns-apply]').attributes('disabled')).toBeDefined()
  })

  it('renders preview diff across all 4 tabs (statusChanges, newNodes, prereqChanges, unmatched)', async () => {
    const wrapper = mount(NotionSyncPanel)
    await flushPromises()

    // Modify draft without saving to verify preview sends current draft config
    await wrapper.get('[data-ns-input="targetUserId"]').setValue('u-target-42')
    await wrapper.get('[data-ns-preview]').trigger('click')
    await flushPromises()

    const previewCall = fetchCalls.find((c) => c.url.endsWith('/api/admin/notion-sync/preview') && c.method === 'POST')
    expect(previewCall).toBeDefined()
    expect((previewCall?.body as { targetUserId?: string }).targetUserId).toBe('u-target-42')

    expect(wrapper.find('[data-ns-result-panel]').exists()).toBe(true)
    expect(wrapper.findAll('[data-ns-figs] > div')).toHaveLength(4)

    // Tab 1: statusChanges (default active)
    expect(wrapper.find('[data-ns-table="statusChanges"]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-table="statusChanges"]').text()).toContain('g01/L01')
    expect(wrapper.get('[data-ns-table="statusChanges"]').text()).toContain('Lecture 1 Intro')

    // Tab 2: newNodes
    await wrapper.get('[data-ns-tab="newNodes"]').trigger('click')
    expect(wrapper.find('[data-ns-table="newNodes"]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-table="newNodes"]').text()).toContain('G02-L01')
    expect(wrapper.get('[data-ns-table="newNodes"]').text()).toContain('New Lecture Node')

    // Tab 3: prereqChanges
    await wrapper.get('[data-ns-tab="prereqChanges"]').trigger('click')
    expect(wrapper.find('[data-ns-table="prereqChanges"]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-table="prereqChanges"]').text()).toContain('+G01-L01')
    expect(wrapper.get('[data-ns-table="prereqChanges"]').text()).toContain('-G01-L00')

    // Tab 4: unmatched
    await wrapper.get('[data-ns-tab="unmatched"]').trigger('click')
    expect(wrapper.find('[data-ns-table="unmatched"]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-table="unmatched"]').text()).toContain('ambiguous_title_match')
    expect(wrapper.get('[data-ns-table="unmatched"]').text()).toContain('g01/L03 (Topic A, 75%), g01/L04 (Topic B, 75%)')
  })

  it('requires ask() confirmation before POST /apply and cancels cleanly when dismissed', async () => {
    const wrapper = mount(NotionSyncPanel)
    await flushPromises()

    // 1. Cancel confirmation -> no POST /apply call
    const applyClick1 = wrapper.get('[data-ns-apply]').trigger('click')
    await flushPromises()
    expect(askState.open).toBe(true)
    answerAsk('cancel')
    await applyClick1
    await flushPromises()
    expect(fetchCalls.some((c) => c.url.endsWith('/api/admin/notion-sync/apply'))).toBe(false)

    // 2. Confirm -> POST /apply called and summary rendered
    const applyClick2 = wrapper.get('[data-ns-apply]').trigger('click')
    await flushPromises()
    expect(askState.open).toBe(true)
    answerAsk('apply')
    await applyClick2
    await flushPromises()

    const applyCall = fetchCalls.find((c) => c.url.endsWith('/api/admin/notion-sync/apply') && c.method === 'POST')
    expect(applyCall).toBeDefined()
    expect(wrapper.find('[data-ns-apply-summary]').exists()).toBe(true)
    expect(wrapper.get('[data-ns-apply-summary]').text()).toContain('/var/data/notion_knowledge_graph.json')
    expect(wrapper.get('[data-ns-last-sync]').text()).toContain('u-admin')
  })

  it('mounts inside PageRuntime.vue keeping [data-runtime-sync] in both online and dev modes', async () => {
    // Online mode: renders NotionSyncPanel inside [data-runtime-sync], no sync-online placeholder
    const onlineWrapper = mount(PageRuntime, {
      props: { health: null, healthError: '' },
    })
    await flushPromises()
    expect(onlineWrapper.find('[data-runtime-sync]').exists()).toBe(true)
    expect(onlineWrapper.find('[data-dashboard-unavailable="sync-online"]').exists()).toBe(false)
    expect(onlineWrapper.find('[data-notion-sync-panel]').exists()).toBe(true)

    // Dev mode: keeps local content-sync panel on [data-runtime-sync] + renders NotionSyncPanel unavailable card
    fetchCalls.length = 0
    dashboardState.mode = 'dev'
    const devWrapper = mount(PageRuntime, {
      props: { health: null, healthError: '' },
    })
    await flushPromises()
    expect(devWrapper.find('[data-runtime-sync]').exists()).toBe(true)
    expect(devWrapper.find('[data-runtime-sync-last]').exists()).toBe(true)
    expect(devWrapper.find('[data-ns-unavailable]').exists()).toBe(true)
    expect(fetchCalls.some((c) => c.url.includes('/api/admin/notion-sync'))).toBe(false)
  })

  it('passes static compliance checks (zero raw colors, zero hardcoded CJK, matching zh-CN/en placeholders)', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const siteRoot = path.resolve(here, '../..')

    const filesToCheckCjk = [
      path.join(siteRoot, 'docs/.vitepress/theme/dashboard/pages/NotionSyncPanel.vue'),
      path.join(siteRoot, 'docs/.vitepress/theme/dashboard/pages/PageRuntime.vue'),
      path.join(siteRoot, 'docs/.vitepress/theme/api/admin.ts'),
      path.join(siteRoot, 'docs/.vitepress/theme/dashboard/dashboardClient.ts'),
    ]
    const cjkRe = /[\u3400-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/
    for (const filePath of filesToCheckCjk) {
      const raw = fs.readFileSync(filePath, 'utf8')
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1')
      expect(cjkRe.test(stripped), `Unexpected CJK in ${filePath}`).toBe(false)
    }

    const cssFilesToCheck = [
      path.join(siteRoot, 'docs/.vitepress/theme/dashboard/pages/NotionSyncPanel.vue'),
      path.join(siteRoot, 'docs/.vitepress/theme/dashboard/dashboard.css'),
    ]
    const hexRe = /(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/
    const fnRe = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/
    for (const filePath of cssFilesToCheck) {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')
      expect(hexRe.test(raw), `Raw hex color in ${filePath}`).toBe(false)
      expect(fnRe.test(raw), `Raw color fn in ${filePath}`).toBe(false)
    }

    const nsZhKeys = Object.keys(dashboardZhCN)
      .filter((k) => k.startsWith('dsh.ns.'))
      .sort()
    const nsEnKeys = Object.keys(dashboardEn)
      .filter((k) => k.startsWith('dsh.ns.'))
      .sort()
    expect(nsZhKeys.length).toBeGreaterThan(0)
    expect(nsEnKeys).toEqual(nsZhKeys)

    const placeholders = (s: string) =>
      [...new Set([...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1] as string))].sort()
    for (const k of nsZhKeys) {
      const zhVal = dashboardZhCN[k as keyof typeof dashboardZhCN]
      const enVal = dashboardEn[k as keyof typeof dashboardEn]
      expect(placeholders(enVal), `Placeholder mismatch for ${k}`).toEqual(placeholders(zhVal))
    }
  })
})

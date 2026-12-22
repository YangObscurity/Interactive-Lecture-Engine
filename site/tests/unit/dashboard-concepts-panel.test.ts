// @vitest-environment happy-dom
/**
 * tests/unit/dashboard-concepts-panel.test.ts - Online mode tests for DashboardConceptsPanel.vue:
 *   - Uses credentials: 'same-origin' (never 'omit') on /concepts-hover.json and /concepts-backlinks.json
 *   - Surfaces [data-concepts-error] (role="alert") on 401/500, network failure, and HTML gateway redirects
 *   - Merges public + readable restricted hover & backlinks payloads and displays reviewedAt + linked lectures
 *   - Degrades gracefully when backlinks JSON returns 404
 *   - Reloads reactively when useAccess().version increments after mount
 */
import { ref, shallowRef } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

enableAutoUnmount(afterEach)

const mockLang = ref('zh-CN')
const mockReadable = shallowRef<readonly string[]>([])
const mockAccessVersion = shallowRef(0)

vi.mock('vitepress', () => ({
  useData: () => ({
    lang: mockLang,
    isDark: ref(false),
    theme: ref({}),
    site: ref({ base: '/' }),
  }),
  withBase: (p: string) => p,
}))

vi.mock('../../docs/.vitepress/theme/access/useAccess', () => ({
  useAccess: () => ({
    ready: shallowRef(true),
    readable: mockReadable,
    version: mockAccessVersion,
    loadGraph: vi.fn(async () => null),
  }),
}))

import DashboardConceptsPanel from '../../docs/.vitepress/theme/dashboard/DashboardConceptsPanel.vue'

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('DashboardConceptsPanel online mode', () => {
  beforeEach(() => {
    mockLang.value = 'zh-CN'
    mockReadable.value = []
    mockAccessVersion.value = 0
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('requests /concepts-hover.json with credentials: same-origin (never omit)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url === '/concepts-hover.json') {
        return jsonResponse({
          v: 1,
          tier: 'public',
          items: {
            'pub-c': {
              slug: 'pub-c',
              term: '公开概念',
              english: 'Public Concept',
              aliases: [],
              field: '基础',
              groups: ['G01'],
              summary: '摘要',
              status: 'published',
              reviewedAt: '2026-12-15',
              url: '/concepts/pub-c',
            },
          },
        })
      }
      return jsonResponse({ v: 1, tier: 'public', links: {} })
    })
    vi.stubGlobal('fetch', fetchMock)

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/concepts-hover.json',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit | undefined)?.credentials).toBe('same-origin')
    }
    expect(wrapper.find('[data-concept-row="pub-c"]').exists()).toBe(true)
    expect(wrapper.find('[data-concepts-error]').exists()).toBe(false)
  })

  it.each([
    ['HTTP 401', async () => new Response('unauthorized', { status: 401 })],
    ['HTTP 500', async () => new Response('server error', { status: 500 })],
    ['network error', async () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'HTTP 200 text/html gateway login page',
      async () =>
        new Response('<!doctype html><html><body>Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    ],
  ])('shows [data-concepts-error] (role=alert) and hides [data-concepts-empty] on %s', async (_label, handler) => {
    vi.stubGlobal('fetch', vi.fn(handler))

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    const errEl = wrapper.find('[data-concepts-error]')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
    expect(errEl.text().length).toBeGreaterThan(0)
    expect(wrapper.find('[data-concepts-empty]').exists()).toBe(false)
  })

  it('merges public + authenticated hover & backlinks payloads and renders reviewedAt and linked lectures', async () => {
    mockReadable.value = ['authenticated']
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url === '/concepts-hover.json') {
        return jsonResponse({
          v: 1,
          tier: 'public',
          items: {
            'alpha-pub': {
              slug: 'alpha-pub',
              term: '公开概念A',
              english: 'Alpha Pub',
              aliases: [],
              field: '基础',
              groups: ['G01'],
              summary: '公开摘要',
              status: 'published',
              reviewedAt: '2026-12-10',
              url: '/concepts/alpha-pub',
            },
          },
        })
      }
      if (url === '/_access/authenticated/concepts-hover.json') {
        return jsonResponse({
          v: 1,
          tier: 'authenticated',
          items: {
            'beta-auth': {
              slug: 'beta-auth',
              term: '受限概念B',
              english: 'Beta Auth',
              aliases: [],
              field: '控制',
              groups: ['G09'],
              summary: '认证摘要',
              status: 'published',
              reviewedAt: '2026-12-15',
              url: '/_access/authenticated/concepts/beta-auth',
            },
          },
        })
      }
      if (url === '/concepts-backlinks.json') {
        return jsonResponse({
          v: 1,
          tier: 'public',
          links: {
            'alpha-pub': [{ lecturePath: '/g01/L01', code: 'G01-L01', title: '公开第一讲', count: 2 }],
          },
        })
      }
      if (url === '/_access/authenticated/concepts-backlinks.json') {
        return jsonResponse({
          v: 1,
          tier: 'authenticated',
          links: {
            'alpha-pub': [{ lecturePath: '/g09/L02', code: 'G09-L02', title: '认证第二讲', count: 3 }],
            'beta-auth': [{ lecturePath: '/g09/L02', code: 'G09-L02', title: '认证第二讲', count: 4 }],
          },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('2 篇已发布')
    expect(wrapper.find('[data-concept-row="alpha-pub"]').exists()).toBe(true)
    expect(wrapper.find('[data-concept-row="beta-auth"]').exists()).toBe(true)

    // Selected by default: alpha-pub (sorted first by slug) -> combined 2 + 3 = 5 occurrences
    const detail = wrapper.find('[data-concept-detail]')
    expect(detail.exists()).toBe(true)
    expect(detail.find('[data-concept-reviewed-at]').text()).toContain('2026-12-10')
    expect(detail.text()).toContain('5')
    const links = detail.findAll('[data-concept-lecture-link]')
    expect(links).toHaveLength(2)
    expect(links[0]!.attributes('href')).toBe('/g01/L01')
    expect(links[1]!.attributes('href')).toBe('/g09/L02')

    // Click beta-auth row -> inspect its reviewedAt and linked lecture
    await wrapper.find('[data-concept-row="beta-auth"]').trigger('click')
    expect(wrapper.find('[data-concept-reviewed-at]').text()).toContain('2026-12-15')
    expect(wrapper.findAll('[data-concept-lecture-link]')).toHaveLength(1)
    expect(wrapper.find('[data-concept-lecture-link]').attributes('href')).toBe('/g09/L02')
  })

  it('degrades gracefully when backlinks JSON returns 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/concepts-hover.json') {
          return jsonResponse({
            v: 1,
            tier: 'public',
            items: {
              'pub-only': {
                slug: 'pub-only',
                term: '仅悬停',
                english: 'Hover Only',
                aliases: [],
                field: '基础',
                groups: ['G01'],
                summary: '无反向链接文件',
                status: 'published',
                url: '/concepts/pub-only',
              },
            },
          })
        }
        return new Response('missing', { status: 404 })
      }),
    )

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    expect(wrapper.find('[data-concepts-error]').exists()).toBe(false)
    expect(wrapper.find('[data-concept-row="pub-only"]').exists()).toBe(true)
    expect(wrapper.find('[data-concept-row="pub-only"]').text()).toContain('0')
    expect(wrapper.find('[data-concept-lectures]').exists()).toBe(false)
  })

  it('reloads reactively when accessVersion increments after mount', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input)
      if (url === '/concepts-hover.json') {
        return jsonResponse({
          v: 1,
          tier: 'public',
          items: {
            'pub-c': {
              slug: 'pub-c',
              term: '公开',
              english: 'Pub',
              aliases: [],
              field: '基础',
              groups: ['G01'],
              summary: '公开',
              status: 'published',
              url: '/concepts/pub-c',
            },
          },
        })
      }
      if (url === '/_access/authenticated/concepts-hover.json') {
        return jsonResponse({
          v: 1,
          tier: 'authenticated',
          items: {
            'auth-c': {
              slug: 'auth-c',
              term: '登录新增',
              english: 'Auth',
              aliases: [],
              field: '控制',
              groups: ['G09'],
              summary: '登录新增',
              status: 'published',
              url: '/_access/authenticated/concepts/auth-c',
            },
          },
        })
      }
      return jsonResponse({ v: 1, tier: 'public', links: {} })
    })
    vi.stubGlobal('fetch', fetchMock)

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    expect(wrapper.find('[data-concept-row="auth-c"]').exists()).toBe(false)

    // Access resolution finishes after initial mount
    mockReadable.value = ['authenticated']
    mockAccessVersion.value = 1
    await flushPromises()

    expect(wrapper.find('[data-concept-row="auth-c"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('2 篇已发布')
  })

  it('surfaces [data-concepts-error] when a readable restricted tier hover fetch fails partially', async () => {
    mockReadable.value = ['authenticated']
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/concepts-hover.json') {
          return jsonResponse({
            v: 1,
            tier: 'public',
            items: {
              'pub-c': {
                slug: 'pub-c',
                term: '公开概念',
                english: 'Pub',
                aliases: [],
                field: '基础',
                groups: ['G01'],
                summary: '公开摘要',
                status: 'published',
                url: '/concepts/pub-c',
              },
            },
          })
        }
        if (url === '/_access/authenticated/concepts-hover.json') {
          return new Response('unauthorized', { status: 401 })
        }
        return jsonResponse({ v: 1, tier: 'public', links: {} })
      }),
    )

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    expect(wrapper.find('[data-concept-row="pub-c"]').exists()).toBe(true)
    const errEl = wrapper.find('[data-concepts-error]')
    expect(errEl.exists()).toBe(true)
    expect(errEl.attributes('role')).toBe('alert')
  })

  it('does not render .dc-split when all hover fetches fail and items is empty', async () => {
    mockReadable.value = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/concepts-hover.json') {
          return new Response('server error', { status: 500 })
        }
        return jsonResponse({ v: 1, tier: 'public', links: {} })
      }),
    )

    const wrapper = mount(DashboardConceptsPanel, {
      props: { isDevMode: false, csrfToken: '' },
    })
    await flushPromises()

    expect(wrapper.find('[data-concepts-error]').exists()).toBe(true)
    expect(wrapper.find('[data-concepts-empty]').exists()).toBe(false)
    expect(wrapper.find('.dc-split').exists()).toBe(false)
  })
})

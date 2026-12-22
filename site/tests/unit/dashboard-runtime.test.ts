// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { dashboardClient } from '../../docs/.vitepress/theme/dashboard/dashboardClient'
import PageRuntime from '../../docs/.vitepress/theme/dashboard/pages/PageRuntime.vue'
import { dashboardState, parseDashboardHash, resetAuthState } from '../../docs/.vitepress/theme/dashboard/useDashboard'

vi.mock('vitepress', () => ({
  useData: () => ({ lang: ref('en'), theme: ref({}), site: ref({ base: '/' }) }),
  withBase: (path: string) => path,
}))

enableAutoUnmount(afterEach)

beforeEach(() => {
  resetAuthState()
  dashboardState.mode = 'dev'
  dashboardState.page = 'runtime'
  vi.spyOn(dashboardClient, 'fetchRuntime').mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const props = { health: null, healthError: '' }
const timestamp = '2026-12-22T09:00:00.000Z'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('dashboard runtime logs', () => {
  it('never polls again after leaving while the initial log request is pending', async () => {
    vi.useFakeTimers()
    const pending = deferred<Awaited<ReturnType<typeof dashboardClient.fetchDevLogs>>>()
    const fetchLogs = vi.spyOn(dashboardClient, 'fetchDevLogs').mockReturnValue(pending.promise)
    const wrapper = mount(PageRuntime, { props })
    await flushPromises()
    expect(fetchLogs).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    pending.resolve({ lines: [], last: 0 })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(3000)
    expect(fetchLogs).toHaveBeenCalledTimes(1)
  })

  it('waits for a pending local poll and advances the cursor exactly once', async () => {
    vi.useFakeTimers()
    const pending = deferred<Awaited<ReturnType<typeof dashboardClient.fetchDevLogs>>>()
    const fetchLogs = vi.spyOn(dashboardClient, 'fetchDevLogs')
      .mockResolvedValueOnce({ lines: [], last: 0 })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ lines: [], last: 1 })
    const wrapper = mount(PageRuntime, { props })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(4500)
    expect(fetchLogs.mock.calls).toEqual([[0], [0]])

    pending.resolve({ lines: [{ seq: 1, t: timestamp, src: 'dev', lv: 'info', msg: 'one log entry' }], last: 1 })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1500)
    expect(fetchLogs.mock.calls).toEqual([[0], [0], [1]])
    expect(wrapper.findAll('[data-log-line]')).toHaveLength(1)
  })

  it('keeps the latest online filter result when an older request returns last', async () => {
    dashboardState.mode = 'online'
    dashboardState.roles = ['admin']
    const pending = deferred<Awaited<ReturnType<typeof dashboardClient.fetchOnlineLogs>>>()
    const fetchLogs = vi.spyOn(dashboardClient, 'fetchOnlineLogs')
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ ok: true, total: 1, logs: [{ timestamp, level: 'warn', category: 'http', message: 'warning match' }] })
    const wrapper = mount(PageRuntime, { props })
    await flushPromises()
    expect(fetchLogs).toHaveBeenCalledTimes(1)

    await wrapper.get('[data-online-log-level]').setValue('warn')
    await flushPromises()
    pending.resolve({ ok: true, total: 1, logs: [{ timestamp, level: 'info', category: 'http', message: 'old filter result' }] })
    await flushPromises()
    expect(wrapper.get('[data-online-log-line]').text()).toContain('warning match')
  })
})

describe('dashboard hash', () => {
  it.each(['unknown', 'constructor', 'toString', '__proto__'])('falls back to the overview for %s', (page) => {
    expect(parseDashboardHash(`#${page}`)).toEqual({ page: 'overview', tab: null })
  })
})

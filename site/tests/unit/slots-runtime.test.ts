// @vitest-environment happy-dom
/**
 * Component slots, runtime side (P2e): `<LecSlot>` resolves the implementation for the active theme, falls back to the
 * default, and swaps after mount once the other theme's component is loaded. The first render always equals the
 * server render (site default theme's implementation).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, type Component } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { renderToString } from 'vue/server-renderer'
import { createSlotRuntime, type SlotRuntime, type SlotTable } from '../../docs/.vitepress/theme/slots/runtime.ts'
import { createLecSlot, type LecSlotComponent } from '../../docs/.vitepress/theme/slots/LecSlot.ts'

function pad(shape: string): Component {
  return defineComponent({
    props: { status: { type: String, required: true }, current: { type: Boolean, required: true }, label: { type: String, required: true } },
    setup(props) {
      return () => h('span', { 'data-slot': 'SidebarStatus', 'data-status': props.status, 'data-shape': shape, role: 'img', 'aria-label': props.label })
    },
  })
}

const DEFAULT_IMPL = pad('default')
const DATASHEET_IMPL = pad('datasheet')
const PACK_IMPL = pad('pack')

interface Harness {
  runtime: SlotRuntime
  LecSlot: LecSlotComponent
  loads: string[]
  release: (name: string) => void
}

/** Site default theme: datasheet (static). `reader` = engine default (lazy), `pack` = third-party (lazy, gated by `release`). */
function harness(defaultTheme: 'datasheet' | 'reader' = 'datasheet'): Harness {
  const loads: string[] = []
  const gates = new Map<string, () => void>()
  const gated = (name: string, c: Component) => () => {
    loads.push(name)
    return new Promise<Component>((resolve) => gates.set(name, () => resolve(c)))
  }
  const immediate = (name: string, c: Component) => () => {
    loads.push(name)
    return Promise.resolve(c)
  }
  const table: SlotTable =
    defaultTheme === 'datasheet'
      ? {
          datasheet: { SidebarStatus: { impl: 'datasheet', load: immediate('datasheet', DATASHEET_IMPL) } },
          reader: { SidebarStatus: { impl: 'default', load: immediate('default', DEFAULT_IMPL) } },
          pack: { SidebarStatus: { impl: 'pack', load: gated('pack', PACK_IMPL) } },
          bare: { SidebarStatus: { impl: 'default', load: immediate('default', DEFAULT_IMPL) } },
        }
      : {
          reader: { SidebarStatus: { impl: 'default', load: immediate('default', DEFAULT_IMPL) } },
          datasheet: { SidebarStatus: { impl: 'datasheet', load: immediate('datasheet', DATASHEET_IMPL) } },
        }
  const runtime = createSlotRuntime({
    defaultTheme,
    table,
    staticImpls: { SidebarStatus: defaultTheme === 'datasheet' ? { impl: 'datasheet', component: DATASHEET_IMPL } : { impl: 'default', component: DEFAULT_IMPL } },
  })
  return { runtime, LecSlot: createLecSlot(runtime), loads, release: (n) => gates.get(n)?.() }
}

function mountSlot(slot: LecSlotComponent, p: Record<string, unknown>) {
  return mount(slot as unknown as Component, { props: p })
}

const props = { status: 'in_progress', current: false, label: 'Reading' } as const

function setTheme(theme: string | null): void {
  if (theme === null) document.documentElement.removeAttribute('data-lec-theme')
  else document.documentElement.setAttribute('data-lec-theme', theme)
}

beforeEach(() => setTheme(null))
afterEach(() => setTheme(null))

describe('<LecSlot>', () => {
  it('server render uses the site default theme implementation and sets data-slot / data-slot-impl', async () => {
    const h1 = harness('datasheet')
    setTheme('reader') // SSR never looks at the DOM
    const html = await renderToString(h(h1.LecSlot, { name: 'SidebarStatus', ...props }))
    expect(html).toContain('data-shape="datasheet"')
    expect(html).toContain('data-slot="SidebarStatus"')
    expect(html).toContain('data-slot-impl="datasheet"')
    expect(html).toContain('data-status="in_progress"')
    expect(html).toContain('aria-label="Reading"')
    expect(h1.loads).toEqual([])
  })

  it('passes the slot props through and renders the default theme implementation first, whatever the preference', async () => {
    setTheme('reader')
    const { LecSlot } = harness('datasheet')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    // the first render happens before mount: no theme read yet -> default theme implementation (equals SSR)
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    expect(w.get('[data-slot]').attributes('data-status')).toBe('in_progress')
    w.unmount()
  })

  it('swaps to the implementation of the active theme after mount (engine default for a theme without components)', async () => {
    setTheme('reader')
    const { LecSlot, loads } = harness('datasheet')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    await nextTick()
    const root = w.get('[data-slot]')
    expect(root.attributes('data-slot-impl')).toBe('default')
    expect(root.attributes('data-shape')).toBe('default')
    expect(root.attributes('data-status')).toBe('in_progress')
    expect(root.attributes('aria-label')).toBe('Reading')
    expect(loads).toEqual(['default'])
    w.unmount()
  })

  it('stays on the default theme implementation when the preference is the default theme (nothing is loaded)', async () => {
    setTheme('datasheet')
    const { LecSlot, loads } = harness('datasheet')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    expect(loads).toEqual([])
    w.unmount()
  })

  it('keeps showing the current implementation until the other theme component has loaded, then replaces it', async () => {
    setTheme('pack')
    const { LecSlot, release, loads } = harness('datasheet')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    expect(loads).toEqual(['pack'])
    release('pack')
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('pack')
    expect(w.get('[data-slot]').attributes('data-shape')).toBe('pack')
    w.unmount()
  })

  it('follows data-lec-theme changes after mount and loads each component once', async () => {
    setTheme('datasheet')
    const { LecSlot, loads } = harness('datasheet')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    setTheme('reader')
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('default')
    setTheme('datasheet')
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    setTheme('reader')
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('default')
    expect(loads).toEqual(['default'])
    w.unmount()
  })

  it('a theme with the same implementation as the default one (both engine default) loads nothing', async () => {
    setTheme('reader')
    const { LecSlot, loads } = harness('reader')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('default')
    expect(loads).toEqual([])
    w.unmount()
  })

  it('an unknown theme id falls back to the default theme implementation', async () => {
    setTheme('nobody')
    const { LecSlot, loads } = harness('datasheet')
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    expect(loads).toEqual([])
    w.unmount()
  })

  it('all instances follow one observer, which is released with the last instance', async () => {
    setTheme('datasheet')
    const { LecSlot, runtime } = harness('datasheet')
    const a = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    const b = mountSlot(LecSlot, { name: 'SidebarStatus', ...props, status: 'completed' })
    await flushPromises()
    expect(runtime.activeTheme.value).toBe('datasheet')
    setTheme('reader')
    await flushPromises()
    await nextTick()
    expect(a.get('[data-slot]').attributes('data-slot-impl')).toBe('default')
    expect(b.get('[data-slot]').attributes('data-slot-impl')).toBe('default')
    expect(b.get('[data-slot]').attributes('data-status')).toBe('completed')
    a.unmount()
    b.unmount()
    // stopped: a later change is not picked up
    setTheme('datasheet')
    await flushPromises()
    expect(runtime.activeTheme.value).toBe('reader')
  })

  it('a failing load keeps the default implementation and does not retry', async () => {
    setTheme('reader')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let calls = 0
    const runtime = createSlotRuntime({
      defaultTheme: 'datasheet',
      table: {
        reader: {
          SidebarStatus: {
            impl: 'default',
            load: () => {
              calls++
              return Promise.reject(new Error('boom'))
            },
          },
        },
      },
      staticImpls: { SidebarStatus: { impl: 'datasheet', component: DATASHEET_IMPL } },
    })
    const LecSlot = createLecSlot(runtime)
    const w = mountSlot(LecSlot, { name: 'SidebarStatus', ...props })
    await flushPromises()
    setTheme('reader')
    await flushPromises()
    expect(w.get('[data-slot]').attributes('data-slot-impl')).toBe('datasheet')
    expect(calls).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
    w.unmount()
  })

  it('deferred slots (not in staticImpls) render null on SSR without loading, then load and render reactively in browser', async () => {
    const loads: string[] = []
    const gates = new Map<string, () => void>()
    const DEF_PANEL = pad('default-panel')
    const DS_PANEL = pad('ds-panel')
    const runtime = createSlotRuntime({
      defaultTheme: 'reader',
      table: {
        reader: {
          SearchPanel: {
            impl: 'default',
            load: () => {
              loads.push('reader')
              return new Promise<Component>((resolve) => gates.set('reader', () => resolve(DEF_PANEL)))
            },
          },
        },
        datasheet: {
          SearchPanel: {
            impl: 'datasheet',
            load: () => {
              loads.push('datasheet')
              return new Promise<Component>((resolve) => gates.set('datasheet', () => resolve(DS_PANEL)))
            },
          },
        },
      },
      staticImpls: {},
    })
    const LecSlot = createLecSlot(runtime)

    // SSR: returns empty without triggering load
    const origDoc = globalThis.document
    vi.stubGlobal('document', undefined)
    try {
      const ssrHtml = await renderToString(h(LecSlot as unknown as Component, { name: 'SearchPanel' }))
      expect(ssrHtml).toBe('<!---->')
      expect(loads).toEqual([])
    } finally {
      vi.stubGlobal('document', origDoc)
    }

    // Client mount: starts loading once, returns null until resolved, then renders
    const w = mountSlot(LecSlot, { name: 'SearchPanel', ...props })
    expect(w.find('[data-slot="SearchPanel"]').exists()).toBe(false)
    expect(loads).toEqual(['reader'])

    gates.get('reader')?.()
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot="SearchPanel"]').attributes('data-slot-impl')).toBe('default')
    expect(w.get('[data-slot="SearchPanel"]').attributes('data-shape')).toBe('default-panel')

    // Live theme switch keeps previous deferred component visible while datasheet chunk loads, then swaps
    setTheme('datasheet')
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot="SearchPanel"]').attributes('data-slot-impl')).toBe('default')
    expect(loads).toEqual(['reader', 'datasheet'])

    gates.get('datasheet')?.()
    await flushPromises()
    await nextTick()
    expect(w.get('[data-slot="SearchPanel"]').attributes('data-slot-impl')).toBe('datasheet')
    w.unmount()
  })

  it('preload() warms a deferred slot and non-default theme fonts are tracked in whenSettled()', async () => {
    document.head.querySelectorAll('link[data-lec-theme-font]').forEach((el) => el.remove())
    const loadedCalls: string[] = []
    let releaseFont!: () => void
    const runtime = createSlotRuntime({
      defaultTheme: 'reader',
      table: {
        reader: {
          SearchPanel: {
            impl: 'default',
            load: () => {
              loadedCalls.push('SearchPanel')
              return Promise.resolve(DEFAULT_IMPL)
            },
          },
        },
      },
      staticImpls: {},
      themeFontUrls: {
        reader: [],
        datasheet: ['/assets/font-a.css', '/assets/font-b.css'],
      },
      loadFontStylesheet: (theme, url) => {
        loadedCalls.push(`font:${theme}:${url}`)
        if (url.endsWith('font-b.css')) {
          return new Promise<void>((resolve) => {
            releaseFont = resolve
          })
        }
        return Promise.resolve()
      },
    })

    runtime.preload?.('SearchPanel')
    await runtime.whenSettled()
    expect(loadedCalls).toContain('SearchPanel')

    setTheme('datasheet')
    const stop = runtime.start()
    let settled = false
    const p = runtime.whenSettled().then(() => {
      settled = true
    })
    await flushPromises()
    expect(loadedCalls).toContain('font:datasheet:/assets/font-a.css')
    expect(loadedCalls).toContain('font:datasheet:/assets/font-b.css')
    expect(settled).toBe(false)
    releaseFont()
    await p
    expect(settled).toBe(true)
    stop()

    // Default DOM font loader path (simulated happy-dom) appends <link data-lec-theme-font> without hanging
    const domRuntime = createSlotRuntime({
      defaultTheme: 'reader',
      table: {},
      staticImpls: {},
      themeFontUrls: { datasheet: ['data:text/css,'] },
    })
    setTheme('datasheet')
    const stopDom = domRuntime.start()
    await domRuntime.whenSettled()
    const link = document.head.querySelector<HTMLLinkElement>('link[data-lec-theme-font="datasheet"]')
    expect(link?.getAttribute('href')).toBe('data:text/css,')
    stopDom()
    document.head.querySelectorAll('link[data-lec-theme-font]').forEach((el) => el.remove())
  })
})

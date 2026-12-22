// @vitest-environment happy-dom
/**
 * Font metrics can change inside a fixed-width datasheet chip without moving its box.
 * Mount the real AtlasMap, slot components, MapStage and LabelLayer, then compare a late
 * metrics update with a fresh mount that had those metrics from the start. Only the browser
 * boundaries (font availability, text measurement, stage size and canvas drawing) are doubles;
 * no layout, Vue update, label collection or paint method is replaced or called by the test.
 * This checks the update chain, not browser rasterisation (map-fonts.spec.ts covers that).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { ref, type Component } from 'vue'
import type { CurriculumData } from '../../docs/.vitepress/curriculum/data.ts'
import type { AtlasLayout } from '../../docs/.vitepress/theme/map/atlas/layout.ts'
import type { LabelLayer, LabelProbe } from '../../docs/.vitepress/theme/map/labels.ts'

const control = vi.hoisted(() => ({ skin: 'datasheet' as 'datasheet' | 'reader' }))
vi.mock('vitepress', () => ({
  useRouter: () => ({ go: vi.fn() }),
  withBase: (path: string) => path,
  useData: () => ({ lang: ref('en'), localeIndex: ref('en') }),
}))
vi.mock('../../docs/.vitepress/theme/progress/useProgress', () => ({
  useProgress: () => ({ statusOf: () => 'unread' }),
}))
vi.mock('../../docs/.vitepress/theme/slots', () => ({
  slotRuntime: {
    useActive: () => undefined,
    resolve: (name: string) => ({ impl: control.skin === 'datasheet' ? 'datasheet' : 'default', component: components[control.skin][name] }),
  },
}))

import AtlasMap from '../../docs/.vitepress/theme/map/atlas/AtlasMap.vue'
import MapStage from '../../docs/.vitepress/theme/map/MapStage.vue'
import DsCenter from '../../docs/.vitepress/themes/datasheet/components/AtlasCenter.vue'
import DsCategory from '../../docs/.vitepress/themes/datasheet/components/AtlasCategory.vue'
import DsGroup from '../../docs/.vitepress/themes/datasheet/components/AtlasGroup.vue'
import DsPhase from '../../docs/.vitepress/themes/datasheet/components/AtlasPhase.vue'
import DsLecture from '../../docs/.vitepress/themes/datasheet/components/AtlasLecture.vue'
import DsLink from '../../docs/.vitepress/themes/datasheet/components/AtlasLink.vue'
import ReaderCenter from '../../docs/.vitepress/theme/slots/default/AtlasCenter.vue'
import ReaderCategory from '../../docs/.vitepress/theme/slots/default/AtlasCategory.vue'
import ReaderGroup from '../../docs/.vitepress/theme/slots/default/AtlasGroup.vue'
import ReaderPhase from '../../docs/.vitepress/theme/slots/default/AtlasPhase.vue'
import ReaderLecture from '../../docs/.vitepress/theme/slots/default/AtlasLecture.vue'
import ReaderLink from '../../docs/.vitepress/theme/slots/default/AtlasLink.vue'

const components: Record<'datasheet' | 'reader', Record<string, Component>> = {
  datasheet: { AtlasCenter: DsCenter, AtlasCategory: DsCategory, AtlasGroup: DsGroup, AtlasPhase: DsPhase, AtlasLecture: DsLecture, AtlasLink: DsLink },
  reader: { AtlasCenter: ReaderCenter, AtlasCategory: ReaderCategory, AtlasGroup: ReaderGroup, AtlasPhase: ReaderPhase, AtlasLecture: ReaderLecture, AtlasLink: ReaderLink },
}
const curriculum: CurriculumData = {
  version: 1, locale: 'root', edges: [], stats: { groups: 2, lectures: 2, edges: 0 },
  groups: ['G01', 'G02'].map((id, i) => ({
    id, dir: id.toLowerCase(), title: `Course ${i ? 'B' : 'A'}`, category: i ? 'Software' : 'Hardware', catSlot: i + 1, phases: [],
    lectures: [{ id: `${id.toLowerCase()}-l01`, n: 1, title: 'One lecture', link: `/${id.toLowerCase()}/L01` }],
  })),
}
type Change = 'group-id' | 'category' | 'caption' | 'group-redistributed' | 'title-redistributed' | 'center-title'
let metricsReady = false
let change: Change = 'group-id'
function measure(text: string): number {
  let width = text.length * 8
  if (metricsReady) {
    if ((change === 'group-id' || change === 'group-redistributed') && /^G0[12]$/.test(text)) width += 10
    if (change === 'group-redistributed' && /^Course [AB]$/.test(text)) width -= 10
    if (change === 'title-redistributed' && /^Course [AB]$/.test(text)) width += 10
    if (change === 'title-redistributed' && text === '0/1') width -= 10
    if (change === 'category' && /^(Hardware|Software)$/.test(text)) width += 10
    if (change === 'caption' && text.includes('groups ·')) width += 10
    if (change === 'center-title' && text.startsWith('Site title')) width *= 1.5
  }
  return width
}
interface Drawn { text: string; x: number; y: number; font: string; align: CanvasTextAlign }
const recordings = new Map<HTMLCanvasElement, Drawn[]>()
const contexts = new Map<HTMLCanvasElement, CanvasRenderingContext2D>()
function contextFor(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const known = contexts.get(canvas)
  if (known) return known
  const drawn: Drawn[] = []
  recordings.set(canvas, drawn)
  const ctx = {
    font: '', globalAlpha: 1, textAlign: 'left' as CanvasTextAlign,
    setTransform: () => undefined, clearRect: () => { drawn.length = 0 },
    fillText: (text: string, x: number, y: number) => { drawn.push({ text, x, y, font: ctx.font, align: ctx.textAlign }) },
    strokeText: () => undefined, fillRect: () => undefined,
    measureText: (text: string) => ({ width: measure(text) }),
  } as unknown as CanvasRenderingContext2D
  contexts.set(canvas, ctx)
  return ctx
}

const wrappers: VueWrapper[] = []
let fonts: EventTarget
const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts')
beforeEach(() => {
  metricsReady = false
  vi.useFakeTimers()
  fonts = new EventTarget()
  Object.defineProperty(document, 'fonts', { configurable: true, value: Object.assign(fonts, {
    ready: Promise.resolve(), check: () => true, load: () => Promise.resolve([]),
  }) })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    width: 1440, height: 900, left: 0, top: 0, right: 1440, bottom: 900, x: 0, y: 0, toJSON: () => ({}),
  }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return contextFor(this) as never
  })
})
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts)
  else Reflect.deleteProperty(document, 'fonts')
  vi.restoreAllMocks()
  vi.useRealTimers()
  recordings.clear()
  contexts.clear()
  document.body.innerHTML = ''
})

async function settle(): Promise<void> {
  // Drain real Vue promise jobs and the browser frame/idle queue; no manual collect/draw.
  await vi.runAllTimersAsync()
}
function mountMap(): VueWrapper {
  // Open lectures make the initial estimate → canvas measurement alter the outer layout.
  // The later targeted change still affects only geometry inside the same chip/category box.
  const wrapper = mount(AtlasMap, { props: { curriculum, siteName: 'Site title for font test', defaultPreset: 'all', groupHref: (dir: string) => `/${dir}/` }, attachTo: document.body })
  wrappers.push(wrapper)
  return wrapper
}
function snapshot(wrapper: VueWrapper) {
  const layout = (wrapper.vm as unknown as { layout: AtlasLayout }).layout
  const stage = wrapper.findComponent(MapStage).vm as unknown as { labels: { layer: { value: LabelLayer } } }
  const layer = stage.labels.layer.value
  const canvas = wrapper.find('canvas.lec-map-labels').element as HTMLCanvasElement & { lecLabels: LabelProbe }
  return {
    key: layout.key,
    metrics: layout.vis.map(({ id, labelW, idW, progW, x0, xi, xo }) => ({ id, labelW, idW, progW, x0, xi, xo })),
    svg: wrapper.findAll('svg text').map((text) => ({ text: text.text(), x: text.attributes('x'), y: text.attributes('y') })),
    labels: layer.labels.map(({ text, x, y }) => ({ text, x, y })),
    drawn: recordings.get(canvas)!.map((d) => ({ ...d })),
    fontsReady: canvas.lecLabels.fontsReady,
  }
}

describe('Atlas font metrics through Vue and the canvas label layer', () => {
  for (const [skin, metricChange] of [
    ['datasheet', 'group-id'],
    ['datasheet', 'category'],
    ['datasheet', 'caption'],
    ['reader', 'group-id'],
    ['reader', 'group-redistributed'],
    ['reader', 'title-redistributed'],
    ['datasheet', 'center-title'],
    ['reader', 'center-title'],
  ] as const) {
    it(`${skin}: late ${metricChange} metrics paint the same labels as metrics available at mount`, async () => {
      control.skin = skin
      change = metricChange
      const slow = mountMap()
      await settle()
      const before = snapshot(slow)
      expect(before.drawn.length).toBeGreaterThan(0)
      metricsReady = true
      fonts.dispatchEvent(new Event('loadingdone'))
      await settle()
      const late = snapshot(slow)
      slow.unmount()
      wrappers.splice(wrappers.indexOf(slow), 1)

      const fast = mountMap()
      await settle()
      const immediate = snapshot(fast)
      // The intended metrics update reached the actual layout; both final layouts agree.
      if (metricChange === 'center-title') expect(late.metrics).toEqual(before.metrics)
      else expect(late.metrics).not.toEqual(before.metrics)
      expect(late.metrics).toEqual(immediate.metrics)
      expect(before.drawn).not.toEqual(immediate.drawn)
      expect(late.fontsReady && immediate.fontsReady).toBe(true)
      expect.soft(late.svg, 'Vue patched the same SVG text geometry').toEqual(immediate.svg)
      expect.soft(late.labels, 'the layer collected that geometry after Vue patched it').toEqual(immediate.labels)
      expect(late.drawn, 'the actual canvas paint uses the new geometry').toEqual(immediate.drawn)
    })
  }
})

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MapViewport } from '../../docs/.vitepress/theme/map/viewport'
import { MOVING_CLASS } from '../../docs/.vitepress/theme/map/labels'
import type { LabelView } from '../../docs/.vitepress/theme/map/labels'
import { fitTransform, ladder, type Transform } from '../../docs/.vitepress/theme/map/geometry'
import { MOTION_ATTR, MOTION_REDUCED } from '../../docs/.vitepress/theme/core/motion'

const CONTENT = { width: 4000, height: 2000 }
const STAGE_SIZE = { width: 1000, height: 600 }

interface Rig {
  stage: HTMLElement
  svg: SVGSVGElement
  vp: MapViewport
  places: LabelView[]
  commits: Transform[]
  frames: Array<(t: number) => void>
  clock: { t: number }
  runFrames(max?: number): number
}

function makeRig(opts: { reducedMotion?: () => boolean } = {}): Rig {
  document.body.innerHTML = '<section id="stage" tabindex="0"><svg id="svg"></svg></section>'
  const stage = document.getElementById('stage') as HTMLElement
  const svg = document.getElementById('svg') as unknown as SVGSVGElement
  stage.getBoundingClientRect = () => ({
    width: STAGE_SIZE.width,
    height: STAGE_SIZE.height,
    left: 0,
    top: 0,
    right: STAGE_SIZE.width,
    bottom: STAGE_SIZE.height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
  const frames: Array<(t: number) => void> = []
  const clock = { t: 0 }
  const vp = new MapViewport({
    stage,
    svg,
    content: () => CONTENT,
    ...(opts.reducedMotion ? { reducedMotion: opts.reducedMotion } : {}),
    now: () => clock.t,
    requestFrame: (cb) => frames.push(cb),
  })
  const places: LabelView[] = []
  const commits: Transform[] = []
  vp.on('place', (v) => places.push(v))
  vp.on('commit', (t) => commits.push(t))
  return {
    stage,
    svg,
    vp,
    places,
    commits,
    frames,
    clock,
    runFrames(max = 200) {
      let n = 0
      while (frames.length && n < max) {
        clock.t += 16
        frames.shift()?.(clock.t)
        n++
      }
      return n
    },
  }
}

const mouse = (type: string, x: number, y: number): MouseEvent =>
  new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true })

const wheel = (target: EventTarget, deltaY: number, x = 500, y = 300, ctrlKey = true): WheelEvent => {
  const ev = new WheelEvent('wheel', { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clientX', { value: x })
  Object.defineProperty(ev, 'clientY', { value: y })
  Object.defineProperty(ev, 'ctrlKey', { value: ctrlKey })
  Object.defineProperty(ev, 'metaKey', { value: false })
  target.dispatchEvent(ev)
  return ev
}

let live: Rig | null = null

beforeEach(() => {
  vi.useFakeTimers()
  document.documentElement.removeAttribute(MOTION_ATTR)
  document.documentElement.style.removeProperty('--lec-dur-deliberate')
})

afterEach(() => {
  live?.vp.destroy()
  live = null
  document.documentElement.removeAttribute(MOTION_ATTR)
  document.documentElement.style.removeProperty('--lec-dur-deliberate')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('MapViewport motion transitions', () => {
  it('keeps default fit() instant (fitOnMount parity) with zero frames and exact fitTransform scale', () => {
    const r = (live = makeRig())
    r.vp.fit()
    const expected = fitTransform(CONTENT, STAGE_SIZE)
    expect(r.frames).toHaveLength(0)
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(false)
    expect(r.commits).toHaveLength(1)
    expect(r.vp.view.k).toBeCloseTo(expected.k, 12)
    expect(r.vp.touched).toBe(false)
  })

  it('animates fit({ animate: true }) over multiple frames, snaps labels during motion, and lands on exact fitTransform', () => {
    const r = (live = makeRig())
    r.vp.fit()
    const expected = fitTransform(CONTENT, STAGE_SIZE)
    r.vp.setView({ k: 1.5, x: -400, y: -200 })
    r.places.length = 0
    r.commits.length = 0

    r.vp.fit({ animate: true })
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(true)
    expect(r.frames.length).toBeGreaterThan(0)

    const frames = r.runFrames()
    // Default fallback is 340 ms (~22 frames at 16 ms/frame)
    expect(frames).toBeGreaterThan(10)
    expect(r.commits).toHaveLength(1)
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(false)

    const end = r.commits[0] as Transform
    expect(end.k).toBeCloseTo(expected.k, 12)
    expect(end.x).toBeCloseTo(expected.x, 6)
    expect(end.y).toBeCloseTo(expected.y, 6)
    expect(r.places.slice(0, -1).every((p) => p.ladder === true)).toBe(true)
    expect(r.places.at(-1)?.ladder).toBe(false)
  })

  it('reads skin-scaled duration from --lec-dur-deliberate when starting an animation', () => {
    document.documentElement.style.setProperty('--lec-dur-deliberate', '160ms')
    const r = (live = makeRig())
    r.vp.fit()
    r.vp.setView({ k: 1.5, x: -400, y: -200 })
    r.vp.fit({ animate: true })
    const frames = r.runFrames()
    // 160 ms / 16 ms = 10 frames
    expect(frames).toBe(10)
  })

  it('snaps immediately on html[data-lec-motion="reduced"] for fit({ animate: true }), zoomToBox, and panTo', () => {
    document.documentElement.setAttribute(MOTION_ATTR, MOTION_REDUCED)
    const r = (live = makeRig())
    r.vp.fit()
    r.vp.setView({ k: 1.5, x: -400, y: -200 })
    r.places.length = 0
    r.commits.length = 0

    const expected = fitTransform(CONTENT, STAGE_SIZE)
    r.vp.fit({ animate: true })
    expect(r.frames).toHaveLength(0)
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(false)
    expect(r.commits).toHaveLength(1)
    expect(r.vp.view.k).toBeCloseTo(expected.k, 12)
    expect(r.places.every((p) => p.ladder === false)).toBe(true)

    r.commits.length = 0
    r.vp.zoomToBox({ x: 800, y: 400, w: 600, h: 300 })
    expect(r.frames).toHaveLength(0)
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(false)
    expect(r.commits).toHaveLength(1)
    expect(r.vp.view.k).toBeCloseTo(ladder(r.vp.view.k), 12)

    r.commits.length = 0
    r.vp.panTo(1200, 600)
    expect(r.frames).toHaveLength(0)
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(false)
    expect(r.commits).toHaveLength(1)
  })

  it('never calls getComputedStyle during drag or wheel zoom and never snaps labels to the ladder', () => {
    const r = (live = makeRig())
    r.vp.fit()
    r.places.length = 0

    const styleSpy = vi.spyOn(window, 'getComputedStyle')

    // Drag gesture across multiple pointermove events
    r.stage.dispatchEvent(mouse('pointerdown', 300, 300))
    window.dispatchEvent(mouse('pointermove', 320, 310))
    window.dispatchEvent(mouse('pointermove', 360, 330))
    window.dispatchEvent(mouse('pointermove', 410, 350))
    window.dispatchEvent(mouse('pointerup', 410, 350))

    // Wheel zoom events
    wheel(r.stage, -120, 500, 300, true)
    wheel(r.stage, -80, 500, 300, true)
    vi.advanceTimersByTime(200)

    expect(styleSpy).not.toHaveBeenCalled()
    expect(r.places.length).toBeGreaterThan(0)
    expect(r.places.every((p) => p.ladder === false)).toBe(true)
  })

  it('honors injected reducedMotion: () => false even when html[data-lec-motion="reduced"] is set', () => {
    document.documentElement.setAttribute(MOTION_ATTR, MOTION_REDUCED)
    document.documentElement.style.setProperty('--lec-dur-deliberate', '160ms')
    const r = (live = makeRig({ reducedMotion: () => false }))
    r.vp.fit()
    r.vp.setView({ k: 1.5, x: -400, y: -200 })
    r.commits.length = 0

    r.vp.fit({ animate: true })
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(true)
    expect(r.frames.length).toBeGreaterThan(0)
    const frames = r.runFrames()
    expect(frames).toBe(10)
    expect(r.commits).toHaveLength(1)
    expect(r.svg.classList.contains(MOVING_CLASS)).toBe(false)
  })
})

// @vitest-environment happy-dom
/**
 * Motion foundation tests (WP-M1):
 * - `--lec-*` motion tokens registered in contract.ts and emitted on `:root` + overridden in datasheet theme.css
 * - `prefersReducedMotion`, `readMotionMs`, `triggerThemeSwitchTransition`
 * - `routeTransitionFeature` skips initial mount, animates SPA visits, and cancels cleanly on abort
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONTRACT_NAMES, ENGINE_TOKENS, ENGINE_VALUES } from '../../docs/.vitepress/theme/tokens/contract'
import { compileThemes } from '../../docs/.vitepress/theme/tokens/compile'
import { parseThemePack, resolveTheme } from '../../docs/.vitepress/theme/tokens/pack'
import { createLifecycle } from '../../docs/.vitepress/theme/core/lifecycle'
import {
  MOTION_ATTR,
  MOTION_REDUCED,
  ROUTE_ENTER_CLASS,
  THEME_SWITCH_CLASS,
  prefersReducedMotion,
  readMotionMs,
  readRawMotionMs,
  resetMotionStateForTests,
  routeTransitionFeature,
  triggerThemeSwitchTransition,
} from '../../docs/.vitepress/theme/core/motion'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SITE_DIR = path.resolve(__dirname, '../..')
const THEMES_DIR = path.join(SITE_DIR, 'docs', '.vitepress', 'themes')

const MOTION_TOKENS = [
  'dur-instant',
  'dur-fast',
  'dur-base',
  'dur-slow',
  'dur-deliberate',
  'ease-out',
  'ease-in-out',
  'ease-spring',
  'ease-snap',
  'dist-sm',
  'dist-md',
  'dist-lg',
] as const

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetMotionStateForTests()
  document.documentElement.removeAttribute(MOTION_ATTR)
  document.documentElement.removeAttribute('data-hydrated')
  document.documentElement.classList.remove(THEME_SWITCH_CLASS)
  document.documentElement.style.cssText = ''
  document.body.innerHTML = ''
})

describe('motion token contract & skin differentiation', () => {
  it('registers all 12 motion tokens in ENGINE_TOKENS, ENGINE_VALUES, and CONTRACT_NAMES', () => {
    for (const token of MOTION_TOKENS) {
      expect(ENGINE_TOKENS).toContain(token)
      expect(ENGINE_VALUES[token]).toBeTruthy()
      expect(CONTRACT_NAMES.has(`--lec-${token}`)).toBe(true)
    }
  })

  it('compiles :root motion defaults and ships crisper datasheet overrides in themes/datasheet/theme.css', () => {
    const readerDoc = JSON.parse(fs.readFileSync(path.join(THEMES_DIR, 'reader', 'theme.json'), 'utf8'))
    const parsed = parseThemePack(readerDoc, 'reader')
    const resolved = resolveTheme(parsed.value)
    expect(resolved.value).not.toBeNull()
    const css = compileThemes([resolved.value!], { defaultTheme: 'reader' })
    for (const token of MOTION_TOKENS) {
      expect(css).toContain(`--lec-${token}: ${ENGINE_VALUES[token]};`)
    }

    const datasheetCss = fs.readFileSync(path.join(THEMES_DIR, 'datasheet', 'theme.css'), 'utf8')
    expect(datasheetCss).toContain(":root[data-lec-theme='datasheet']")
    for (const token of MOTION_TOKENS) {
      expect(datasheetCss).toContain(`--lec-${token}:`)
    }
    expect(datasheetCss).toContain('--lec-dur-base: 150ms;')
    expect(datasheetCss).toContain('--lec-dist-md: 4px;')
  })
})

describe('core/motion helpers', () => {
  it('detects reduced motion via html[data-lec-motion="reduced"] or OS matchMedia', () => {
    expect(prefersReducedMotion()).toBe(false)

    document.documentElement.setAttribute(MOTION_ATTR, MOTION_REDUCED)
    expect(prefersReducedMotion()).toBe(true)
    document.documentElement.removeAttribute(MOTION_ATTR)

    const fakeWin = {
      document: { documentElement: document.documentElement },
      matchMedia: vi.fn(() => ({ matches: true })),
    } as unknown as Window
    expect(prefersReducedMotion(fakeWin)).toBe(true)
  })

  it('reads ms and s token values and returns 0 when reduced motion is active', () => {
    document.documentElement.style.setProperty('--lec-dur-base', '220ms')
    expect(readMotionMs('--lec-dur-base', 999)).toBe(220)

    document.documentElement.style.setProperty('--lec-dur-slow', '0.3s')
    expect(readMotionMs('dur-slow', 999)).toBe(300)

    expect(readMotionMs('--lec-dur-missing', 145)).toBe(145)

    document.documentElement.setAttribute(MOTION_ATTR, MOTION_REDUCED)
    expect(readMotionMs('--lec-dur-base', 220)).toBe(0)
    expect(readRawMotionMs('--lec-dur-base', 999)).toBe(220)
    expect(readRawMotionMs('dur-slow', 999)).toBe(300)
    expect(readRawMotionMs('--lec-dur-missing', 145)).toBe(145)
  })

  it('triggerThemeSwitchTransition is gated by hydration + reduced motion, keeps >= 190ms cross-skin margin, and resets timer on rapid toggles', () => {
    vi.useFakeTimers()
    document.documentElement.style.setProperty('--lec-dur-fast', '105ms')

    // Before hydration: no-op
    triggerThemeSwitchTransition()
    expect(document.documentElement.classList.contains(THEME_SWITCH_CLASS)).toBe(false)

    // After hydration: adds class and keeps >= 190ms margin even when datasheet --lec-dur-fast is 105ms
    document.documentElement.setAttribute('data-hydrated', '1')
    triggerThemeSwitchTransition()
    expect(document.documentElement.classList.contains(THEME_SWITCH_CLASS)).toBe(true)

    vi.advanceTimersByTime(100)
    // Rapid second toggle extends timer by full Math.max(105, 150) + 40 = 190ms
    triggerThemeSwitchTransition()
    vi.advanceTimersByTime(185)
    expect(document.documentElement.classList.contains(THEME_SWITCH_CLASS)).toBe(true)

    vi.advanceTimersByTime(5)
    expect(document.documentElement.classList.contains(THEME_SWITCH_CLASS)).toBe(false)

    // Reduced motion: no-op
    document.documentElement.setAttribute(MOTION_ATTR, MOTION_REDUCED)
    triggerThemeSwitchTransition()
    expect(document.documentElement.classList.contains(THEME_SWITCH_CLASS)).toBe(false)
  })
})

describe('routeTransitionFeature lifecycle', () => {
  it('skips initial mount, animates SPA visit, and cancels cleanly on rapid navigation', async () => {
    vi.useFakeTimers()
    document.documentElement.style.setProperty('--lec-dur-base', '200ms')
    document.body.innerHTML = '<div class="VPDoc"><div class="content-container">Page</div></div>'
    const target = document.querySelector<HTMLElement>('.VPDoc .content-container')!

    const lc = createLifecycle([routeTransitionFeature])

    // Initial mount (visit 1): must not animate
    await lc.enter('/g01/L01')
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(false)

    // Second visit (SPA nav): adds class
    await lc.enter('/g01/L02')
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(true)

    // Leaving cancels immediately via ctx.defer
    lc.leave()
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(false)

    // Third visit cleans up after fallback timeout
    await lc.enter('/g01/L03')
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(true)
    vi.advanceTimersByTime(290)
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(false)

    // Reduced motion skips animation
    document.documentElement.setAttribute(MOTION_ATTR, MOTION_REDUCED)
    await lc.enter('/g01/L04')
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(false)

    lc.destroy()
  })

  it('ignores descendant or unrelated animationend events and cleans up only on target lec-route-in', async () => {
    vi.useFakeTimers()
    document.documentElement.style.setProperty('--lec-dur-base', '200ms')
    document.body.innerHTML =
      '<div class="VPDoc"><div class="content-container"><span class="child">Page</span></div></div>'
    const target = document.querySelector<HTMLElement>('.VPDoc .content-container')!
    const child = document.querySelector<HTMLElement>('.child')!

    const lc = createLifecycle([routeTransitionFeature])
    await lc.enter('/g01/L01')
    await lc.enter('/g01/L02')
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(true)

    const mkAnimEnd = (animationName: string): Event => {
      const ev = new Event('animationend', { bubbles: true })
      Object.defineProperty(ev, 'animationName', { value: animationName })
      return ev
    }

    // Descendant animationend (even with lec-route-in) must NOT strip the class
    child.dispatchEvent(mkAnimEnd('lec-route-in'))
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(true)

    // Unrelated animationName on target itself must NOT strip the class
    target.dispatchEvent(mkAnimEnd('other-anim'))
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(true)

    // Exact target + lec-route-in cleans up immediately
    target.dispatchEvent(mkAnimEnd('lec-route-in'))
    expect(target.classList.contains(ROUTE_ENTER_CLASS)).toBe(false)

    lc.destroy()
  })
})

describe('styles/motion.css contract', () => {
  it('enforces reduced-motion delays & html root brake, modal enter duration, and fade leave pointer-events', () => {
    const motionCss = fs.readFileSync(
      path.join(SITE_DIR, 'docs', '.vitepress', 'theme', 'styles', 'motion.css'),
      'utf8',
    )
    expect(motionCss).toContain('transition-delay: 0s !important;')
    expect(motionCss).toContain('animation-delay: 0s !important;')
    expect(motionCss).toContain("html[data-lec-motion='reduced'],")
    expect(motionCss).toMatch(/\.lec-fade-leave-active\s*\{[^}]*pointer-events:\s*none;/s)
    expect(motionCss).toMatch(/\.lec-modal-enter-active\s*\{[^}]*var\(--lec-dur-base\)/s)
  })
})

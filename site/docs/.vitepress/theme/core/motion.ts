/**
 * core/motion.ts — SSR-safe motion helpers, reduced-motion detection, shell theme-switch
 * transition helper, and SPA route-enter PageFeature.
 */
import type { PageContext, PageFeature } from './types'

export const MOTION_ATTR = 'data-lec-motion'
export const MOTION_REDUCED = 'reduced'
export const THEME_SWITCH_CLASS = 'lec-theme-switching'
export const ROUTE_ENTER_CLASS = 'lec-route-enter'

const ROUTE_ENTER_SELECTOR = '.VPDoc .content-container, .VPHome'

let themeSwitchTimer: ReturnType<typeof setTimeout> | null = null
let routeVisitCount = 0

/**
 * Returns true when either the explicit reader preference (`html[data-lec-motion="reduced"]`)
 * or the OS preference (`prefers-reduced-motion: reduce`) requests reduced motion.
 */
export function prefersReducedMotion(win?: Window | null): boolean {
  const w = win === undefined ? (typeof window !== 'undefined' ? window : null) : win
  if (!w) return false
  const root = w.document?.documentElement
  if (root?.getAttribute(MOTION_ATTR) === MOTION_REDUCED) return true
  if (typeof w.matchMedia === 'function') {
    try {
      return w.matchMedia('(prefers-reduced-motion: reduce)').matches
    } catch {
      return false
    }
  }
  return false
}

/**
 * Reads a `--lec-dur-*` custom property in milliseconds without checking reduced-motion state.
 * Returns `fallbackMs` if unavailable or unparseable.
 */
export function readRawMotionMs(
  token: string,
  fallbackMs: number,
  root?: HTMLElement | null,
): number {
  const el = root ?? (typeof document !== 'undefined' ? document.documentElement : null)
  const win = el?.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  if (!el || !win || typeof win.getComputedStyle !== 'function') return fallbackMs
  const prop = token.startsWith('--') ? token : `--lec-${token}`
  const raw = win.getComputedStyle(el).getPropertyValue(prop).trim()
  if (!raw) return fallbackMs
  const match = /^([0-9]*\.?[0-9]+)\s*(ms|s)?$/i.exec(raw)
  if (!match) return fallbackMs
  const num = Number(match[1])
  if (!Number.isFinite(num) || num < 0) return fallbackMs
  const unit = (match[2] ?? 'ms').toLowerCase()
  return unit === 's' ? Math.round(num * 1000) : Math.round(num)
}

/**
 * Reads a `--lec-dur-*` custom property in milliseconds. Returns `0` immediately when
 * reduced motion is active, or `fallbackMs` if unavailable / unparseable.
 */
export function readMotionMs(
  token: string,
  fallbackMs: number,
  root?: HTMLElement | null,
): number {
  const win = root?.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  if (prefersReducedMotion(win)) return 0
  return readRawMotionMs(token, fallbackMs, root)
}

/**
 * Briefly adds `html.lec-theme-switching` during explicit theme/skin/dark-mode changes so only
 * top-level shell surfaces cross-fade cleanly without a `*` selector perf cliff or FOUC.
 * No-op before hydration (`data-hydrated="1"`) or when reduced motion is active.
 */
export function triggerThemeSwitchTransition(root?: HTMLElement | null): void {
  const el = root ?? (typeof document !== 'undefined' ? document.documentElement : null)
  if (!el) return
  const win = el.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  if (el.getAttribute('data-hydrated') !== '1' || prefersReducedMotion(win)) return

  const durMs = readMotionMs('--lec-dur-fast', 150, el)
  if (durMs <= 0) return

  if (themeSwitchTimer !== null) {
    clearTimeout(themeSwitchTimer)
    themeSwitchTimer = null
  }
  el.classList.add(THEME_SWITCH_CLASS)
  themeSwitchTimer = setTimeout(() => {
    themeSwitchTimer = null
    el.classList.remove(THEME_SWITCH_CLASS)
  }, Math.max(durMs, 150) + 40)
}

/** Test helper to reset module-level timers and SPA visit counter between unit tests. */
export function resetMotionStateForTests(): void {
  if (themeSwitchTimer !== null) {
    clearTimeout(themeSwitchTimer)
    themeSwitchTimer = null
  }
  routeVisitCount = 0
}

/**
 * PageFeature that plays a subtle entrance animation on SPA route navigations (generation > 1)
 * without touching initial SSR hydration or scroll position, cancelling cleanly on rapid nav.
 */
export const routeTransitionFeature: PageFeature = {
  id: 'route-transition',
  mount(ctx: PageContext) {
    routeVisitCount += 1
    if (routeVisitCount <= 1) return
    if (typeof document === 'undefined' || prefersReducedMotion()) return

    const target = document.querySelector<HTMLElement>(ROUTE_ENTER_SELECTOR)
    if (!target) return

    const durMs = readMotionMs('--lec-dur-base', 220)
    if (durMs <= 0) return

    if (target.classList.contains(ROUTE_ENTER_CLASS)) {
      target.classList.remove(ROUTE_ENTER_CLASS)
      void target.offsetWidth
    }
    target.classList.add(ROUTE_ENTER_CLASS)

    let cleaned = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const onAnimEnd = (ev: AnimationEvent) => {
      if (ev.target === target && ev.animationName === 'lec-route-in') cleanup()
    }

    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      target.removeEventListener('animationend', onAnimEnd)
      target.classList.remove(ROUTE_ENTER_CLASS)
    }

    target.addEventListener('animationend', onAnimEnd, { signal: ctx.signal })
    timer = setTimeout(cleanup, durMs + 80)
    ctx.defer(cleanup)
  },
}

/**
 * theme/slots/runtime.ts - which implementation a slot renders, and when it changes (P2e, plan section 2.4).
 *
 * Rules (hydration comes first):
 *   - SSR and the first client render use the site default theme's implementation (it is imported statically, so the
 *     server renders it and the client's first render equals the server markup);
 *   - after mount the runtime reads `<html data-lec-theme>` (set by the inline head script of theme/tokens/prefs.ts)
 *     and watches it. When the active theme differs from the default and covers the slot with a different
 *     implementation, that implementation is loaded and swapped in once it is there; until then the default one stays;
 *   - a theme that does not cover a slot already maps to the engine default (decided at build time).
 *
 * Pure of the build: the table comes from `virtual:lecture-components` (see ./index.ts), tests pass their own.
 */
import { onBeforeUnmount, onMounted, ref, shallowReactive, type Component, type Ref } from 'vue'
import type { SlotName } from './contract.ts'

export interface SlotImpl {
  /** Theme id that provides the component, or `default` for the engine implementation. */
  impl: string
  load: () => Promise<Component>
}
export type SlotTable = Record<string, Partial<Record<SlotName, SlotImpl>>>
export interface StaticImpl {
  impl: string
  component: Component
}

export interface SlotRuntimeInit {
  defaultTheme: string
  table: SlotTable
  /** The default theme's implementation per SSR-static slot, already in the bundle (rendered by SSR and first client frame). */
  staticImpls: Partial<Record<SlotName, StaticImpl>>
  /** Optional non-default theme stylesheet URLs loaded on live theme switch. */
  themeFontUrls?: Record<string, readonly string[]>
  /** Optional test seam for font stylesheet loading. */
  loadFontStylesheet?: (theme: string, url: string) => Promise<void | boolean>
}

export interface ResolvedSlot {
  impl: string
  component: Component
}

export interface SlotRuntime {
  /** `null` until the first slot component has mounted. */
  activeTheme: Readonly<Ref<string | null>>
  resolve(slot: SlotName): ResolvedSlot | null
  /** Preload a deferred slot chunk for the active/default theme (browser no-op on SSR or static slots). */
  preload?(slot: SlotName): void
  /** Start following `data-lec-theme` (reference counted); returns the matching stop function. */
  start(): () => void
  /** Composable for components: starts on mount, stops on unmount. */
  useActive(): void
  /** Resolve once all currently requested alternate-theme slot chunks and fonts finish loading (with timeout warning). */
  whenSettled(timeoutMs?: number): Promise<void>
}

export const SWAP_MARK_START = 'lec-slot:start'
export const SWAP_MARK_DONE = 'lec-slot:swapped'

function mark(name: string): void {
  try {
    if (typeof performance !== 'undefined') performance.mark(name)
  } catch {
    // marks are diagnostics only
  }
}

export function createSlotRuntime(init: SlotRuntimeInit): SlotRuntime {
  const active = ref<string | null>(null)
  const loaded = shallowReactive(new Map<string, Component>())
  const lastDeferred = new Map<SlotName, ResolvedSlot>()
  const requested = new Set<string>()
  const pendingLoads = new Set<Promise<void>>()
  const pendingFontLinks = new Map<string, Promise<boolean>>()
  const requestedFontThemes = new Set<string>()
  let users = 0
  let observer: MutationObserver | null = null

  const readTheme = (): string | null =>
    typeof document !== 'undefined' ? document.documentElement.getAttribute('data-lec-theme') : null

  function defaultLoadFontStylesheet(theme: string, url: string): Promise<boolean> {
    if (typeof document === 'undefined' || !document.head) return Promise.resolve(true)
    const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[data-lec-theme-font]'))
    let existing = links.find((l) => l.getAttribute('data-lec-theme-font') === theme && l.getAttribute('href') === url)
    if (existing?.dataset.loaded === 'error') {
      existing.remove()
      existing = undefined
    }
    if (existing?.dataset.loaded === '1' || Boolean(existing?.sheet)) return Promise.resolve(true)

    const fontKey = `${theme}::${url}`
    const inflight = pendingFontLinks.get(fontKey)
    if (inflight) return inflight

    const link = existing ?? document.createElement('link')
    if (!existing) {
      link.rel = 'stylesheet'
      link.setAttribute('data-lec-theme-font', theme)
      link.href = url
    }

    const isSimulatedDom =
      import.meta.env?.MODE === 'test' ||
      (typeof navigator !== 'undefined' && /happy-dom|jsdom/i.test(navigator.userAgent))
    if (isSimulatedDom) {
      link.dataset.loaded = '1'
      if (!existing) document.head.appendChild(link)
      return Promise.resolve(true)
    }

    const p = new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        link.removeEventListener('load', onLoad)
        link.removeEventListener('error', onError)
        pendingFontLinks.delete(fontKey)
        resolve(ok)
      }
      const onLoad = () => {
        link.dataset.loaded = '1'
        done(true)
      }
      const onError = () => {
        link.dataset.loaded = 'error'
        link.remove()
        done(false)
      }
      link.addEventListener('load', onLoad, { once: true })
      link.addEventListener('error', onError, { once: true })
      if (!existing) document.head.appendChild(link)
      if (link.sheet) {
        onLoad()
        return
      }
      timer = setTimeout(() => done(true), 4000)
    })
    pendingFontLinks.set(fontKey, p)
    return p
  }

  function ensureThemeFonts(theme: string | null): void {
    if (typeof document === 'undefined' || !document.head) return
    if (!theme || theme === init.defaultTheme) return
    const urls = init.themeFontUrls?.[theme]
    if (!urls || urls.length === 0) return
    if (requestedFontThemes.has(theme)) return
    requestedFontThemes.add(theme)

    const loader = init.loadFontStylesheet ?? defaultLoadFontStylesheet
    const isSimulatedDom =
      import.meta.env?.MODE === 'test' ||
      (typeof navigator !== 'undefined' && /happy-dom|jsdom/i.test(navigator.userAgent))

    const task = (async () => {
      const results = await Promise.all(urls.map((url) => loader(theme, url)))
      if (results.some((r) => r === false)) {
        requestedFontThemes.delete(theme)
      }
      if ((!isSimulatedDom || init.loadFontStylesheet !== undefined) && document.fonts?.ready) {
        await document.fonts.ready.catch(() => {})
      }
    })()
      .catch((error: unknown) => {
        requestedFontThemes.delete(theme)
        console.warn(`[lecture-slots] could not load theme fonts for ${theme}:`, error)
      })
      .finally(() => {
        pendingLoads.delete(task)
      })
    pendingLoads.add(task)
  }

  function start(): () => void {
    if (typeof document === 'undefined') return () => {}
    users++
    if (users === 1) {
      mark(SWAP_MARK_START)
      active.value = readTheme()
      ensureThemeFonts(active.value)
      observer = new MutationObserver(() => {
        active.value = readTheme()
        ensureThemeFonts(active.value)
      })
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-lec-theme'] })
    } else if (active.value === null) {
      active.value = readTheme()
      ensureThemeFonts(active.value)
    }
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      users--
      if (users === 0) {
        observer?.disconnect()
        observer = null
      }
    }
  }

  function ensureLoaded(key: string, entry: SlotImpl): void {
    if (requested.has(key)) return
    requested.add(key)
    const task = entry
      .load()
      .then((component) => {
        loaded.set(key, component)
        mark(SWAP_MARK_DONE)
      })
      .catch((error: unknown) => {
        // keep showing the default implementation; a retry would only repeat the failure
        console.warn(`[lecture-slots] could not load ${key}:`, error)
      })
      .finally(() => {
        pendingLoads.delete(task)
      })
    pendingLoads.add(task)
  }

  async function whenSettled(timeoutMs = 5000): Promise<void> {
    if (pendingLoads.size === 0) return
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
    while (pendingLoads.size > 0) {
      const batch = Promise.all([...pendingLoads])
      if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
        await batch
        continue
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        console.warn(`[lecture-slots] timed out after ${timeoutMs}ms waiting for ${pendingLoads.size} slot(s)`)
        return
      }
      let timer: ReturnType<typeof setTimeout> | null = null
      const expired = await Promise.race([
        batch.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), left)
        }),
      ])
      if (timer !== null) clearTimeout(timer)
      if (expired) {
        console.warn(`[lecture-slots] timed out after ${timeoutMs}ms waiting for ${pendingLoads.size} slot(s)`)
        return
      }
    }
  }

  function resolveDeferredTarget(slot: SlotName): { key: string; entry: SlotImpl } | null {
    const targetTheme = active.value ?? readTheme() ?? init.defaultTheme
    const resolvedTheme = init.table[targetTheme]?.[slot] ? targetTheme : init.defaultTheme
    const entry = init.table[resolvedTheme]?.[slot]
    if (!entry) return null
    return { key: `${resolvedTheme}:${slot}`, entry }
  }

  function preload(slot: SlotName): void {
    if (typeof document === 'undefined') return
    const stat = init.staticImpls[slot]
    if (stat) {
      const targetTheme = active.value ?? readTheme()
      if (!targetTheme || targetTheme === init.defaultTheme) return
      const entry = init.table[targetTheme]?.[slot]
      if (!entry || entry.impl === stat.impl) return
      const key = `${targetTheme}:${slot}`
      if (!loaded.has(key)) ensureLoaded(key, entry)
      return
    }
    const target = resolveDeferredTarget(slot)
    if (!target) return
    if (!loaded.has(target.key)) ensureLoaded(target.key, target.entry)
  }

  function resolve(slot: SlotName): ResolvedSlot | null {
    const stat = init.staticImpls[slot]
    const theme = active.value
    if (!stat) {
      if (typeof document === 'undefined') return null
      const target = resolveDeferredTarget(slot)
      if (!target) return lastDeferred.get(slot) ?? null
      const ready = loaded.get(target.key)
      if (ready) {
        const resolved: ResolvedSlot = { impl: target.entry.impl, component: ready }
        lastDeferred.set(slot, resolved)
        return resolved
      }
      ensureLoaded(target.key, target.entry)
      return lastDeferred.get(slot) ?? null
    }
    if (theme === null || theme === init.defaultTheme) return { impl: stat.impl, component: stat.component }
    const entry = init.table[theme]?.[slot]
    if (!entry || entry.impl === stat.impl) return { impl: stat.impl, component: stat.component }
    const key = `${theme}:${slot}`
    const ready = loaded.get(key)
    if (ready) return { impl: entry.impl, component: ready }
    ensureLoaded(key, entry)
    return { impl: stat.impl, component: stat.component }
  }

  function useActive(): void {
    let stop: (() => void) | null = null
    onMounted(() => {
      stop = start()
    })
    onBeforeUnmount(() => stop?.())
  }

  return { activeTheme: active, resolve, preload, start, useActive, whenSettled }
}

/**
 * HomeReadyNodes E2E (prod-first): verifies home page "Ready to start" placement, demo seed
 * readiness & difficulty filtering, lecture card navigation, temporary group exclusion,
 * zero hydration/runtime errors, and 4-mode visual rendering (reader/datasheet × light/dark).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConsoleMessage, Page } from '@playwright/test'
import { GROUPS } from '../../../templates/demo-content/groups'
import { test, expect, gotoAndSettle, waitForLabelPaint } from './fixtures'
import { THEME_MODES, expectThemeActive, lecVar, useTheme } from './theme-helpers'
import type { Mode, ThemeId } from './theme-helpers'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO_GRAPH_PATH = path.resolve(HERE, '../../../templates/demo-content/graph/notion_knowledge_graph.json')

const isBackendNoise = (t: string) => /Failed to load resource.*\b503\b/.test(t)
const unexpectedConsole = (errs: string[]) => errs.filter((t) => !isBackendNoise(t))

function trackHydrationWarnings(page: Page): string[] {
  const warnings: string[] = []
  page.on('console', (msg: ConsoleMessage) => {
    if (/hydrat/i.test(msg.text())) warnings.push(msg.text())
  })
  return warnings
}

async function waitForHomeSettled(page: Page): Promise<void> {
  await page.waitForSelector('.home-body[data-home-settled="1"]', { timeout: 15_000 })
  await expect(page.locator('[data-home-ready-nodes]')).toBeVisible()
}

test.describe('HomeReadyNodes: render, placement, filtering, navigation & exclusion', () => {
  test('renders directly below Continue Reading (or #groups when recent is empty) on / and /en/ with zero errors', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    const hydrationWarnings = trackHydrationWarnings(page)

    // 1. Default / (empty Continue Reading): #ready-nodes follows #groups as last section in .home-body
    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    const rootOrder = await page.evaluate(() => {
      const body = document.querySelector('.home-body')
      const sections = body ? Array.from(body.querySelectorAll(':scope > section')) : []
      const ready = document.querySelector('[data-home-ready-nodes]')
      const groups = document.querySelector('#groups')
      return {
        ids: sections.map((s) => s.id || s.getAttribute('data-home-ready-nodes') || 'recent'),
        afterGroups: Boolean(groups && ready && groups.nextElementSibling === ready),
        isLast: Boolean(body && ready && body.lastElementChild === ready),
      }
    })
    expect(rootOrder.afterGroups).toBe(true)
    expect(rootOrder.isLast).toBe(true)
    await expect(page.locator('[data-home-ready-nodes] .hb-h2')).toHaveText('可开始学习')
    await expect(page.locator('[data-home-ready-nodes] .hb-section-subtitle')).toContainText('5')

    // 2. /en/ locale: renders localized heading/subtitle, translated LOG-L02, and lang="zh-CN" on untranslated cards
    await gotoAndSettle(page, '/en/')
    await waitForHomeSettled(page)

    const enOrder = await page.evaluate(() => {
      const groups = document.querySelector('#groups')
      const ready = document.querySelector('[data-home-ready-nodes]')
      return Boolean(groups && ready && groups.nextElementSibling === ready)
    })
    expect(enOrder).toBe(true)
    await expect(page.locator('[data-home-ready-nodes] .hb-h2')).toHaveText('Ready to start')
    await expect(page.locator('[data-home-ready-nodes] .hb-section-subtitle')).toContainText('5')
    await expect(page.locator('[data-ready-lecture="log-l02"]')).toHaveAttribute('href', '/en/log/L02')
    await expect(page.locator('[data-ready-lecture="log-l02"] .hrn-card-title')).not.toHaveAttribute('lang', 'zh-CN')
    await expect(page.locator('[data-ready-lecture="pln-l01"] .hrn-card-title')).toHaveAttribute('lang', 'zh-CN')
    await expect(page.locator('[data-ready-lecture="log-l02"]')).not.toHaveAttribute('aria-label')
    await expect(page.locator('[data-ready-lecture="pln-l01"]')).not.toHaveAttribute('aria-label')

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
    expect(hydrationWarnings).toEqual([])
  })

  test('renders directly below Continue Reading section when recent reads exist', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    const hydrationWarnings = trackHydrationWarnings(page)
    await page.addInitScript(() => {
      localStorage.setItem(
        'lecture-read-pos',
        JSON.stringify({
          '/mea/L03': { y: 240, pct: 0.42, title: '误差与不确定度', group: 'mea', ts: 1700000000000 },
        }),
      )
    })

    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    const placement = await page.evaluate(() => {
      const recentSection = document.querySelector('.hb-recent')?.closest('section') ?? null
      const readySection = document.querySelector('[data-home-ready-nodes]')
      return {
        hasRecent: Boolean(recentSection),
        directlyBelowRecent: Boolean(recentSection && readySection && recentSection.nextElementSibling === readySection),
      }
    })
    expect(placement.hasRecent).toBe(true)
    expect(placement.directlyBelowRecent).toBe(true)

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
    expect(hydrationWarnings).toEqual([])
  })

  test('demo seed yields 5 ready nodes (2 diff-1, 3 diff-2) and difficulty filter buttons toggle bands & aria-pressed', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    const allCards = page.locator('[data-home-ready-nodes] a.hrn-card')
    await expect(allCards).toHaveCount(5)

    const bandsInitial = await page
      .locator('[data-home-ready-nodes] [data-diff-band]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-diff-band')))
    expect(bandsInitial).toEqual(['1', '2'])

    const diff1Ids = await page
      .locator('[data-diff-band="1"] [data-ready-lecture]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-ready-lecture')))
    const diff2Ids = await page
      .locator('[data-diff-band="2"] [data-ready-lecture]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-ready-lecture')))
    expect(diff1Ids).toEqual(['pln-l01', 'wrt-l01'])
    expect(diff2Ids).toEqual(['log-l02', 'prb-l03', 'vis-l03'])

    const btnAll = page.locator('[data-diff-filter="all"]')
    const btn1 = page.locator('[data-diff-filter="1"]')
    const btn2 = page.locator('[data-diff-filter="2"]')
    await expect(btnAll).toHaveAttribute('aria-pressed', 'true')
    await expect(btnAll.locator('.hrn-filter-count')).toHaveText('5')
    await expect(btn1).toHaveAttribute('aria-pressed', 'false')
    await expect(btn1).toBeEnabled()
    await expect(btn1.locator('.hrn-filter-count')).toHaveText('2')
    await expect(btn2).toHaveAttribute('aria-pressed', 'false')
    await expect(btn2).toBeEnabled()
    await expect(btn2.locator('.hrn-filter-count')).toHaveText('3')
    for (const lvl of ['3', '4', '5']) {
      await expect(page.locator(`[data-diff-filter="${lvl}"]`)).toBeDisabled()
    }
    await expect(page.locator('[data-diff-filter="unrated"]')).toHaveCount(0)

    // Filter to difficulty 1
    await btn1.click()
    await expect(btn1).toHaveAttribute('aria-pressed', 'true')
    await expect(btnAll).toHaveAttribute('aria-pressed', 'false')
    await expect(btn2).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('[data-diff-band]')).toHaveCount(1)
    await expect(page.locator('[data-diff-band="1"]')).toBeVisible()
    await expect(allCards).toHaveCount(2)

    // Filter to difficulty 2
    await btn2.click()
    await expect(btn2).toHaveAttribute('aria-pressed', 'true')
    await expect(btn1).toHaveAttribute('aria-pressed', 'false')
    await expect(btnAll).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('[data-diff-band]')).toHaveCount(1)
    await expect(page.locator('[data-diff-band="2"]')).toBeVisible()
    await expect(allCards).toHaveCount(3)

    // Restore all non-empty bands
    await btnAll.click()
    await expect(btnAll).toHaveAttribute('aria-pressed', 'true')
    await expect(btn2).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('[data-diff-band]')).toHaveCount(2)
    await expect(allCards).toHaveCount(5)

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
  })

  test('clicking a ready node card navigates cleanly to the lecture page (HTTP 200, .vp-doc visible)', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    const hydrationWarnings = trackHydrationWarnings(page)
    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    const targetCard = page.locator('[data-home-ready-nodes] a.hrn-card[data-ready-lecture="log-l02"]')
    await expect(targetCard).toBeVisible()
    await Promise.all([page.waitForURL(/\/log\/L02$/), targetCard.click()])
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
    await expect(page.locator('.vp-doc')).toBeVisible()

    // Also verify direct HTTP 200 on the clicked link target
    const resp = await page.request.get('/log/L02')
    expect(resp.status()).toBe(200)

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
    expect(hydrationWarnings).toEqual([])
  })

  test('excludes all temporary (temp: true) groups from [data-ready-group] on / and /en/', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    test.skip(
      test.info().project.name === 'dev',
      'built site only: the temp-group injection rewrites production asset chunks under /assets/',
    )
    let patchedChunks = 0
    await page.route('**/assets/**/*.js', async (route) => {
      try {
        const res = await route.fetch()
        const body = await res.text()
        if (body.includes('"id":"PLN","dir":"pln"') || body.includes('\\"id\\":\\"PLN\\",\\"dir\\":\\"pln\\"')) {
          patchedChunks++
          const updated = body
            .replace(/"id":"PLN","dir":"pln"/g, '"id":"PLN","dir":"pln","temp":true')
            .replace(/\\"id\\":\\"PLN\\",\\"dir\\":\\"pln\\"/g, '\\"id\\":\\"PLN\\",\\"dir\\":\\"pln\\",\\"temp\\":true')
          await route.fulfill({ response: res, body: updated })
          return
        }
        await route.fulfill({ response: res, body })
      } catch {
        await route.abort().catch(() => undefined)
      }
    })

    const tempGroupIds = new Set(['PLN', ...GROUPS.filter((g) => (g as { temp?: boolean }).temp === true).map((g) => g.id)])
    const regularGroupIds = new Set(GROUPS.filter((g) => !tempGroupIds.has(g.id)).map((g) => g.id))
    expect(tempGroupIds.size).toBeGreaterThan(0)

    for (const url of ['/', '/en/']) {
      await gotoAndSettle(page, url)
      await waitForHomeSettled(page)
      const renderedGroups = await page
        .locator('[data-home-ready-nodes] [data-ready-group]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-ready-group') ?? ''))
      expect(renderedGroups.length).toBe(4)
      expect(renderedGroups).not.toContain('PLN')
      await expect(page.locator('[data-ready-lecture="pln-l01"]')).toHaveCount(0)
      for (const expectedControl of ['WRT', 'LOG', 'PRB', 'VIS']) {
        expect(renderedGroups).toContain(expectedControl)
      }
      for (const gid of renderedGroups) {
        expect(tempGroupIds.has(gid), `${gid} must not be a temp group`).toBe(false)
        expect(regularGroupIds.has(gid), `${gid} must be a non-temp curriculum group`).toBe(true)
      }
    }

    expect(patchedChunks).toBeGreaterThan(0)
    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
  })
})

test.describe('HomeReadyNodes: 4-mode visual verification & optional capture', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  for (const [theme, mode] of THEME_MODES) {
    test(`renders cleanly in ${theme}-${mode} (1440x900)`, async ({ page, pageErrors, consoleErrors }) => {
      const hydrationWarnings = trackHydrationWarnings(page)
      await useTheme(page, theme, mode)
      await gotoAndSettle(page, '/')
      await waitForHomeSettled(page)
      await expectThemeActive(page, theme, mode)
      await waitForLabelPaint(page)

      const section = page.locator('#ready-nodes')
      await section.evaluate((el) => {
        const y = Math.max(0, el.getBoundingClientRect().top + window.scrollY - 80)
        window.scrollTo({ top: y, behavior: 'instant' as ScrollBehavior })
      })
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

      const box = await section.boundingBox()
      expect(box).not.toBeNull()
      expect(box!.width).toBeGreaterThan(300)
      expect(box!.height).toBeGreaterThan(100)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
      expect(overflow, 'no horizontal overflow').toBe(false)

      const shotDir = process.env.READY_NODES_SHOT_DIR?.trim()
      if (shotDir) {
        fs.mkdirSync(shotDir, { recursive: true })
        await page.screenshot({
          path: path.join(shotDir, `home-ready-nodes-${theme}-${mode}.png`),
        })
      }

      expect(pageErrors.map(String)).toEqual([])
      expect(unexpectedConsole(consoleErrors)).toEqual([])
      expect(hydrationWarnings).toEqual([])
    })
  }
})

interface ThemeComboSpec {
  id: string
  theme: ThemeId
  mode: Mode
  tint?: string
  customTint?: { hue: number; lightness: number }
  builtIn: boolean
}

const WCAG_THEME_COMBOS: readonly ThemeComboSpec[] = [
  { id: 'reader-light', theme: 'reader', mode: 'light', builtIn: true },
  { id: 'reader-sepia', theme: 'reader', mode: 'light', tint: 'sepia', builtIn: true },
  { id: 'reader-green', theme: 'reader', mode: 'light', tint: 'green', builtIn: true },
  { id: 'reader-dark', theme: 'reader', mode: 'dark', builtIn: true },
  { id: 'reader-custom-light-160-92', theme: 'reader', mode: 'light', customTint: { hue: 160, lightness: 92 }, builtIn: false },
  { id: 'reader-custom-dark-220-18', theme: 'reader', mode: 'light', customTint: { hue: 220, lightness: 18 }, builtIn: false },
  { id: 'datasheet-light', theme: 'datasheet', mode: 'light', builtIn: true },
  { id: 'datasheet-dark', theme: 'datasheet', mode: 'dark', builtIn: true },
]

interface ContrastAuditRow {
  label: string
  selector: string
  minRatio: number
  matchedCount: number
  worstRatio: number
  worstFg: string
  worstBg: string
}

test.describe('HomeReadyNodes: WCAG contrast audit across 8 theme/tint combos', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  for (const combo of WCAG_THEME_COMBOS) {
    test(`WCAG contrast passes for ${combo.id}`, async ({ page, pageErrors, consoleErrors }) => {
      await useTheme(page, combo.theme, combo.mode, combo.tint ? { tint: combo.tint } : {})
      if (combo.customTint) {
        await page.addInitScript((ct) => {
          localStorage.setItem('lecture:reader-custom-tint', JSON.stringify(ct))
        }, combo.customTint)
      }

      await gotoAndSettle(page, '/')
      await waitForHomeSettled(page)

      await expect(page.locator('html')).toHaveAttribute('data-lec-theme', combo.theme)
      if (combo.tint) {
        await expect(page.locator('html')).toHaveAttribute('data-lec-tint', combo.tint)
      }
      if (combo.customTint) {
        const inlineBg = await page.evaluate(() => document.documentElement.style.getPropertyValue('--lec-bg').trim())
        expect(inlineBg, 'custom tint --lec-bg must be applied').toMatch(/^#[0-9A-Fa-f]{6}$/)
      } else {
        expect(await lecVar(page, '--lec-bg')).toBeTruthy()
      }

      const targets: Array<{ label: string; selector: string; minRatio: number }> = [
        {
          label: 'inactive .hrn-filter-btn',
          selector: '[data-home-ready-nodes] .hrn-filter-btn:not(:disabled)[aria-pressed="false"]',
          minRatio: 4.5,
        },
        {
          label: 'active .hrn-filter-btn[aria-pressed="true"]',
          selector: '[data-home-ready-nodes] .hrn-filter-btn[aria-pressed="true"]',
          minRatio: 4.5,
        },
        {
          label: 'inactive .hrn-filter-count',
          selector: '[data-home-ready-nodes] .hrn-filter-btn:not(:disabled)[aria-pressed="false"] .hrn-filter-count',
          minRatio: 4.5,
        },
        {
          label: 'active .hrn-filter-count',
          selector: '[data-home-ready-nodes] .hrn-filter-btn[aria-pressed="true"] .hrn-filter-count',
          minRatio: 4.5,
        },
        {
          label: '.hrn-card-title',
          selector: '[data-home-ready-nodes] .hrn-card-title',
          minRatio: 4.5,
        },
      ]

      if (combo.builtIn) {
        targets.push(
          { label: '.hrn-card-code', selector: '[data-home-ready-nodes] .hrn-card-code', minRatio: 4.5 },
          { label: '.hrn-card-pre', selector: '[data-home-ready-nodes] .hrn-card-pre', minRatio: 4.5 },
          { label: '.hrn-card-post', selector: '[data-home-ready-nodes] .hrn-card-post', minRatio: 4.5 },
          { label: '.hrn-stars', selector: '[data-home-ready-nodes] .hrn-stars', minRatio: 3.0 },
          {
            label: '.hrn-filter-stars',
            selector: '[data-home-ready-nodes] .hrn-filter-btn:not(:disabled) .hrn-filter-stars',
            minRatio: 3.0,
          },
        )
      }

      const results = await page.evaluate((auditTargets): ContrastAuditRow[] => {
        interface Rgba {
          r: number
          g: number
          b: number
          a: number
        }

        const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 }
        const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 }

        function parseCssColor(raw: string): Rgba {
          const s = raw.trim().toLowerCase()
          if (!s || s === 'transparent') return TRANSPARENT
          const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(s)
          if (rgbMatch && rgbMatch[1]) {
            const inner = rgbMatch[1].replace(/\//g, ' ').trim()
            const parts = inner.includes(',') ? inner.split(',').map((p) => p.trim()) : inner.split(/\s+/)
            const r = Number.parseFloat(parts[0] ?? '0')
            const g = Number.parseFloat(parts[1] ?? '0')
            const b = Number.parseFloat(parts[2] ?? '0')
            let a = 1
            if (parts[3] !== undefined) {
              const rawA = parts[3]
              a = rawA.endsWith('%') ? Number.parseFloat(rawA) / 100 : Number.parseFloat(rawA)
            }
            return {
              r: Number.isFinite(r) ? r : 0,
              g: Number.isFinite(g) ? g : 0,
              b: Number.isFinite(b) ? b : 0,
              a: Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1,
            }
          }
          const srgbMatch = /^color\(srgb\s+([^)]+)\)$/.exec(s)
          if (srgbMatch && srgbMatch[1]) {
            const inner = srgbMatch[1].replace(/\//g, ' ').trim()
            const parts = inner.split(/\s+/)
            const r = Number.parseFloat(parts[0] ?? '0') * 255
            const g = Number.parseFloat(parts[1] ?? '0') * 255
            const b = Number.parseFloat(parts[2] ?? '0') * 255
            const a = parts[3] !== undefined ? Number.parseFloat(parts[3]) : 1
            return {
              r: Number.isFinite(r) ? r : 0,
              g: Number.isFinite(g) ? g : 0,
              b: Number.isFinite(b) ? b : 0,
              a: Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1,
            }
          }
          return TRANSPARENT
        }

        function over(top: Rgba, bot: Rgba): Rgba {
          const outA = top.a + bot.a * (1 - top.a)
          if (outA <= 0) return TRANSPARENT
          return {
            r: (top.r * top.a + bot.r * bot.a * (1 - top.a)) / outA,
            g: (top.g * top.a + bot.g * bot.a * (1 - top.a)) / outA,
            b: (top.b * top.a + bot.b * bot.a * (1 - top.a)) / outA,
            a: outA,
          }
        }

        function srgbLuminance(c: Rgba): number {
          const chan = (v: number): number => {
            const s = Math.max(0, Math.min(255, v)) / 255
            return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
          }
          return 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b)
        }

        function wcagContrast(a: Rgba, b: Rgba): number {
          const la = srgbLuminance(a)
          const lb = srgbLuminance(b)
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
        }

        function formatRgb(c: Rgba): string {
          return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`
        }

        function measureElement(el: Element): { ratio: number; fg: string; bg: string } {
          const chain: Element[] = []
          for (let cur: Element | null = el; cur; cur = cur.parentElement) {
            chain.push(cur)
          }
          chain.reverse()
          const styles = chain.map((n) => getComputedStyle(n))
          const elStyle = styles[styles.length - 1]!
          const elFg = parseCssColor(elStyle.color)

          const renderChain = (idx: number, withFg: boolean): Rgba => {
            const cs = styles[idx]!
            const bgColor = parseCssColor(cs.backgroundColor)
            const opRaw = Number.parseFloat(cs.opacity)
            const opacity = Number.isFinite(opRaw) ? Math.max(0, Math.min(1, opRaw)) : 1
            const child = idx + 1 < chain.length ? renderChain(idx + 1, withFg) : withFg ? elFg : TRANSPARENT
            const merged = over(child, bgColor)
            return { r: merged.r, g: merged.g, b: merged.b, a: merged.a * opacity }
          }

          const effectiveBg = over(renderChain(0, false), WHITE)
          const effectiveFg = over(renderChain(0, true), WHITE)
          return {
            ratio: wcagContrast(effectiveFg, effectiveBg),
            fg: formatRgb(effectiveFg),
            bg: formatRgb(effectiveBg),
          }
        }

        return auditTargets.map((target) => {
          const els = Array.from(document.querySelectorAll(target.selector))
          let worstRatio = Number.POSITIVE_INFINITY
          let worstFg = ''
          let worstBg = ''
          for (const el of els) {
            const m = measureElement(el)
            if (m.ratio < worstRatio) {
              worstRatio = m.ratio
              worstFg = m.fg
              worstBg = m.bg
            }
          }
          return {
            label: target.label,
            selector: target.selector,
            minRatio: target.minRatio,
            matchedCount: els.length,
            worstRatio: Number.isFinite(worstRatio) ? worstRatio : 0,
            worstFg,
            worstBg,
          }
        })
      }, targets)

      for (const row of results) {
        expect(row.matchedCount, `${combo.id} ${row.label} must match at least 1 element`).toBeGreaterThan(0)
        expect(
          row.worstRatio,
          `${combo.id} ${row.label} contrast ${row.worstRatio.toFixed(2)}:1 (${row.worstFg} on ${row.worstBg}) must be >= ${row.minRatio}:1`,
        ).toBeGreaterThanOrEqual(row.minRatio)
      }

      expect(pageErrors.map(String)).toEqual([])
      expect(unexpectedConsole(consoleErrors)).toEqual([])
    })
  }
})

test.describe('HomeReadyNodes: mobile 390x844 layout', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('renders with zero horizontal overflow, visible filter bar & cards, and navigates to a lecture', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    const hydrationWarnings = trackHydrationWarnings(page)
    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth)

    const filters = page.locator('[data-home-ready-nodes] .hrn-filters')
    await expect(filters).toBeVisible()
    const filterBox = await filters.boundingBox()
    expect(filterBox).not.toBeNull()
    expect(filterBox!.width).toBeGreaterThan(0)
    expect(filterBox!.width).toBeLessThanOrEqual(390)

    const cards = page.locator('[data-home-ready-nodes] a.hrn-card')
    await expect(cards).toHaveCount(5)
    for (let i = 0; i < 5; i++) {
      const card = cards.nth(i)
      await expect(card).toBeVisible()
      const cardBox = await card.boundingBox()
      expect(cardBox).not.toBeNull()
      expect(cardBox!.width).toBeGreaterThan(0)
      expect(cardBox!.width).toBeLessThanOrEqual(390)
    }

    const targetCard = page.locator('[data-home-ready-nodes] a.hrn-card[data-ready-lecture="log-l02"]')
    await targetCard.scrollIntoViewIfNeeded()
    await Promise.all([page.waitForURL(/\/log\/L02$/), targetCard.click()])
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
    await expect(page.locator('.vp-doc')).toBeVisible()

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
    expect(hydrationWarnings).toEqual([])
  })
})

test.describe('HomeReadyNodes: prefers-reduced-motion', () => {
  test('disables transitions on .hrn-filter-btn and .hrn-card under prefers-reduced-motion: reduce', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    const motionStyles = await page.evaluate(() => {
      const read = (sel: string) =>
        Array.from(document.querySelectorAll(sel)).map((el) => {
          const cs = getComputedStyle(el)
          return {
            transitionDuration: cs.transitionDuration,
            transitionProperty: cs.transitionProperty,
          }
        })
      return {
        buttons: read('[data-home-ready-nodes] .hrn-filter-btn'),
        cards: read('[data-home-ready-nodes] .hrn-card'),
      }
    })

    expect(motionStyles.buttons.length).toBeGreaterThan(0)
    expect(motionStyles.cards.length).toBeGreaterThan(0)
    for (const s of [...motionStyles.buttons, ...motionStyles.cards]) {
      const disabled = s.transitionDuration === '0s' || s.transitionProperty === 'none'
      expect(disabled, `expected reduced motion on element, got ${JSON.stringify(s)}`).toBe(true)
    }

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
  })
})

interface DemoGraphNode {
  groupId: string
  lectureId: string
}

test.describe('HomeReadyNodes: progress-driven unlock and all-done empty state', () => {
  test('completing prerequisite lectures in localStorage unlocks downstream lectures', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    await page.addInitScript(() => {
      const completedAt = '2026-10-20T10:00:00.000Z'
      localStorage.setItem(
        'tut_neon_progress_all_map',
        JSON.stringify({
          'pln-l01': {
            lecture_id: 'pln-l01',
            group_id: 'pln',
            status: '已完成',
            completed_at: completedAt,
            updated_at: completedAt,
          },
          'log-l02': {
            lecture_id: 'log-l02',
            group_id: 'log',
            status: '已完成',
            completed_at: completedAt,
            updated_at: completedAt,
          },
        }),
      )
    })

    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    await expect(page.locator('[data-ready-lecture="pln-l01"]')).toHaveCount(0)
    await expect(page.locator('[data-ready-lecture="log-l02"]')).toHaveCount(0)
    await expect(page.locator('[data-ready-lecture="pln-l02"]')).toBeVisible()
    await expect(page.locator('[data-ready-lecture="log-l03"]')).toBeVisible()
    await expect(page.locator('[data-ready-lecture="log-l04"]')).toBeVisible()
    await expect(page.locator('[data-ready-lecture="prb-l02"]')).toBeVisible()
    await expect(page.locator('[data-ready-lecture="exp-l01"]')).toBeVisible()
    await expect(page.locator('[data-home-ready-nodes] a.hrn-card')).toHaveCount(8)

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
  })

  test('completing all curriculum lectures in localStorage renders [data-ready-empty="all-done"]', async ({
    page,
    pageErrors,
    consoleErrors,
  }) => {
    const graphNodes = JSON.parse(fs.readFileSync(DEMO_GRAPH_PATH, 'utf8')) as DemoGraphNode[]
    const allCompleted: Record<
      string,
      { lecture_id: string; group_id: string; status: string; completed_at: string; updated_at: string }
    > = {}
    const ts = '2026-10-20T10:00:00.000Z'
    for (const node of graphNodes) {
      const id = node.lectureId.toLowerCase()
      allCompleted[id] = {
        lecture_id: id,
        group_id: node.groupId.toLowerCase(),
        status: '已完成',
        completed_at: ts,
        updated_at: ts,
      }
    }

    await page.addInitScript((records) => {
      localStorage.setItem('tut_neon_progress_all_map', JSON.stringify(records))
    }, allCompleted)

    await gotoAndSettle(page, '/')
    await waitForHomeSettled(page)

    await expect(page.locator('[data-ready-empty="all-done"]')).toBeVisible()
    await expect(page.locator('[data-home-ready-nodes] a.hrn-card')).toHaveCount(0)
    await expect(page.locator('[data-home-ready-nodes] .hrn-filters')).toHaveCount(0)

    expect(pageErrors.map(String)).toEqual([])
    expect(unexpectedConsole(consoleErrors)).toEqual([])
  })
})

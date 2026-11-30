/**
 * Cross-theme button & badge contrast E2E audit.
 *
 * Verifies actual rendered WCAG contrast (>= 4.5:1) across all 8 theme/tint/dark-mode combinations:
 *   1. reader + light
 *   2. reader + sepia
 *   3. reader + green
 *   4. reader + dark
 *   5. reader + custom light tint (hue 160, lightness 92)
 *   6. reader + custom dark tint (hue 220, lightness 18)
 *   7. datasheet + light
 *   8. datasheet + dark
 *
 * Also checks PageLook live preview `.pv-danger-pill` in both light and dark outer page modes
 * when toggling between paper and dark base swatches.
 */
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures'
import { useTheme, type Mode, type ThemeId } from './theme-helpers'

interface ThemeCombo {
  label: string
  theme: ThemeId
  mode: Mode
  tint?: string
  customTint?: { hue: number; lightness: number }
}

const COMBOS: readonly ThemeCombo[] = [
  { label: 'reader + light', theme: 'reader', mode: 'light' },
  { label: 'reader + sepia', theme: 'reader', mode: 'light', tint: 'sepia' },
  { label: 'reader + green', theme: 'reader', mode: 'light', tint: 'green' },
  { label: 'reader + dark', theme: 'reader', mode: 'dark' },
  { label: 'reader + custom light tint', theme: 'reader', mode: 'light', customTint: { hue: 160, lightness: 92 } },
  { label: 'reader + custom dark tint', theme: 'reader', mode: 'light', customTint: { hue: 220, lightness: 18 } },
  { label: 'datasheet + light', theme: 'datasheet', mode: 'light' },
  { label: 'datasheet + dark', theme: 'datasheet', mode: 'dark' },
]

async function mockAdminSession(page: Page): Promise<void> {
  await page.context().route('**/api/auth/session', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        authenticated: true,
        user: { id: 'alice', name: 'Alice', email: 'alice@example.com' },
        roles: ['reader', 'admin'],
        groups: ['admins'],
        logoutUrl: null,
      }),
    }),
  )
}

async function renderedContrast(locator: Locator): Promise<{ ratio: number; fg: string; bg: string }> {
  return locator.evaluate((el) => {
    function parseRgba(str: string): [number, number, number, number] {
      const trimmed = str.trim().toLowerCase()
      if (trimmed === 'transparent') return [0, 0, 0, 0]
      const m = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/)
      if (!m) throw new Error(`Unparseable CSS color: "${str}"`)
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
    }
    function effectiveBg(node: Element | null): [number, number, number] {
      const layers: Array<[number, number, number, number]> = []
      let cur: Element | null = node
      while (cur) {
        const bg = getComputedStyle(cur).backgroundColor
        const parsed = parseRgba(bg)
        if (parsed[3] > 0) {
          layers.push(parsed)
          if (parsed[3] >= 0.999) break
        }
        cur = cur.parentElement
      }
      let out: [number, number, number] = [255, 255, 255]
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const layer = layers[i]
        if (!layer) continue
        const [r, g, b, a] = layer
        out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)]
      }
      return out
    }
    function relLum([r, g, b]: [number, number, number]): number {
      const lin = (c: number) => {
        const v = c / 255
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    const cs = getComputedStyle(el)
    const fgRgba = parseRgba(cs.color)
    const bgRgb = effectiveBg(el)
    const fgRgb: [number, number, number] = [
      fgRgba[0] * fgRgba[3] + bgRgb[0] * (1 - fgRgba[3]),
      fgRgba[1] * fgRgba[3] + bgRgb[1] * (1 - fgRgba[3]),
      fgRgba[2] * fgRgba[3] + bgRgb[2] * (1 - fgRgba[3]),
    ]
    const l1 = relLum(fgRgb)
    const l2 = relLum(bgRgb)
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    return {
      ratio,
      fg: cs.color,
      bg: `rgb(${Math.round(bgRgb[0])}, ${Math.round(bgRgb[1])}, ${Math.round(bgRgb[2])})`,
    }
  })
}

test.describe('Cross-theme button & badge contrast', () => {
  for (const combo of COMBOS) {
    test(`gallery lightbox buttons meet >= 4.5:1 in ${combo.label}`, async ({ page, pageErrors }) => {
      await mockAdminSession(page)
      await useTheme(page, combo.theme, combo.mode, combo.tint ? { tint: combo.tint } : {})
      if (combo.customTint) {
        await page.addInitScript((ct) => {
          try {
            localStorage.setItem('lecture:reader-custom-tint', JSON.stringify(ct))
          } catch {
            /* ignore */
          }
        }, combo.customTint)
      } else {
        await page.addInitScript(() => {
          try {
            localStorage.removeItem('lecture:reader-custom-tint')
          } catch {
            /* ignore */
          }
        })
      }

      await page.goto('/dashboard#figures:gallery', { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('html[data-hydrated="1"]')
      await page.waitForSelector('.lec-dashboard[data-dashboard-ready="1"]')

      // Verify post-hydration DOM state actually activated the requested theme/mode/tint
      await expect(page.locator('html')).toHaveAttribute('data-lec-theme', combo.theme)
      await expect(page.locator('html')).toHaveClass(combo.mode === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/)
      if (combo.tint) {
        await expect(page.locator('html')).toHaveAttribute('data-lec-tint', combo.tint)
      }
      if (combo.customTint) {
        const inlineBg = await page.evaluate(() => document.documentElement.style.getPropertyValue('--lec-bg').trim())
        expect(inlineBg, `${combo.label} inline --lec-bg`).not.toBe('')
        const expectedScheme = combo.customTint.lightness < 50 ? 'dark' : 'light'
        const scheme = await page.evaluate(() => document.documentElement.style.colorScheme)
        expect(scheme, `${combo.label} inline color-scheme`).toBe(expectedScheme)
      }

      const firstCard = page.locator('[data-gallery-card]').first()
      await expect(firstCard).toBeVisible()
      await firstCard.click()

      const dialog = page.locator('dialog[data-gallery-lightbox]')
      await expect(dialog).toBeVisible()

      const primaryBtn = dialog.locator('.db-gal-lb-foot .db-btn.primary')
      await expect(primaryBtn).toBeVisible()
      const primaryRes = await renderedContrast(primaryBtn)
      expect(
        primaryRes.ratio,
        `${combo.label} primary button (${primaryRes.fg} on ${primaryRes.bg})`,
      ).toBeGreaterThanOrEqual(4.5)

      const closeBtn = dialog.locator('[data-gallery-lb-close]')
      await expect(closeBtn).toBeVisible()
      const closeRes = await renderedContrast(closeBtn)
      expect(
        closeRes.ratio,
        `${combo.label} close button (${closeRes.fg} on ${closeRes.bg})`,
      ).toBeGreaterThanOrEqual(4.5)

      const allBtns = dialog.locator('.db-btn:visible')
      const visibleCount = await allBtns.count()
      expect(visibleCount, `${combo.label} visible lightbox .db-btn count`).toBeGreaterThanOrEqual(2)
      for (let i = 0; i < visibleCount; i += 1) {
        const res = await renderedContrast(allBtns.nth(i))
        expect(
          res.ratio,
          `${combo.label} lightbox button #${i} (${res.fg} on ${res.bg})`,
        ).toBeGreaterThanOrEqual(4.5)
      }

      expect(pageErrors).toEqual([])
    })
  }

  for (const outerTheme of ['datasheet', 'reader'] as const) {
    for (const pageMode of ['light', 'dark'] as const) {
      test(`PageLook .pv-danger-pill meets >= 4.5:1 on paper and dark swatches in ${outerTheme} ${pageMode} page mode`, async ({
        page,
        pageErrors,
      }) => {
        await mockAdminSession(page)
        await useTheme(page, outerTheme, pageMode)

        await page.goto('/dashboard#look:theme', { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('html[data-hydrated="1"]')
        await page.waitForSelector('.lec-dashboard[data-dashboard-ready="1"]')

        await expect(page.locator('html')).toHaveAttribute('data-lec-theme', outerTheme)
        await expect(page.locator('html')).toHaveClass(pageMode === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/)

        const results: Record<'paper' | 'dark', { ratio: number; fg: string; bg: string }> = {
          paper: { ratio: 0, fg: '', bg: '' },
          dark: { ratio: 0, fg: '', bg: '' },
        }
        for (const baseId of ['paper', 'dark'] as const) {
          const swatch = page.locator(`[data-look-bases] [data-base="${baseId}"]`)
          await expect(swatch).toBeVisible()
          await swatch.click()

          const pill = page.locator('[data-look-mini-preview] .pv-danger-pill')
          await expect(pill).toBeVisible()
          const res = await renderedContrast(pill)
          expect(
            res.ratio,
            `PageLook ${outerTheme}/${pageMode} page + ${baseId} swatch .pv-danger-pill (${res.fg} on ${res.bg})`,
          ).toBeGreaterThanOrEqual(4.5)
          results[baseId] = res
        }
        expect(results.paper.bg, `PageLook ${outerTheme}/${pageMode} paper vs dark danger pill bg`).not.toBe(
          results.dark.bg,
        )

        expect(pageErrors).toEqual([])
      })
    }
  }
})

/**
 * tests/e2e/transitions-overlays.spec.ts - E2E coverage for WP-M2 overlay, navigation,
 * concept hover card, settings reduced-motion toggle, and lightbox transitions.
 */
import { test, expect, gotoAndSettle } from './fixtures'
import { useTheme, type ThemeId } from './theme-helpers'

const SKINS: ReadonlyArray<ThemeId> = ['reader', 'datasheet']

test.describe('WP-M2: overlay & navigation transitions', () => {
  test.use({ viewport: { width: 1280, height: 860 } })

  for (const theme of SKINS) {
    test(`course hover menu (${theme}): hover open, leave grace close, zero box-shadow`, async ({
      page,
      pageErrors,
    }) => {
      await useTheme(page, theme, 'light')
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
      await gotoAndSettle(page, '/pln/L02')

      const trigger = page.locator('.cm-trigger')
      await expect(trigger).toBeVisible()

      await trigger.hover()
      const dialog = page.locator('.cm[role="dialog"]')
      await expect(dialog).toBeVisible()

      const shadow = await dialog.evaluate((el) => getComputedStyle(el).boxShadow)
      expect(shadow).toBe('none')

      // Move pointer away; PR #41 160ms grace + <= --lec-dur-fast leave transition should close promptly
      await page.mouse.move(10, 400)
      await expect(dialog).toBeHidden({ timeout: 2_000 })
      expect(pageErrors).toEqual([])
    })

    test(`search modal (${theme}): Ctrl+K enter focus, Esc close restores trigger focus`, async ({
      page,
      pageErrors,
    }) => {
      await useTheme(page, theme, 'light')
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
      await gotoAndSettle(page, '/mea/L03')

      const trigger = page.locator('.lec-search-btn')
      await trigger.focus()
      await page.keyboard.press('ControlOrMeta+k')

      const panel = page.locator('[data-slot="SearchPanel"]')
      await expect(panel).toBeVisible()
      await expect(page.locator('#lec-search-input')).toBeFocused()

      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
      await expect(trigger).toBeFocused()
      expect(pageErrors).toEqual([])
    })
  }

  test('settings panel: reduced-motion draft preview, cancel revert, save persistence, English zero CJK', async ({
    page,
    pageErrors,
  }) => {
    await page.addInitScript(() => {
      try {
        if (sessionStorage.getItem('wp-m2-seeded')) return
        sessionStorage.setItem('wp-m2-seeded', '1')
        localStorage.setItem('vitepress-theme-appearance', 'light')
        localStorage.setItem('lecture:reader-prefs', JSON.stringify({ theme: 'reader' }))
      } catch {
        /* ignore */
      }
    })
    await gotoAndSettle(page, '/mea/L02')

    const btn = page.locator('[data-lec-settings-btn]')
    await btn.click()
    const panel = page.locator('[data-lec-settings-panel]')
    await expect(panel).toBeVisible()

    const rmSwitch = panel.locator('[data-lec-reduced-motion]')
    await expect(rmSwitch).toBeVisible()
    await expect(rmSwitch).not.toBeChecked()
    await expect(page.locator('html')).not.toHaveAttribute('data-lec-motion', 'reduced')

    // 1. Live draft preview applies data-lec-motion="reduced"
    await rmSwitch.click()
    await expect(rmSwitch).toBeChecked()
    await expect(page.locator('html')).toHaveAttribute('data-lec-motion', 'reduced')

    // 2. Closing via Escape reverts uncommitted draft
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveAttribute('data-lec-motion', 'reduced')

    // 3. Re-open, toggle on, and Save -> persists across reload and collapses CSS transition durations
    await btn.click()
    await expect(panel).toBeVisible()
    await panel.locator('[data-lec-reduced-motion]').click()
    await panel.locator('[data-lec-settings-save]').click()
    await expect(panel).toHaveCount(0)
    await expect(page.locator('html')).toHaveAttribute('data-lec-motion', 'reduced')

    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lecture:reader-prefs') || '{}'))
    expect(saved.reducedMotion).toBe(true)

    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.locator('html')).toHaveAttribute('data-lec-motion', 'reduced')

    const durSec = await page.locator('.rs-nav-btn').evaluate((el) => {
      const raw = getComputedStyle(el).transitionDuration.split(',')[0]?.trim() ?? '0s'
      return raw.endsWith('ms') ? parseFloat(raw) / 1000 : parseFloat(raw)
    })
    expect(durSec).toBeLessThanOrEqual(0.001)

    // 4. English settings panel must contain zero CJK characters (excluding language switcher labels)
    await gotoAndSettle(page, '/en/log/L01')
    await page.locator('[data-lec-settings-btn]').click()
    await expect(page.locator('.rs-panel')).toBeVisible()
    const enText = await page.locator('.rs-panel').evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement
      for (const b of clone.querySelectorAll('[data-lec-lang-opt]')) b.remove()
      return clone.textContent ?? ''
    })
    expect(enText).not.toMatch(/[\u4e00-\u9fff]/)
    expect(pageErrors).toEqual([])
  })

  test('concept hover card: smooth open via data-state="open", pointer bridge, clean hidden close', async ({
    page,
    pageErrors,
  }) => {
    await useTheme(page, 'reader', 'light')
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
    await page.route('**/concepts-hover.json', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          v: 1,
          tier: 'public',
          items: {
            'demo-term': {
              term: 'Demo Term',
              english: 'Demo Term',
              summary: 'Synthetic hover summary for transition verification.',
            },
          },
        }),
      }),
    )
    await gotoAndSettle(page, '/mea/L02')

    // Inject a synthetic .lec-term inside a visible .vp-doc paragraph to exercise conceptsFeature deterministically
    await page.evaluate(() => {
      const p = Array.from(document.querySelectorAll<HTMLElement>('.vp-doc p')).find(
        (el) => el.getClientRects().length > 0 && el.getBoundingClientRect().height > 0,
      )
      if (!p) return
      const a = document.createElement('a')
      a.className = 'lec-term'
      a.dataset.concept = 'demo-term'
      a.href = '/concepts/demo-term'
      a.textContent = 'Demo Term'
      p.prepend(a)
    })

    const term = page.locator('a.lec-term[data-concept="demo-term"]')
    await term.scrollIntoViewIfNeeded()
    await term.hover()

    const card = page.locator('.lec-tcard[role="tooltip"]')
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute('data-state', 'open')

    // Pointer bridge onto card keeps it open
    await card.hover()
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute('data-state', 'open')

    // Leaving card hides it cleanly after grace + exit transition
    await page.mouse.move(10, 10)
    await expect(card).toBeHidden({ timeout: 2_000 })
    expect(pageErrors).toEqual([])
  })

  test('unified PhotoSwipe lightbox: fade open/close preserves PR #39 chart-modal-open and scrollbar cleanup', async ({
    page,
    pageErrors,
  }) => {
    await useTheme(page, 'reader', 'light')
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
    await gotoAndSettle(page, '/mea/L05')

    const thumbMedia = page.locator('figure.lec-fig .lec-fig-media').first()
    await thumbMedia.scrollIntoViewIfNeeded()
    await thumbMedia.click()

    const viewer = page.locator('.pswp.chart-modal')
    await expect(viewer).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/chart-modal-open/)

    // Immediate Escape during opening fade must still close cleanly once opening settles
    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveClass(/chart-modal-open/)
    await expect(thumbMedia).toBeFocused()

    // Verify PhotoSwipe's document focusin trap was cleaned up (focusing an outside control stays there)
    const outsideControl = page.locator('.lec-search-btn')
    await outsideControl.focus()
    await expect(outsideControl).toBeFocused()

    // Re-open, let opening fade settle, then close cleanly with scroll lock released on destroy
    await thumbMedia.click()
    await expect(viewer).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/chart-modal-open/)
    await page.waitForTimeout(350)

    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveClass(/chart-modal-open/)

    const bodyOverflow = await page.evaluate(() => document.body.style.overflow)
    expect(bodyOverflow).not.toBe('hidden')
    expect(pageErrors).toEqual([])
  })

  test('M2 regression: rapid lightbox close + immediate reopen preserves chart-modal-open and cleans up on final close', async ({
    page,
    pageErrors,
  }) => {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
    await page.addInitScript(() => {
      try {
        localStorage.setItem('vitepress-theme-appearance', 'light')
        localStorage.setItem('lecture:reader-prefs', JSON.stringify({ theme: 'reader' }))
      } catch {
        /* ignore */
      }
    })
    await gotoAndSettle(page, '/mea/L05')

    const thumbMedia = page.locator('figure.lec-fig .lec-fig-media').first()
    await thumbMedia.scrollIntoViewIfNeeded()
    await thumbMedia.click()

    const viewer = page.locator('.pswp.chart-modal')
    await expect(viewer).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/chart-modal-open/)
    await page.waitForTimeout(350)

    // Trigger Escape (starts async fade hide) and immediately reopen before fade completes
    await page.keyboard.press('Escape')
    await thumbMedia.evaluate((el) => (el as HTMLElement).click())

    await expect(viewer).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/chart-modal-open/)

    // Wait past the previous viewer's hideAnimationDuration (~150ms) to confirm no delayed cleanup strips the lock
    await page.waitForTimeout(260)
    await expect(viewer).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/chart-modal-open/)

    // Final close must remove viewer, chart-modal-open, and restore body overflow cleanly
    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveClass(/chart-modal-open/)
    const bodyOverflow = await page.evaluate(() => document.body.style.overflow)
    expect(bodyOverflow).not.toBe('hidden')
    expect(pageErrors).toEqual([])
  })

  test('M4 regression: settings Restore defaults resets Reduced Motion switch and removes data-lec-motion', async ({
    page,
    pageErrors,
  }) => {
    await page.addInitScript(() => {
      try {
        if (sessionStorage.getItem('wp-m2-m4-seeded')) return
        sessionStorage.setItem('wp-m2-m4-seeded', '1')
        localStorage.setItem('vitepress-theme-appearance', 'light')
        localStorage.setItem('lecture:reader-prefs', JSON.stringify({ theme: 'reader', reducedMotion: true }))
      } catch {
        /* ignore */
      }
    })
    await gotoAndSettle(page, '/mea/L02')
    await expect(page.locator('html')).toHaveAttribute('data-lec-motion', 'reduced')

    await page.locator('[data-lec-settings-btn]').click()
    const panel = page.locator('[data-lec-settings-panel]')
    await expect(panel).toBeVisible()
    const rmSwitch = panel.locator('[data-lec-reduced-motion]')
    await expect(rmSwitch).toBeChecked()

    await panel.locator('[data-lec-settings-restore]').click()
    await expect(rmSwitch).not.toBeChecked()
    await expect(page.locator('html')).not.toHaveAttribute('data-lec-motion', 'reduced')

    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lecture:reader-prefs') || '{}'))
    expect(saved.reducedMotion).toBeUndefined()
    expect(pageErrors).toEqual([])
  })

  test('L5/M1/M2 regression: rapid Ctrl+K -> Esc -> Ctrl+K keeps input focus, marks leaving backdrop inert, and restores trigger focus on final Esc', async ({
    page,
    pageErrors,
  }) => {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
    await page.addInitScript(() => {
      try {
        localStorage.setItem('vitepress-theme-appearance', 'light')
        localStorage.setItem('lecture:reader-prefs', JSON.stringify({ theme: 'reader' }))
      } catch {
        /* ignore */
      }
    })
    await gotoAndSettle(page, '/mea/L03')

    const trigger = page.locator('.lec-search-btn')
    await trigger.focus()
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.locator('#lec-search-input')).toBeFocused()

    // Rapid close + immediate reopen during <Transition name="lec-modal"> leave
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+k')

    await expect(page.locator('[data-slot="SearchPanel"]')).toBeVisible()
    await expect(page.locator('#lec-search-input')).toBeFocused()
    await page.waitForTimeout(180)
    await expect(page.locator('#lec-search-input')).toBeFocused()

    // Final Escape must set inert on the leaving backdrop and restore focus to .lec-search-btn (never a detached node)
    await page.keyboard.press('Escape')
    const leavingInert = await page.evaluate(() => {
      const bd = document.querySelector('.lec-search-backdrop')
      return bd ? bd.hasAttribute('inert') : true
    })
    expect(leavingInert).toBe(true)
    await expect(page.locator('[data-slot="SearchPanel"]')).toHaveCount(0)
    await expect(trigger).toBeFocused()

    // Cold Ctrl+K when document.body is active followed by Escape must also restore focus to .lec-search-btn
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.locator('#lec-search-input')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-slot="SearchPanel"]')).toHaveCount(0)
    await expect(trigger).toBeFocused()
    expect(pageErrors).toEqual([])
  })
})

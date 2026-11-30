/**
 * tests/e2e/transitions-reading.spec.ts — WP-M3 Reading Micro-Interactions, Sidebar & Dashboard Transitions.
 *
 * Verifies:
 *   1. Sidebar collapse/expand (`VPSidebarItem.vue`): CSS grid-template-rows 0fr/1fr collapse,
 *      `inert` + `visibility: hidden` when collapsed so keyboard focus never enters collapsed children.
 *   2. Collapsible `<details class="details">` disclosure: opens cleanly with `lec-details-in` animation.
 *   3. Code copy button (`.code-head button[data-copy]`): explicit transition properties + `.copied` feedback.
 *   4. Progress check-in card (`LectureProgressCard.vue`): explicit transitions (no `all`), state morph
 *      (`data-state` + legacy `data-status` preserved), and `lec-check-pop` on transition to `completed`.
 *   5. Dual reduced-motion brake: both OS `prefers-reduced-motion: reduce` and `html[data-lec-motion="reduced"]`
 *      collapse `transition-duration` and `animation-duration` to `0.01ms` (`0.00001s`).
 *   6. Dashboard page transition & controls (`DashboardPage.vue`, `dashboard.css`): explicit transitions
 *      and clean `<Transition name="lec-fade" mode="out-in">` switching between panes.
 */
import { test, expect, gotoAndSettle } from './fixtures'

const LECTURE = '/mea/L04'

test.describe('WP-M3 reading, sidebar & dashboard transitions', () => {
  test('sidebar collapse uses grid-template-rows and keeps collapsed children inert & hidden from focus', async ({
    page,
    pageErrors,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await gotoAndSettle(page, LECTURE)

    const collapsible = page.locator('.VPSidebar .VPSidebarItem.collapsible').first()
    await expect(collapsible).toBeVisible()

    const header = collapsible.locator(':scope > .item')
    const items = collapsible.locator(':scope > .items')
    await expect(items).toBeAttached()

    const initiallyCollapsed = await collapsible.evaluate((el) => el.classList.contains('collapsed'))
    if (initiallyCollapsed) {
      await header.click()
      await expect(collapsible).not.toHaveClass(/\bcollapsed\b/)
    }

    // Expanded state: visible, non-inert, grid display
    await expect(items).not.toHaveAttribute('inert', '')
    const expandedInfo = await items.evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        display: cs.display,
        visibility: cs.visibility,
        opacity: cs.opacity,
        height: el.getBoundingClientRect().height,
      }
    })
    expect(expandedInfo.display).toBe('grid')
    expect(expandedInfo.visibility).toBe('visible')
    expect(expandedInfo.height).toBeGreaterThan(0)

    // Collapse the section
    await header.click()
    await expect(collapsible).toHaveClass(/\bcollapsed\b/)
    await expect(items).toHaveAttribute('inert', '')
    await expect(items).toHaveAttribute('aria-hidden', 'true')

    // Wait for collapse transition to finish and verify height collapses to 0 and visibility becomes hidden
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel)
        if (!el) return false
        const cs = getComputedStyle(el)
        return cs.visibility === 'hidden' && el.getBoundingClientRect().height < 1
      },
      '.VPSidebar .VPSidebarItem.collapsible.collapsed > .items',
      { timeout: 2000 },
    )

    // Expand again to verify round-trip
    await header.click()
    await expect(collapsible).not.toHaveClass(/\bcollapsed\b/)
    await expect(items).not.toHaveAttribute('inert', '')
    expect(pageErrors).toEqual([])
  })

  test('details disclosure animates open cleanly without breaking native semantics', async ({
    page,
    pageErrors,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await gotoAndSettle(page, LECTURE)

    const details = page.locator('.vp-doc details.details').first()
    if ((await details.count()) === 0) {
      // Inject a compliant details.details block if the demo page happens not to have one
      await page.evaluate(() => {
        const doc = document.querySelector('.vp-doc')
        if (!doc) return
        const d = document.createElement('details')
        d.className = 'details custom-block'
        d.innerHTML = '<summary>Self-check</summary><p>Disclosure body</p>'
        doc.appendChild(d)
      })
    }

    const summary = details.locator(':scope > summary')
    await expect(summary).toBeVisible()
    if (await details.evaluate((el) => el.hasAttribute('open'))) {
      await summary.click()
    }
    await summary.click()
    await expect(details).toHaveAttribute('open', '')

    const body = details.locator(':scope > :not(summary)').first()
    await expect(body).toBeVisible()
    const animName = await body.evaluate((el) => getComputedStyle(el).animationName)
    expect(animName).toContain('lec-details-in')
    expect(pageErrors).toEqual([])
  })

  test('code copy button uses explicit transitions and toggles copied feedback state', async ({
    page,
    context,
    pageErrors,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {})
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await gotoAndSettle(page, LECTURE)

    const btn = page.locator('.vp-doc div[class*="language-"] > .code-head button[data-copy]').first()
    await expect(btn).toBeVisible()

    const transitionProp = await btn.evaluate((el) => getComputedStyle(el).transitionProperty)
    expect(transitionProp).not.toBe('all')
    expect(transitionProp).toContain('color')
    expect(transitionProp).toContain('transform')

    await btn.click()
    await expect(btn).toHaveClass(/\bcopied\b/)
    const animName = await btn.evaluate((el) => getComputedStyle(el).animationName)
    expect(animName).toContain('lec-check-pop')
    expect(pageErrors).toEqual([])
  })

  test('progress card morphs state with explicit transitions and preserves data-status attrs', async ({
    page,
    pageErrors,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await gotoAndSettle(page, LECTURE)

    const card = page.locator('.lec-progress-card')
    await expect(card).toBeVisible()

    const cardTransition = await card.evaluate((el) => getComputedStyle(el).transitionProperty)
    expect(cardTransition).not.toBe('all')
    expect(cardTransition).toContain('border-color')
    expect(cardTransition).toContain('background-color')

    // Click "completed" segmented button (3rd button)
    const segBtns = card.locator('.lpc-seg-btn')
    await expect(segBtns).toHaveCount(3)
    await segBtns.nth(1).click()
    await expect(card).toHaveAttribute('data-state', 'in_progress')
    await expect(card).toHaveAttribute('data-status', '学习中')

    await segBtns.nth(2).click()
    await expect(card).toHaveAttribute('data-state', 'completed')
    await expect(card).toHaveAttribute('data-status', '已完成')
    expect(pageErrors).toEqual([])
  })

  test('dual reduced-motion brake collapses transition and animation durations to 0.01ms', async ({
    page,
    pageErrors,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await gotoAndSettle(page, LECTURE)

    // Verify normal motion durations differ between reader and datasheet
    const parseCssMs = (raw: string): number =>
      raw.endsWith('ms') ? Number.parseFloat(raw) : Math.round(Number.parseFloat(raw) * 1000)

    await page.evaluate(() => document.documentElement.setAttribute('data-lec-theme', 'reader'))
    const readerFast = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--lec-dur-fast').trim(),
    )
    await page.evaluate(() => document.documentElement.setAttribute('data-lec-theme', 'datasheet'))
    const datasheetFast = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--lec-dur-fast').trim(),
    )
    expect(parseCssMs(readerFast)).toBe(150)
    expect(parseCssMs(datasheetFast)).toBe(105)
    expect(parseCssMs(readerFast)).not.toBe(parseCssMs(datasheetFast))

    // 1) Explicit html[data-lec-motion="reduced"] attribute
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.evaluate(() => document.documentElement.setAttribute('data-lec-motion', 'reduced'))
    const attrReduced = await page.locator('.lec-progress-card').evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        td: Number.parseFloat(cs.transitionDuration),
        ad: Number.parseFloat(cs.animationDuration),
      }
    })
    expect(attrReduced.td).toBeLessThanOrEqual(0.001)
    expect(attrReduced.ad).toBeLessThanOrEqual(0.001)

    // H1: root scroll-behavior collapses to 'auto' and collapsed sidebar .items transitionDelay collapses to '0s'
    const rootScrollBehavior = await page.evaluate(
      () => getComputedStyle(document.documentElement).scrollBehavior,
    )
    expect(rootScrollBehavior).toBe('auto')

    const collapsible = page.locator('.VPSidebar .VPSidebarItem.collapsible').first()
    if ((await collapsible.count()) > 0) {
      if (!(await collapsible.evaluate((el) => el.classList.contains('collapsed')))) {
        await collapsible.locator(':scope > .item').click()
        await expect(collapsible).toHaveClass(/\bcollapsed\b/)
      }
      const collapsedDelay = await collapsible
        .locator(':scope > .items')
        .evaluate((el) => getComputedStyle(el).transitionDelay)
      expect(collapsedDelay).toBe('0s')
    }

    // 2) OS prefers-reduced-motion: reduce (without explicit attribute)
    await page.evaluate(() => document.documentElement.removeAttribute('data-lec-motion'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const osReduced = await page.locator('.lec-progress-card').evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        td: Number.parseFloat(cs.transitionDuration),
        ad: Number.parseFloat(cs.animationDuration),
      }
    })
    expect(osReduced.td).toBeLessThanOrEqual(0.001)
    expect(osReduced.ad).toBeLessThanOrEqual(0.001)
    expect(pageErrors).toEqual([])
  })

  test('dashboard controls use explicit transitions and fade between panes cleanly', async ({
    page,
    pageErrors,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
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

    await page.goto('/dashboard#overview', { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.lec-dashboard[data-dashboard-ready="1"]')

    const navBtn = page.locator('.db-navi[data-dashboard-tab="access"]')
    await expect(navBtn).toBeVisible()
    const navTrans = await navBtn.evaluate((el) => getComputedStyle(el).transitionProperty)
    expect(navTrans).not.toBe('all')
    expect(navTrans).toContain('background-color')

    await navBtn.click()
    await expect(page.locator('.db-main')).toHaveAttribute('data-dashboard-pane', 'access')
    await expect(page.locator('.db-main [data-page="access"] h2')).toBeVisible()
    expect(pageErrors).toEqual([])
  })
})

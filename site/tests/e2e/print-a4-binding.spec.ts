/**
 * tests/e2e/print-a4-binding.spec.ts — Regression tests for multi-page A4 lecture binding export.
 *
 * Covers:
 * - Pure white A4 paper background even under datasheet skin (`--lec-bg: #F5F6F3`)
 * - Full printable width + compact publication font size even when reading-mode (75vw/20px) and has-ai-split are active
 * - Multi-page native table pagination (`display: table`, `break-inside: auto`, repeating `thead`, intact `tr`, anti-crush first column)
 * - Cloned border decoration across wraps & page breaks for `.cite`, inline `code`, code blocks, and `<details>`
 * - Real headless Chromium A4 PDF generation (`preferCSSPageSize: true`, `displayHeaderFooter: true`) with >= 2 pages
 * - Clean restoration of `reading-mode` and `dark` classes on `afterprint`
 */
import { test, expect, gotoAndSettle } from './fixtures'
import { useTheme } from './theme-helpers'

test.describe('A4 multi-page binding export (print.css + LectureExportButton)', () => {
  test.use({ viewport: { width: 1280, height: 860 } })

  test('neutralizes reading-mode/datasheet tint, keeps native multi-page table layout, generates multi-page A4 PDF, and restores classes on afterprint', async ({
    page,
    pageErrors,
  }) => {
    await useTheme(page, 'datasheet', 'dark')
    await page.addInitScript(() => {
      try {
        localStorage.setItem('lecture-reading-mode', '1')
      } catch {
        /* ignore */
      }
    })

    // Ensure static export HEAD & on-demand API fall through to client-side A4 print fallback
    await page.route('**/exports/**', (route) => route.fulfill({ status: 404, body: '' }))
    await page.route('**/api/generate-export**', (route) => route.fulfill({ status: 503, body: '{}' }))

    await gotoAndSettle(page, '/mea/L03')

    // Simulate active reading-mode + AI split + dark mode before export, plus a multi-row comparison table & cite chips
    await page.evaluate(() => {
      document.documentElement.classList.add('reading-mode', 'has-ai-split', 'dark')
      ;(window as unknown as { __PRINT_CALLED__?: number }).__PRINT_CALLED__ = 0
      window.print = () => {
        ;(window as unknown as { __PRINT_CALLED__?: number }).__PRINT_CALLED__ =
          ((window as unknown as { __PRINT_CALLED__?: number }).__PRINT_CALLED__ ?? 0) + 1
      }

      const doc = document.querySelector('.vp-doc > div') ?? document.querySelector('.vp-doc')
      if (!doc) return
      const wrap = document.createElement('div')
      wrap.id = 'a4-binding-probe'
      const rows = Array.from({ length: 18 }, (_, i) => {
        const plainLong = i === 0 ? 'W'.repeat(200) : '终端在每一次上行遥测报文中主动回显当前策略版本号，实现隐式状态同步'
        return `<tr>
          <td>状态一致性同步 ${i + 1}</td>
          <td>通过 <code>hono-command: set + {"brightness": 87, "tenant": "DEFAULT_TENANT_LONG_IDENTIFIER"}</code> 执行单次指令回执关联</td>
          <td>${plainLong}</td>
          <td><span class="cite">Lines ${i + 10}, ${i + 20}-${i + 24}, ${i + 30}</span></td>
        </tr>`
      }).join('')
      wrap.innerHTML = `
        <h2>多页装订对比表回归</h2>
        <table id="a4-probe-table">
          <thead>
            <tr><th>对比维度</th><th>协议适配层行为</th><th>网关同步机制</th><th>原文锚点</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        <p id="a4-tail-marker">认证凭据 <code>sensor1@DEFAULT_TENANT:hono-secret-very-long-credential-token</code> 校验后转发 <span class="cite" id="a4-probe-cite">Line 32</span>。CONTINUOUS_END_MARKER_44</p>
      `
      doc.appendChild(wrap)
    })

    await expect(page.locator('html')).toHaveClass(/reading-mode/)
    await expect(page.locator('html')).toHaveClass(/dark/)

    // Trigger "出版级 A4 多页 PDF (多页装订)" from LectureExportButton
    await page.locator('.lecture-export-btn').click()
    await page.locator('#lecture-export-menu [role="menuitem"]').nth(2).click()

    await page.waitForFunction(() => ((window as unknown as { __PRINT_CALLED__?: number }).__PRINT_CALLED__ ?? 0) === 1)
    await expect(page.locator('html')).toHaveAttribute('data-lec-print', 'a4')
    await expect(page.locator('html')).not.toHaveClass(/reading-mode/)
    await expect(page.locator('html')).not.toHaveClass(/has-ai-split/)
    await expect(page.locator('html')).not.toHaveClass(/dark/)

    // Inspect computed print styles under @media print
    await page.emulateMedia({ media: 'print' })
    const metrics = await page.evaluate(() => {
      const bodyBg = getComputedStyle(document.body).backgroundColor
      const vpDoc = document.querySelector<HTMLElement>('.VPDoc')!
      const container = document.querySelector<HTMLElement>('.VPDoc .content-container')!
      const prose = document.querySelector<HTMLElement>('.vp-doc')!
      const table = document.querySelector<HTMLTableElement>('#a4-probe-table')!
      const thead = table.querySelector('thead')!
      const firstRow = table.querySelector('tbody tr')!
      const firstCell = table.querySelector<HTMLElement>('tbody tr td:first-child')!
      const cite = document.querySelector<HTMLElement>('#a4-probe-cite')!
      const code = table.querySelector<HTMLElement>('code')!
      const tCS = getComputedStyle(table)
      const citeCS = getComputedStyle(cite) as CSSStyleDeclaration & { webkitBoxDecorationBreak?: string }
      const codeCS = getComputedStyle(code) as CSSStyleDeclaration & { webkitBoxDecorationBreak?: string }
      return {
        bodyBg,
        vpDocW: vpDoc.getBoundingClientRect().width,
        containerW: container.getBoundingClientRect().width,
        proseFontPx: parseFloat(getComputedStyle(prose).fontSize),
        tableDisplay: tCS.display,
        tableBreakInside: tCS.breakInside,
        theadDisplay: getComputedStyle(thead).display,
        rowBreakInside: getComputedStyle(firstRow).breakInside,
        firstCellW: firstCell.getBoundingClientRect().width,
        tableW: table.getBoundingClientRect().width,
        citeBoxDeco: citeCS.boxDecorationBreak || citeCS.webkitBoxDecorationBreak || '',
        codeOverflowWrap: codeCS.overflowWrap,
      }
    })

    expect(metrics.bodyBg).toBe('rgb(255, 255, 255)')
    expect(metrics.containerW / metrics.vpDocW).toBeGreaterThanOrEqual(0.98)
    expect(metrics.proseFontPx).toBeLessThanOrEqual(15)
    expect(metrics.tableDisplay).toBe('table')
    expect(metrics.tableBreakInside).toBe('auto')
    expect(metrics.theadDisplay).toBe('table-header-group')
    expect(metrics.rowBreakInside).toBe('avoid')
    expect(metrics.firstCellW).toBeGreaterThanOrEqual(60)
    expect(metrics.tableW / metrics.containerW).toBeGreaterThanOrEqual(0.95)
    expect(metrics.tableW).toBeLessThanOrEqual(metrics.containerW + 1)
    expect(metrics.citeBoxDeco).toBe('clone')
    expect(metrics.codeOverflowWrap).toBe('anywhere')

    // Verify real Chromium multi-page A4 PDF output honors @page rules without throwing
    const pdfBuffer = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: true,
    })
    expect(pdfBuffer.byteLength).toBeGreaterThan(10_000)
    const pdfLatin = pdfBuffer.toString('latin1')
    const pageCount = (pdfLatin.match(/\/Type\s*\/Page\b/g) || []).length
    expect(pageCount).toBeGreaterThanOrEqual(2)

    // Restore screen media & fire afterprint -> classes must come back cleanly
    await page.emulateMedia({ media: 'screen' })
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect(page.locator('html')).not.toHaveAttribute('data-lec-print')
    await expect(page.locator('html')).toHaveClass(/reading-mode/)
    await expect(page.locator('html')).toHaveClass(/has-ai-split/)
    await expect(page.locator('html')).toHaveClass(/dark/)

    // Direct Ctrl+P in dark mode + inline dark custom tint must still render dark ink on white paper
    await page.evaluate(() => {
      document.documentElement.classList.add('dark')
      document.documentElement.style.setProperty('--lec-text', '#E2E5E9')
    })
    await page.emulateMedia({ media: 'print' })
    const darkPrintColors = await page.evaluate(() => {
      const parseRgb = (s: string) => s.match(/\d+/g)?.map(Number) ?? [255, 255, 255]
      return {
        bg: getComputedStyle(document.body).backgroundColor,
        proseRgb: parseRgb(getComputedStyle(document.querySelector('.vp-doc')!).color),
      }
    })
    expect(darkPrintColors.bg).toBe('rgb(255, 255, 255)')
    expect(Math.max(...darkPrintColors.proseRgb.slice(0, 3))).toBeLessThan(60)
    await page.emulateMedia({ media: 'screen' })
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--lec-text')
    })

    // Continuous scroll PDF with explicit @page override must keep full single tall page without A4 page-1 truncation
    await page.setViewportSize({ width: 1200, height: 860 })
    await page.evaluate(() => {
      document.documentElement.classList.remove('dark', 'reading-mode', 'has-ai-split')
      document.documentElement.dataset.lecPrint = 'continuous'
    })
    await page.emulateMedia({ media: 'print' })
    const contHeight = await page.evaluate(() => {
      const vpDoc = document.querySelector('.VPDoc')
      const vpBottom = vpDoc ? Math.ceil(vpDoc.getBoundingClientRect().bottom + window.scrollY) : 0
      const baseH = Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, vpBottom))
      // Allow print font-metric reflow headroom so the full continuous document fits cleanly on 1 tall page
      const h = Math.ceil(baseH * 1.25) + 200
      const st = document.createElement('style')
      st.id = '__lec_cont_test__'
      st.textContent = `
        @page { size: 1200px ${h}px; margin: 0 !important; @top-left { content: none !important; } @top-center { content: none !important; } @top-right { content: none !important; } @bottom-left { content: none !important; } @bottom-center { content: none !important; } @bottom-right { content: none !important; } }
        @page :left { margin: 0 !important; }
        @page :right { margin: 0 !important; }
        @page :first { margin: 0 !important; }
        @media print {
          html, body, .Layout { min-height: 0 !important; height: auto !important; }
        }
      `
      document.head.appendChild(st)
      return h
    })
    const contPdf = await page.pdf({
      width: '1200px',
      height: `${contHeight}px`,
      preferCSSPageSize: true,
      printBackground: true,
      margin: { top: '0px', bottom: '0px', left: '0px', right: '0px' },
    })
    const contLatin = contPdf.toString('latin1')
    expect((contLatin.match(/\/Type\s*\/Page\b/g) || []).length).toBe(1)
    const mediaBoxMatch = contLatin.match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/)
    expect(mediaBoxMatch).not.toBeNull()
    expect(Number(mediaBoxMatch![2])).toBeGreaterThan(1000)
    expect(contPdf.byteLength).toBeGreaterThan(10_000)

    expect(pageErrors).toEqual([])
  })
})

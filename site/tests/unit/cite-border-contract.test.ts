/**
 * Guard: `.vp-doc .cite` renders a full 4-sided bordered badge in `styles/base.css` (spec §09), and `.portal-card`
 * renders a full 4-sided card border in `custom.css`. Neither may have its bottom border stripped by legacy global link
 * reset rules (`border-bottom: none !important`, `border: none`, `border: 0`, etc.), and `.vp-doc a:where(...)` must
 * exclude both `:not(.cite)` and `:not(.portal-card)`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const themeRoot = path.resolve(__dirname, '../../docs/.vitepress/theme')

const STRIPS_BOTTOM_BORDER =
  /^(?:border(?:-bottom)?\s*:\s*(?:none|0(?:px|em|rem)?)|border-bottom-style\s*:\s*(?:none|hidden)|border-bottom-width\s*:\s*0(?:px|em|rem)?)(?:\s*!important)?$/i

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function splitTopLevelSelectors(raw: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of raw) {
    if (ch === '(') depth++
    else if (ch === ')' && depth > 0) depth--
    if (ch === ',' && depth === 0) {
      const s = cur.trim().replace(/\s+/g, ' ')
      if (s) out.push(s)
      cur = ''
      continue
    }
    cur += ch
  }
  const tail = cur.trim().replace(/\s+/g, ' ')
  if (tail) out.push(tail)
  return out
}

function extractLeafRules(css: string): Array<{ selectors: string[]; body: string }> {
  const stripped = stripCssComments(css)
  const rules: Array<{ selectors: string[]; body: string }> = []
  const re = /([^{}]+)\{([^{}]+)\}/g
  for (const m of stripped.matchAll(re)) {
    const rawSel = (m[1] ?? '').trim()
    const body = m[2] ?? ''
    if (!rawSel || rawSel.startsWith('@')) continue
    rules.push({ selectors: splitTopLevelSelectors(rawSel), body })
  }
  return rules
}

describe('cite and portal-card 4-sided border contract', () => {
  it('defines 4-sided borders on .vp-doc .cite in styles/base.css and .portal-card in custom.css', () => {
    const baseRules = extractLeafRules(fs.readFileSync(path.join(themeRoot, 'styles/base.css'), 'utf8'))
    const citeRule = baseRules.find((r) => r.selectors.includes('.vp-doc .cite'))
    expect(citeRule).toBeDefined()
    expect(citeRule!.body).toMatch(/\bborder\s*:[^;]*--lec-line-hair[^;]*--lec-accent/)

    const customRules = extractLeafRules(fs.readFileSync(path.join(themeRoot, 'custom.css'), 'utf8'))
    const portalRule = customRules.find((r) => r.selectors.includes('.portal-card'))
    expect(portalRule).toBeDefined()
    expect(portalRule!.body).toMatch(/\bborder\s*:[^;]*solid/)
  })

  it('never strips border-bottom on .cite or .portal-card in custom.css', () => {
    const customCss = fs.readFileSync(path.join(themeRoot, 'custom.css'), 'utf8')
    const rules = extractLeafRules(customCss)

    const borderStrippingRules = rules.filter((r) =>
      r.body
        .split(';')
        .map((d) => d.trim())
        .some((d) => STRIPS_BOTTOM_BORDER.test(d)),
    )
    for (const rule of borderStrippingRules) {
      for (const sel of rule.selectors) {
        expect(sel, `selector "${sel}" must not strip .cite border-bottom`).not.toMatch(
          /(?:^|[\s>+~])(?:a|span)?\.cite(?=$|[\s.:[#>+~])/,
        )
        expect(sel, `selector "${sel}" must not strip standalone .portal-card border-bottom`).not.toMatch(
          /\.portal-card(?=$|:)/,
        )
        if (/\.portal-card-grid\s+a\b/.test(sel)) {
          expect(sel, `selector "${sel}" must exclude :not(.portal-card)`).toContain(':not(.portal-card)')
        }
      }
    }

    const globalLinkRules = rules.filter((r) =>
      r.selectors.some((s) => /^\.vp-doc\s+a:where\(.+\)(?::hover)?$/.test(s)),
    )
    expect(globalLinkRules.length).toBeGreaterThanOrEqual(2)
    for (const rule of globalLinkRules) {
      for (const sel of rule.selectors) {
        expect(sel).toContain(':not(.lec-term)')
        expect(sel).toContain(':not(.cite)')
        expect(sel).toContain(':not(.portal-card)')
      }
    }
  })
})

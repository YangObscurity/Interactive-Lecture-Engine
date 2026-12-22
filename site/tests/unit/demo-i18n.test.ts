import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { GROUPS } from '../../../templates/demo-content/groups.ts'
import { DEMO_CONTENT_DIR } from './demo-content'
import { compareTranslationCharts } from '../../scripts/content/contract.mts'

const lectureRoot = path.join(DEMO_CONTENT_DIR, 'lectures')
const figures = (source: string) => [...source.matchAll(/<LectureFigure\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1]).sort()
const targets = (source: string) => [...source.matchAll(/\]\((?:concept|fig):([^\s)]+)\)/g)].map((match) => match[1]).sort()

describe('the bundled bilingual demo', () => {
  it('pairs every real lecture with an English body and preserves its chart, figure and concept references', () => {
    let total = 0
    for (const group of GROUPS) {
      const originalDir = path.join(lectureRoot, group.dir)
      const englishDir = path.join(lectureRoot, 'en', group.dir)
      const originals = fs.readdirSync(originalDir).filter((file) => /^L\d+\.md$/.test(file)).sort()
      expect(fs.existsSync(englishDir), `${group.dir}: English folder`).toBe(true)
      expect(fs.readdirSync(englishDir).filter((file) => /^L\d+\.md$/.test(file)).sort()).toEqual(originals)
      for (const file of originals) {
        total++
        const original = fs.readFileSync(path.join(originalDir, file), 'utf8')
        const english = fs.readFileSync(path.join(englishDir, file), 'utf8')
        const label = `en/${group.dir}/${file}`
        expect(english, label).toMatch(/^title: "Lecture \d+ · /m)
        expect(english, label).not.toMatch(/[㐀-鿿]/)
        expect((english.match(/^## /gm) ?? []).length, `${label}: sections`).toBe((original.match(/^## /gm) ?? []).length)
        expect(compareTranslationCharts(original, english, label), label).toEqual([])
        expect(figures(english), `${label}: figures`).toEqual(figures(original))
        expect(targets(english), `${label}: cross-references`).toEqual(targets(original))
        expect((english.match(/^::: details Answer\s*$/gm) ?? []).length, `${label}: answers`).toBe((original.match(/^::: details 答案\s*$/gm) ?? []).length)
      }
      expect(group.i18n.en.title, group.dir).not.toMatch(/[㐀-鿿]/)
      expect(group.i18n.en.tags.length, `${group.dir}: localized tags`).toBe(group.tags.length)
    }
    expect(total).toBe(46)
    expect(GROUPS).toHaveLength(9)
  })
})

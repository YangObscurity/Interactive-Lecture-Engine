/**
 * i18n/lectures.mts - Node-only loader for optional `lectures-i18n.json`.
 *
 * Schema: `{ "/g01/L01": { "en": { "title": "Lecture 1 · ..." } }, ... }`
 * Used at build time by `curriculum/node.mts`, `config.v2.mts`, and `concepts/node.mts`
 * so untranslated lectures can display localized titles while keeping their root-language link
 * and untranslated badge.
 */
import fs from 'node:fs'
import type { I18nLectureMeta } from './data.ts'
import type { LangCode } from './langs.ts'

export type LecturesI18nFile = Record<string, Partial<Record<LangCode, { title?: string }>>>

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Read `lectures-i18n.json`; returns `{}` when missing or unreadable. */
export function readLecturesI18nFile(file: string | undefined): LecturesI18nFile {
  if (!file) return {}
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRec(raw)) return {}
    const out: LecturesI18nFile = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!isRec(v)) continue
      const entry: Partial<Record<LangCode, { title?: string }>> = {}
      for (const [lang, loc] of Object.entries(v)) {
        if (!isRec(loc)) continue
        if (typeof loc.title === 'string' && loc.title.trim() !== '') {
          entry[lang as LangCode] = { title: loc.title.trim() }
        }
      }
      if (Object.keys(entry).length > 0) out[k] = entry
    }
    return out
  } catch {
    return {}
  }
}

/** Extract `{ [rootPath]: { title } }` for `lang` from parsed `lectures-i18n.json` data. */
export function lectureMetaForLang(data: LecturesI18nFile, lang: LangCode): I18nLectureMeta {
  const out: I18nLectureMeta = {}
  for (const [rootPath, entry] of Object.entries(data)) {
    const title = entry?.[lang]?.title?.trim()
    if (title) out[rootPath] = { title }
  }
  return out
}

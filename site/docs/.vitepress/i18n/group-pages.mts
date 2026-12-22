/** Shared generated group pages for every built-in non-root language. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveGroups } from '../groups-source.mts'
import { loadLectureConfig } from '../content/config.mts'
import { resolveBuildAccess } from '../access/build.mts'
import { resolveI18n } from '../lecture-config.mts'
import { pickLocalized, type LangCode } from './index.ts'
import type { GroupI18n } from './data.ts'

type GroupLike = { id: string; dir: string; title: string; tagline: string; i18n?: GroupI18n }

/** A real group page always wins over a generated route. */
export function groupPageParams(groups: readonly GroupLike[], dir: string, lang: LangCode) {
  return groups
    .filter((g) => !fs.existsSync(path.join(dir, g.dir, 'index.md')))
    .map((g) => ({
      params: {
        group: g.dir,
        title: `${g.id} · ${pickLocalized(g, lang, 'title')}`,
        description: pickLocalized(g, lang, 'tagline'),
      },
    }))
}

export function localeGroupPages(lang: LangCode, sourceUrl: string) {
  const langDir = path.resolve(path.dirname(fileURLToPath(sourceUrl)), '..')
  return {
    async paths() {
      const config = loadLectureConfig()
      const languages = resolveI18n(config)
      if (languages.root === lang || !languages.locales.includes(lang)) return []
      const { GROUPS } = await resolveGroups()
      const built = resolveBuildAccess(config.access, GROUPS).keptGroupIds
      return groupPageParams(GROUPS.filter((g) => built.includes(g.id)), langDir, lang)
    },
  }
}

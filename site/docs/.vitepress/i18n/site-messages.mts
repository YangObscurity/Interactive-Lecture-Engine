/** Node-only loader for site-owned UI dictionaries. No network or recursive file discovery. */
import fs from 'node:fs'
import path from 'node:path'
import type { ContentPaths } from '../content/paths.mts'
import { dashboardZhCN } from './dashboard.zh-CN.ts'
import { zhCN } from './zh-CN.ts'
import { LANG_CODES, type LangCode } from './langs.ts'
import type { Messages, SiteMessages } from './index.ts'

const builtIn: Record<string, string> = { ...zhCN, ...dashboardZhCN }
const placeholders = (value: string): string =>
  [...new Set([...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]))].sort().join(',')

export class SiteMessagesError extends Error {
  constructor(message: string) {
    super(`[i18n] ${message}`)
    this.name = 'SiteMessagesError'
  }
}

/** Strict partial dictionaries catch misspelled keys and broken interpolation before a build. */
export function validateSiteMessages(raw: unknown, label: string): Partial<Messages> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SiteMessagesError(`${label} must contain a flat JSON object of UI message keys and strings`)
  }
  const out: Partial<Messages> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(builtIn, key)) {
      throw new SiteMessagesError(`${label} contains an unknown UI message key; use a key from the built-in dictionaries`)
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new SiteMessagesError(`${label}: ${key} must be a non-empty string; omit it to use the built-in value`)
    }
    if (/<\/?[A-Za-z][^>]*>/.test(value)) {
      throw new SiteMessagesError(`${label}: ${key} must use plain text, not HTML tags`)
    }
    if (placeholders(value) !== placeholders(builtIn[key] as string)) {
      throw new SiteMessagesError(`${label}: ${key} must preserve the built-in interpolation placeholders`)
    }
    out[key as keyof Messages] = value
  }
  return out
}

function statOrMissing(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new SiteMessagesError('Cannot inspect a site UI dictionary; check local file permissions')
  }
}

/**
 * Read only exact filenames for enabled built-in languages. Missing files use the engine defaults;
 * malformed files and symlinks fail without copying dictionary contents into error messages.
 */
export function readSiteMessages(paths: Pick<ContentPaths, 'root' | 'i18nDir'>, locales: readonly LangCode[]): SiteMessages {
  const directory = statOrMissing(paths.i18nDir)
  if (!directory) return {}
  if (directory.isSymbolicLink() || !directory.isDirectory() || statOrMissing(paths.root)?.isSymbolicLink()) {
    throw new SiteMessagesError('The site i18n directory and content root must be real directories, not symlinks')
  }
  const realRoot = fs.realpathSync(paths.root)
  const realDir = fs.realpathSync(paths.i18nDir)
  const relative = path.relative(realRoot, realDir)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new SiteMessagesError('The site i18n directory must stay inside the active content root')
  }
  const out: SiteMessages = {}
  for (const lang of LANG_CODES) {
    if (!locales.includes(lang)) continue
    const file = path.join(paths.i18nDir, `${lang}.json`)
    const stat = statOrMissing(file)
    if (!stat) continue
    const label = `i18n/${lang}.json`
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new SiteMessagesError(`${label} must be a regular file, not a symlink`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      // JSON.parse errors may quote private values. Keep build and CI logs free of those values.
      throw new SiteMessagesError(`${label} cannot be read as valid JSON`)
    }
    const dictionary = validateSiteMessages(raw, label)
    if (Object.keys(dictionary).length) out[lang] = dictionary
  }
  return out
}

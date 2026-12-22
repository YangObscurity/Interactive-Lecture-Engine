import { accessSync, constants, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppConfig } from '../config/schema.js'
import type { Db } from '../db/types.js'
import { setSetting } from '../repo/siteSettings.js'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

function configuredContentDir(config?: AppConfig): string | null | undefined {
  if (config?.contentDir !== undefined) return config.contentDir
  const raw = process.env.CONTENT_DIR !== undefined ? process.env.CONTENT_DIR : process.env.LECTURE_CONTENT_DIR
  return raw === undefined ? undefined : raw.trim() || null
}

function inside(base: string, target: string): boolean {
  const rel = relative(base, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function existingDirectory(requested: string | null | undefined): string | null {
  if (!requested) return null
  try {
    const target = resolve(REPO_ROOT, requested)
    return statSync(target).isDirectory() ? realpathSync(target) : null
  } catch { return null }
}

function isBundledDemoPath(target: string): boolean {
  const bundled = resolve(REPO_ROOT, 'templates/demo-content')
  const demo = existingDirectory(bundled) ?? bundled
  return target === demo || inside(demo, target)
}

/** Validate an explicitly selected write target. Read discovery must never call this with a fallback. */
export function resolveWritableDirectory(requested: string | null | undefined, config?: AppConfig): string | null {
  if ((config?.contentDemo ?? process.env.LECTURE_DEMO)?.trim() === '1') return null
  const target = existingDirectory(requested)
  if (!target) return null
  if (isBundledDemoPath(target)) return null
  try {
    accessSync(target, constants.W_OK)
    return target
  } catch { return null }
}

export function resolveWritableContentDir(config?: AppConfig): string | null {
  return resolveWritableDirectory(configuredContentDir(config), config)
}

/** Read discovery is separate from the explicit directory required for disk mutations. */
export function resolveContentDir(config?: AppConfig): string | null {
  if (config?.contentDir !== undefined) return existingDirectory(config.contentDir)
  if (process.env.CONTENT_DIR !== undefined) return existingDirectory(process.env.CONTENT_DIR.trim())
  const legacy = process.env.LECTURE_CONTENT_DIR?.trim()
  if (legacy) return existingDirectory(legacy)
  if (config?.siteDistDir) {
    const parentContent = resolve(config.siteDistDir, '../content')
    if (existsSync(parentContent)) return parentContent
  }
  // Try <repo>/content
  const cwdContent = resolve(process.cwd(), '../content')
  if (existsSync(cwdContent)) {
    return cwdContent
  }
  const localContent = resolve(process.cwd(), 'content')
  if (existsSync(localContent)) {
    return localContent
  }
  return null
}

export function atomicWriteJsonFile(dir: string, relativePath: string, data: unknown): boolean {
  let tmpPath: string | null = null
  try {
    const baseDir = realpathSync(dir)
    const targetPath = resolve(baseDir, relativePath)
    if (!inside(baseDir, targetPath)) {
      throw new Error('Path escapes target directory')
    }
    const parent = dirname(targetPath)
    let ancestor = parent
    while (!existsSync(ancestor)) ancestor = dirname(ancestor)
    const realParent = realpathSync(ancestor)
    if (realParent !== baseDir && !inside(baseDir, realParent)) throw new Error('Path escapes target directory')
    // A broad owner root may contain the engine's demo, including through an
    // internal symlink. Refuse the actual target before creating directories.
    const canonicalParent = resolve(realParent, relative(ancestor, parent))
    if (isBundledDemoPath(baseDir) || isBundledDemoPath(canonicalParent)) throw new Error('Bundled demo content is read-only')
    mkdirSync(parent, { recursive: true })
    tmpPath = `${targetPath}.tmp.${randomBytes(6).toString('hex')}`
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmpPath, targetPath)
    tmpPath = null
    return true
  } catch (err) {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // ignore cleanup error
      }
    }
    console.warn(`[contentSync] Failed to write to disk (${relativePath}):`, err)
    return false
  }
}

export interface PersistenceResult {
  mode: 'db+disk' | 'db'
  effect: 'live' | 'rebuild_required'
  rebuildReason?: string
  diskWarning?: string
}

export async function saveSiteContentSetting<T>(
  db: Db,
  key: string,
  value: T,
  options: {
    filename?: string
    effect?: 'live' | 'rebuild_required'
    rebuildReason?: string
    updatedBy?: string
    config?: AppConfig
    onSaved?: () => void
  },
): Promise<PersistenceResult> {
  // 1. Save to database (site_settings & site_settings_history)
  await setSetting(db, key, value, options.updatedBy ?? 'admin')

  // 2. Try writing to CONTENT_DIR
  let wroteToDisk = false
  const contentDir = resolveWritableContentDir(options.config)
  if (contentDir && options.filename) {
    wroteToDisk = atomicWriteJsonFile(contentDir, options.filename, value)
  }

  // 3. Trigger callback (e.g. reload prompt store)
  if (options.onSaved) {
    try {
      options.onSaved()
    } catch (e) {
      console.warn('[contentSync] onSaved callback failed:', e)
    }
  }

  const effect = options.effect ?? 'live'
  return {
    mode: wroteToDisk ? 'db+disk' : 'db',
    effect,
    ...(!wroteToDisk && options.filename ? {
      diskWarning: 'Saved in the database only. Set CONTENT_DIR to an existing writable owner directory to save files; bundled demo content is read-only.',
    } : {}),
    ...(effect === 'rebuild_required' ? { rebuildReason: options.rebuildReason } : {}),
  }
}

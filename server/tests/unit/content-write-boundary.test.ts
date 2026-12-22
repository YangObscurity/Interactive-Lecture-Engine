import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync , realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config/load.js'
import { atomicWriteJsonFile, resolveWritableContentDir, saveSiteContentSetting } from '../../src/services/contentSync.js'
import type { Db } from '../../src/db/types.js'

vi.mock('../../src/repo/siteSettings.js', () => ({ setSetting: vi.fn().mockResolvedValue(undefined) }))
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const demo = join(repoRoot, 'templates/demo-content')
const db = {} as Db
const roots: string[] = []
const canaryName = 'runtime-synthetic-write-boundary.json'
const canary = { text: 'synthetic-only' }
function fixture() { const root = mkdtempSync(join(tmpdir(), 'runtime-content-boundary-')); roots.push(root); return root }
function save() {
  return saveSiteContentSetting(db, 'synthetic_test', canary, {
    filename: canaryName,
    config: loadConfig({ DATABASE_URL: 'pglite:memory', CONTENT_DIR: process.env.CONTENT_DIR, LECTURE_CONTENT_DIR: process.env.LECTURE_CONTENT_DIR, LECTURE_DEMO: process.env.LECTURE_DEMO }),
  })
}
beforeEach(() => { vi.stubEnv('CONTENT_DIR', undefined); vi.stubEnv('LECTURE_CONTENT_DIR', undefined); vi.stubEnv('LECTURE_DEMO', undefined) })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); rmSync(join(demo, canaryName), { force: true }) })

describe('Dashboard file writes require an explicit writable owner root', () => {
  it('keeps settings in DB without writing to a discovered content directory', async () => {
    const root = fixture(); const content = join(root, 'content'); mkdirSync(content)
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    const result = await save()
    expect(result.mode).toBe('db')
    expect(existsSync(join(content, canaryName))).toBe(false)
  })
  it('writes to an explicit existing root and preserves the same JSON value', async () => {
    const root = fixture(); vi.stubEnv('CONTENT_DIR', root)
    expect((await save()).mode).toBe('db+disk')
    expect(JSON.parse(readFileSync(join(root, canaryName), 'utf8'))).toEqual(canary)
  })
  it('anchors relative roots to the engine checkout even when the server cwd differs', async () => {
    const root = fixture(); const cwd = fixture(); vi.stubEnv('CONTENT_DIR', relative(repoRoot, root))
    vi.spyOn(process, 'cwd').mockReturnValue(cwd)
    expect((await save()).mode).toBe('db+disk')
    expect(existsSync(join(root, canaryName))).toBe(true)
  })
  it('lets an explicitly empty primary variable shadow the compatibility alias', async () => {
    const root = fixture(); vi.stubEnv('CONTENT_DIR', ' '); vi.stubEnv('LECTURE_CONTENT_DIR', root)
    expect((await save()).mode).toBe('db'); expect(existsSync(join(root, canaryName))).toBe(false)
  })
  it('does not create a missing configured root or use the cwd fallback', async () => {
    const root = fixture(); mkdirSync(join(root, 'content')); vi.spyOn(process, 'cwd').mockReturnValue(root)
    vi.stubEnv('CONTENT_DIR', join(root, 'missing'))
    expect((await save()).mode).toBe('db'); expect(existsSync(join(root, 'missing'))).toBe(false)
    expect(existsSync(join(root, 'content', canaryName))).toBe(false)
  })
  it('rejects the bundled demo and its canonical symlink alias', async () => {
    const root = fixture(); const alias = join(root, 'demo-link'); symlinkSync(demo, alias, 'junction')
    try {
      for (const target of [demo, alias]) {
        vi.stubEnv('CONTENT_DIR', target)
        expect((await save()).mode).toBe('db')
        expect(existsSync(join(demo, canaryName))).toBe(false)
      }
    } finally { rmSync(alias, { force: true }) }
  })
  it('rejects a valid owner root when demo mode is forced', async () => {
    const root = fixture(); vi.stubEnv('CONTENT_DIR', root); vi.stubEnv('LECTURE_DEMO', '1')
    expect((await save()).mode).toBe('db'); expect(existsSync(join(root, canaryName))).toBe(false)
  })
  it('does not follow nested directory symlinks outside the configured owner root', async () => {
    const root = fixture(); const outside = fixture(); const linked = join(root, 'prompts'); symlinkSync(outside, linked, 'junction')
    try {
      vi.stubEnv('CONTENT_DIR', root)
      const result = await saveSiteContentSetting(db, 'synthetic_test', canary, {
        filename: `prompts/${canaryName}`, config: loadConfig({ DATABASE_URL: 'pglite:memory', CONTENT_DIR: process.env.CONTENT_DIR, LECTURE_CONTENT_DIR: process.env.LECTURE_CONTENT_DIR, LECTURE_DEMO: process.env.LECTURE_DEMO }),
      })
      expect(result.mode).toBe('db'); expect(existsSync(join(outside, canaryName))).toBe(false)
    } finally { rmSync(linked, { force: true }) }
  })
  it('accepts a compatibility-alias root and refuses a file in place of a directory', async () => {
    const root = fixture(); vi.stubEnv('LECTURE_CONTENT_DIR', root)
    expect((await save()).mode).toBe('db+disk')
    const file = join(root, 'file.txt'); writeFileSync(file, 'fixture')
    vi.stubEnv('CONTENT_DIR', file)
    expect((await save()).mode).toBe('db')
  })
  // NTFS does not enforce POSIX directory mode bits (0o500); runs on POSIX hosts.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses an existing read-only owner root and reports database-only persistence', async () => {
    const root = fixture(); vi.stubEnv('CONTENT_DIR', root); chmodSync(root, 0o500)
    try {
      const result = await save()
      expect(result.mode).toBe('db'); expect(result.diskWarning).toContain('CONTENT_DIR')
      expect(existsSync(join(root, canaryName))).toBe(false)
    } finally { chmodSync(root, 0o700) }
  })
  it('loads the primary and alias from .env with explicit-empty precedence', () => {
    const root = fixture(); const envFile = join(root, '.env')
    writeFileSync(envFile, `DATABASE_URL=pglite:memory\nLECTURE_CONTENT_DIR=${root}\nLECTURE_DEMO=1\n`)
    const alias = loadConfig({ env: {}, envFile })
    expect(alias.contentDir).toBe(root); expect(alias.contentDemo).toBe('1')
    expect(loadConfig({ env: { CONTENT_DIR: ' ' }, envFile }).contentDir).toBeNull()
    expect(() => loadConfig({ DATABASE_URL: 'pglite:memory', LECTURE_CONTENT_DIR: 'bad\npath' })).toThrow()
    expect(() => loadConfig({ DATABASE_URL: 'pglite:memory', LECTURE_DEMO: 'invalid' })).toThrow()
  })
})

// Regression from independent review: the selected root can contain bundled demo.
describe('demo targets below a broader explicit owner root', () => {
  it('refuses the companion filename through an internal demo symlink', async () => {
    const ownerRoot = fixture()
    const linked = join(ownerRoot, 'prompts')
    try {
      symlinkSync(demo, linked, 'junction')
      const config = loadConfig({ DATABASE_URL: 'pglite:memory', CONTENT_DIR: ownerRoot })
      expect(resolveWritableContentDir(config)).toBe(realpathSync(ownerRoot))
      const result = await saveSiteContentSetting(db, 'companion_prompts', canary, {
        filename: 'prompts/companion.json', config,
      })
      expect(result.mode).toBe('db')
      expect(existsSync(join(demo, 'companion.json'))).toBe(false)
    } finally { rmSync(linked, { force: true }) }
  })
  it('refuses a direct demo descendant target before creating missing parents', () => {
    const probeDir = join(demo, '.runtime-synthetic-nonexistent')
    const target = join(probeDir, 'missing/nested/value.json')
    expect(atomicWriteJsonFile(repoRoot, relative(repoRoot, target), canary)).toBe(false)
    expect(existsSync(probeDir)).toBe(false)
  })
})

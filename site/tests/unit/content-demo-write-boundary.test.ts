import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveContent } from '../../docs/.vitepress/content/paths.mts'
import { GROUP_DIR_RE, initContent, newGroup, newLecture } from '../../scripts/content/scaffold.mts'

const temporary: string[] = []
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-write-boundary-'))
  temporary.push(dir)
  return dir
}
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  function visit(dir: string): void {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name)
      const relative = path.relative(root, file)
      const stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) result[relative] = `link:${fs.readlinkSync(file)}`
      else if (stat.isDirectory()) {
        result[relative] = 'directory'
        visit(file)
      } else result[relative] = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    }
  }
  visit(root)
  return result
}
async function expectReadOnly(root: string, action: () => unknown | Promise<unknown>): Promise<void> {
  const before = snapshot(root)
  const mkdir = vi.spyOn(fs, 'mkdirSync')
  const writeFile = vi.spyOn(fs, 'writeFileSync')
  try {
    await expect(Promise.resolve().then(action)).rejects.toThrow(/bundled demo content is read-only/i)
    expect(mkdir).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  } finally {
    mkdir.mockRestore()
    writeFile.mockRestore()
  }
  expect(snapshot(root)).toEqual(before)
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function wideRoot(enginePrefix = '') {
  const root = tmp()
  const repoRoot = path.join(root, 'lectures', enginePrefix, 'engine')
  const demo = path.join(repoRoot, 'templates', 'demo-content')
  const groupDir = 'engine/templates/demo-content/lectures/core'
  expect(GROUP_DIR_RE.test(groupDir)).toBe(true)
  expect(groupDir).not.toContain('..')
  write(path.join(root, 'groups.ts'), `export const GROUPS = [{ id: 'X', dir: '${groupDir}', title: 'Synthetic course' }]\n`)
  write(path.join(demo, 'groups.ts'), 'export const GROUPS = []\n')
  write(path.join(demo, 'lectures/core/L00.md'), '# Immutable synthetic demo\n')
  const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: root } })
  expect(paths.demo).toBeUndefined()
  return { root, repoRoot, demo, groupDir, paths }
}

describe('bundled demo destination boundary', () => {
  it('rejects a legal wide-root new group before changing groups.ts or creating its demo directory', async () => {
    const { root, demo, paths } = wideRoot()
    const dir = 'engine/templates/demo-content/lectures/new-course'
    expect(GROUP_DIR_RE.test(dir)).toBe(true)
    await expectReadOnly(root, () => newGroup({ id: 'NEW', dir, title: 'Synthetic group' }, { paths }))
    expect(fs.existsSync(path.join(demo, 'lectures/new-course'))).toBe(false)
  })

  it('rejects a legal wide-root lecture before writing either language', async () => {
    const { root, demo, paths } = wideRoot()
    await expectReadOnly(root, () => newLecture({ group: 'X', title: 'Synthetic lecture', titleEn: 'Synthetic translation' }, { paths }))
    expect(fs.existsSync(path.join(demo, 'lectures/core/L01.md'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'lectures/en'))).toBe(false)
  })

  it.each([
    { rootLang: 'zh-CN', translated: 'en', title: { titleEn: 'Synthetic translation' } },
    { rootLang: 'en', translated: 'zh', title: { titleZh: '合成译文' } },
  ] as const)('preflights a demo-only $translated destination before creating the $rootLang original', async ({ rootLang, translated, title }) => {
    const { root, demo, paths, groupDir } = wideRoot(translated)
    write(paths.siteConfig, `export default { i18n: { root: '${rootLang}', locales: ['zh-CN', 'en'] } }\n`)
    const originalDir = path.join(paths.lecturesDir, groupDir)
    expect(fs.existsSync(originalDir)).toBe(false)
    await expectReadOnly(root, () => newLecture({ group: 'X', title: 'Synthetic original', ...title }, { paths }))
    expect(fs.existsSync(originalDir)).toBe(false)
    expect(fs.existsSync(path.join(demo, 'lectures/core/L01.md'))).toBe(false)
  })

  it('allows a non-demo sibling with the same path prefix inside a wide owner root', async () => {
    const { demo, paths } = wideRoot()
    const before = snapshot(demo)
    const dir = 'engine/templates/demo-content-copy/lectures/core'
    await newGroup({ id: 'SAFE', dir, title: 'Synthetic owner group' }, { paths })
    const lecture = await newLecture({ group: 'SAFE', title: '原文', titleEn: 'Translation' }, { paths })
    expect(lecture.files).toEqual([`lectures/${dir}/L01.md`, `lectures/en/${dir}/L01.md`])
    expect(snapshot(demo)).toEqual(before)
  })

  it.skipIf(process.platform === 'win32')('normalizes an accepted owner-root ancestor alias before checking a missing demo descendant', async () => {
    const { root, repoRoot, demo } = wideRoot()
    const aliases = tmp()
    fs.symlinkSync(path.dirname(root), path.join(aliases, 'owner-parent'), 'dir')
    const aliasRoot = path.join(aliases, 'owner-parent', path.basename(root))
    const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: aliasRoot } })
    expect(paths.demo).toBeUndefined()
    await expectReadOnly(root, () => newGroup({ id: 'NEW', dir: 'engine/templates/demo-content/missing/course', title: 'Synthetic' }, { paths }))
    expect(fs.existsSync(path.join(demo, 'missing'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('recognizes the actual demo directory when the engine template itself has an alias', async () => {
    const root = tmp()
    const repoRoot = path.join(root, 'engine')
    const demo = path.join(root, 'lectures', 'bundled-data')
    write(path.join(demo, 'groups.ts'), 'export const GROUPS = []\n')
    write(path.join(root, 'groups.ts'), 'export const GROUPS = []\n')
    fs.mkdirSync(path.join(repoRoot, 'templates'), { recursive: true })
    fs.symlinkSync(demo, path.join(repoRoot, 'templates', 'demo-content'), 'dir')
    const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: root } })
    await expectReadOnly(root, () => newGroup({ id: 'NEW', dir: 'bundled-data/missing/course', title: 'Synthetic' }, { paths }))
    expect(fs.existsSync(path.join(demo, 'missing'))).toBe(false)
  })
})

describe('init destination and non-demo ancestor compatibility', () => {
  function repo() {
    const root = tmp()
    write(path.join(root, 'templates/content/groups.ts'), 'export const GROUPS = []\n')
    write(path.join(root, 'templates/demo-content/groups.ts'), 'export const GROUPS = []\n')
    return root
  }

  it.skipIf(process.platform === 'win32')('keeps init outside demo when an explicit missing root already has a demo ancestor alias', () => {
    const repoRoot = repo()
    const demo = path.join(repoRoot, 'templates/demo-content')
    const alias = path.join(repoRoot, 'demo-parent')
    fs.symlinkSync(demo, alias, 'dir')
    const requested = path.join(alias, 'missing', 'content')
    const before = snapshot(demo)
    const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: requested } })
    expect(paths.demo).toBe(true)
    expect(paths.initTarget).toBe(path.join(repoRoot, 'user-content'))
    expect(initContent({ paths }).root).toBe(paths.initTarget)
    expect(fs.existsSync(path.join(demo, 'missing'))).toBe(false)
    expect(snapshot(demo)).toEqual(before)
  })

  it.skipIf(process.platform === 'win32')('rechecks a missing init target after its ancestor becomes a demo alias, before mkdir or copying', async () => {
    const repoRoot = repo()
    const parent = path.join(repoRoot, 'selected-parent')
    const target = path.join(parent, 'not-created', 'content')
    const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: target } })
    expect(paths.demo).toBeUndefined()
    expect(paths.initTarget).toBe(target)
    const demo = path.join(repoRoot, 'templates/demo-content')
    fs.symlinkSync(demo, parent, 'dir')
    await expectReadOnly(repoRoot, () => initContent({ paths }))
    expect(fs.existsSync(path.join(demo, 'not-created'))).toBe(false)
  })

  it.each([
    { rootLang: 'zh-CN', translated: 'en', title: { titleEn: 'Synthetic translation' } },
    { rootLang: 'en', translated: 'zh', title: { titleZh: '合成译文' } },
  ] as const)('supports external $rootLang init and bilingual authoring', async ({ rootLang, translated, title }) => {
    const repoRoot = repo()
    const outside = tmp()
    const target = path.join(outside, 'missing', 'content')
    const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: target } })
    const demo = path.join(repoRoot, 'templates/demo-content')
    const before = snapshot(demo)
    expect(initContent({ paths }).root).toBe(target)
    write(paths.siteConfig, `export default { i18n: { root: '${rootLang}', locales: ['zh-CN', 'en'] } }\n`)
    await newGroup({ id: 'SAFE', dir: 'safe', title: 'Synthetic course' }, { paths })
    const lecture = await newLecture({ group: 'SAFE', title: 'Synthetic original', ...title }, { paths })
    expect(lecture.files).toEqual(['lectures/safe/L01.md', `lectures/${translated}/safe/L01.md`])
    for (const file of lecture.files) expect(fs.statSync(path.join(target, file)).isFile()).toBe(true)
    expect(snapshot(demo)).toEqual(before)
  })

  it.skipIf(process.platform === 'win32')('preserves init and bilingual scaffolds through a non-demo ancestor alias', async () => {
    const repoRoot = repo()
    const outside = tmp()
    const alias = path.join(repoRoot, 'owner-parent')
    fs.symlinkSync(outside, alias, 'dir')
    const target = path.join(alias, 'missing', 'content')
    const paths = resolveContent({ repoRoot, env: { CONTENT_DIR: target } })
    const demo = path.join(repoRoot, 'templates/demo-content')
    const before = snapshot(demo)
    expect(initContent({ paths }).root).toBe(target)
    await newGroup({ id: 'SAFE', dir: 'safe', title: 'Synthetic course' }, { paths })
    const lecture = await newLecture({ group: 'SAFE', title: '原文', titleEn: 'Translation' }, { paths })
    expect(lecture.files).toEqual(['lectures/safe/L01.md', 'lectures/en/safe/L01.md'])
    for (const file of lecture.files) expect(fs.statSync(path.join(outside, 'missing', 'content', file)).isFile()).toBe(true)
    expect(snapshot(demo)).toEqual(before)
  })
})

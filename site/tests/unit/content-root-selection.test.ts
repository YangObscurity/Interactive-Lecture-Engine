import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveContent } from '../../docs/.vitepress/content/paths.mts'
import { initContent, newGroup, newLecture } from '../../scripts/content/scaffold.mts'
import { syncContent } from '../../scripts/content/sync.mts'
import { readSiteMessages } from '../../docs/.vitepress/i18n/site-messages.mts'
import { loadLectureConfigInfo } from '../../docs/.vitepress/content/config.mts'
import { resolveGroups } from '../../docs/.vitepress/groups-source.mts'

const temporary: string[] = []
const write = (file: string, value: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value) }
function repository() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'content-selection-'))
  temporary.push(repo)
  fs.mkdirSync(path.join(repo, 'site', 'docs'), { recursive: true })
  for (const dir of ['content', 'user-content', 'templates/demo-content']) {
    write(path.join(repo, dir, 'groups.ts'), 'export const GROUPS = []\n')
  }
  return repo
}
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

describe('content-root selection and authoring boundaries', () => {
  it('uses primary alias, legacy alias, user-content, legacy content, then the demo', () => {
    const repo = repository()
    expect(resolveContent({ repoRoot: repo, env: { CONTENT_DIR: 'primary', LECTURE_CONTENT_DIR: 'secondary' } }).root).toBe(path.join(repo, 'primary'))
    expect(resolveContent({ repoRoot: repo, env: { LECTURE_CONTENT_DIR: 'secondary' } }).root).toBe(path.join(repo, 'secondary'))
    expect(resolveContent({ repoRoot: repo, env: {} }).root).toBe(path.join(repo, 'user-content'))
    fs.rmSync(path.join(repo, 'user-content'), { recursive: true })
    expect(resolveContent({ repoRoot: repo, env: {} }).root).toBe(path.join(repo, 'content'))
    expect(resolveContent({ repoRoot: repo, env: {} }).initTarget).toBe(path.join(repo, 'user-content'))
    fs.rmSync(path.join(repo, 'content'), { recursive: true })
    const demo = resolveContent({ repoRoot: repo, env: {} })
    expect(demo.demo).toBe(true)
    expect(demo.initTarget).toBe(path.join(repo, 'user-content'))
  })

  it('forces the bundled demo ahead of an explicit private root for CI', () => {
    const repo = repository()
    const paths = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: 'private-data', LECTURE_DEMO: '1' } })
    expect(paths.root).toBe(path.join(repo, 'templates', 'demo-content'))
    expect(paths.demo).toBe(true)
    fs.rmSync(paths.root, { recursive: true })
    expect(() => resolveContent({ repoRoot: repo, env: { CONTENT_DIR: 'private-data', LECTURE_DEMO: '1' } })).toThrow(/requires the bundled/)
  })

  it('does not silently replace a missing explicit root, but init may create that root', async () => {
    const repo = repository()
    const paths = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: 'new-owner-content' } })
    expect(paths.root).toBe(path.join(repo, 'new-owner-content'))
    await expect(syncContent({ contentPaths: paths, quiet: true })).rejects.toThrow(/Content directory does not exist/)
    expect(() => loadLectureConfigInfo({ paths })).toThrow(/Selected content directory is missing/)
    await expect(resolveGroups(undefined, { paths })).rejects.toThrow(/Selected content directory is missing/)
    write(path.join(repo, 'templates/content/groups.ts'), 'export const GROUPS = []\n')
    const created = initContent({ paths })
    expect(created.root).toBe(paths.root)
    expect(fs.existsSync(path.join(created.root, 'groups.ts'))).toBe(true)
  })

  it('lets empty primary settings shadow the alias for reads and explicitly disables authoring', async () => {
    const repo = repository()
    const paths = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: ' ', LECTURE_CONTENT_DIR: 'elsewhere' } })
    expect(paths.root).toBe(path.join(repo, 'user-content'))
    expect(paths.writeDisabled).toBe(true)
    expect(() => initContent({ paths })).toThrow(/authoring is disabled/)
    await expect(newGroup({ id: 'EX', dir: 'ex', title: 'Example' }, { paths })).rejects.toThrow(/authoring is disabled/)
    await expect(newLecture({ group: 'EX', title: 'Example' }, { paths })).rejects.toThrow(/authoring is disabled/)
  })

  it.skipIf(process.platform === 'win32')('recognizes the bundled demo through explicit paths and symlink ancestors, keeping it read-only', async () => {
    const repo = repository()
    const demo = path.join(repo, 'templates/demo-content')
    const alias = path.join(repo, 'demo-alias')
    fs.symlinkSync(demo, alias, 'dir')
    for (const target of [demo, alias, path.join(alias, 'not-created-yet')]) {
      const paths = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: target } })
      expect(paths.demo).toBe(true)
      expect(paths.initTarget).toBe(path.join(repo, 'user-content'))
      await expect(newGroup({ id: 'EX', dir: 'ex', title: 'Example' }, { paths })).rejects.toThrow(/demo content/)
    }
    fs.rmSync(path.join(repo, 'user-content'), { recursive: true })
    fs.symlinkSync(demo, path.join(repo, 'user-content'), 'dir')
    expect(resolveContent({ repoRoot: repo, env: {} }).demo).toBe(true)
  })

  it('does not borrow in-place groups when the selected content root has no group file', async () => {
    const repo = repository()
    const paths = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: 'user-content' } })
    fs.rmSync(paths.groups)
    write(path.join(paths.vpRoot, 'groups.mts'), 'export const GROUPS = [{ id: "OLD", dir: "old", title: "Old owner" }]\n')
    expect((await resolveGroups(paths.vpRoot, { paths })).GROUPS).toEqual([])
    write(paths.groups, 'export const GROUPS = "invalid"\n')
    await expect(resolveGroups(paths.vpRoot, { paths })).rejects.toThrow(/must export a GROUPS/)
  })

  it('switches external roots without leaving old translations, metadata or public resources behind', async () => {
    const repo = repository()
    const a = path.join(repo, 'owner-a')
    const b = path.join(repo, 'owner-b')
    write(path.join(a, 'groups.ts'), 'export const GROUPS = [{ id: "EX", dir: "ex" }]\n')
    write(path.join(a, 'site.config.ts'), 'export default { i18n: { root: "en", locales: ["en", "zh-CN"] } }\n')
    write(path.join(a, 'lectures/ex/L01.md'), '# Owner A\n')
    write(path.join(a, 'lectures/zh/ex/L01.md'), '# 所有者 A\n')
    write(path.join(a, 'public/owner-file.json'), '{"owner":"A"}\n')
    write(path.join(a, 'i18n/en.json'), '{"nav.home":"Owner A overview"}\n')
    write(path.join(a, 'lectures-i18n.json'), '{"/ex/L01":{"zh-CN":{"title":"所有者 A"}}}\n')
    write(path.join(b, 'groups.ts'), 'export const GROUPS = [{ id: "NEW", dir: "new" }]\n')
    write(path.join(b, 'lectures/new/L01.md'), '# Owner B\n')
    const first = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: a } })
    const second = resolveContent({ repoRoot: repo, env: { CONTENT_DIR: b } })
    await syncContent({ contentPaths: first, quiet: true })
    expect(fs.existsSync(path.join(first.docsRoot, 'zh/ex/L01.md'))).toBe(true)
    expect(fs.existsSync(path.join(first.docsRoot, 'public/owner-file.json'))).toBe(true)
    expect(readSiteMessages(first, ['en'])).toEqual({ en: { 'nav.home': 'Owner A overview' } })
    await syncContent({ contentPaths: second, quiet: true })
    for (const stale of ['ex/L01.md', 'zh/ex/L01.md', 'public/owner-file.json']) {
      expect(fs.existsSync(path.join(second.docsRoot, stale)), stale).toBe(false)
    }
    expect(readSiteMessages(second, ['en'])).toEqual({})
    expect(second.lecturesI18n).toBe(path.join(b, 'lectures-i18n.json'))
    expect(fs.readFileSync(path.join(a, 'lectures/zh/ex/L01.md'), 'utf8')).toBe('# 所有者 A\n')
  })
})

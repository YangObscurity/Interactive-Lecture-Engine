import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveContent } from '../../docs/.vitepress/content/paths.mts'
import { readSiteMessages } from '../../docs/.vitepress/i18n/site-messages.mts'
import { configureSiteMessages, registerMessages, translate } from '../../docs/.vitepress/i18n/index.ts'
import { en } from '../../docs/.vitepress/i18n/en.ts'
import { ensureDashboardLocaleLoaded, ensureLocaleLoaded } from '../../docs/.vitepress/i18n/loader.ts'

const temporary: string[] = []
function root() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-messages-'))
  temporary.push(dir)
  fs.mkdirSync(path.join(dir, 'i18n'))
  return { root: dir, i18nDir: path.join(dir, 'i18n') }
}
function write(dir: string, language: string, data: unknown) {
  fs.writeFileSync(path.join(dir, 'i18n', `${language}.json`), JSON.stringify(data))
}

afterEach(() => {
  configureSiteMessages()
  registerMessages('en', { 'nav.home': en['nav.home'] })
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('site-owned UI dictionaries', () => {
  it('keeps external and in-place dictionary locations out of the engine dictionary directory', () => {
    const paths = root()
    const external = resolveContent({ repoRoot: paths.root, env: { CONTENT_DIR: 'owner-data' } })
    expect(external.i18nDir).toBe(path.join(paths.root, 'owner-data', 'i18n'))
    const legacy = resolveContent({ repoRoot: paths.root, env: { LECTURE_DEMO: '0' } })
    expect(legacy.i18nDir).toBe(path.join(paths.root, 'site', 'i18n'))
  })

  it('reads only enabled languages and exact filenames; missing keys retain the built-in values', () => {
    const paths = root()
    write(paths.root, 'en', { 'nav.home': 'My course overview', 'group.cta.continue': 'Resume {title}' })
    write(paths.root, 'zh-CN', { 'nav.home': '本地课程' })
    fs.writeFileSync(path.join(paths.i18nDir, 'fr.json'), 'not a dictionary')
    fs.writeFileSync(path.join(paths.i18nDir, 'private-notes.json'), 'not a dictionary')
    const messages = readSiteMessages(paths, ['en'])
    expect(Object.keys(messages)).toEqual(['en'])
    configureSiteMessages(messages)
    expect(translate('en', 'nav.home')).toBe('My course overview')
    expect(translate('en', 'search.button')).toBe(en['search.button'])
    expect(translate('en', 'group.cta.continue', { title: 'Units' })).toBe('Resume Units')
    expect(translate('zh-CN', 'nav.home')).toBe('总览')
  })

  it('keeps the overlay after core and dashboard lazy loads, and resets it when another site is configured', async () => {
    configureSiteMessages({ en: { 'nav.home': 'Owner overview', 'dsh.title': 'Owner dashboard' } })
    await ensureLocaleLoaded('en')
    await ensureDashboardLocaleLoaded('en')
    registerMessages('en', { 'nav.home': 'Built-in reload' })
    expect(translate('en', 'nav.home')).toBe('Owner overview')
    expect(translate('en', 'dsh.title')).toBe('Owner dashboard')
    configureSiteMessages({ 'zh-CN': { 'nav.home': '另一个站点' } })
    expect(translate('en', 'nav.home')).toBe('Built-in reload')
    expect(translate('zh-CN', 'nav.home')).toBe('另一个站点')
  })

  it('treats a missing directory or dictionary as an empty overlay', () => {
    const paths = root()
    expect(readSiteMessages(paths, ['en', 'zh-CN'])).toEqual({})
    fs.rmSync(paths.i18nDir, { recursive: true })
    expect(readSiteMessages(paths, ['en', 'zh-CN'])).toEqual({})
  })

  it.each([
    ['array', []],
    ['unknown key', { 'navigation.wrongKey': 'text' }],
    ['non-string', { 'nav.home': 5 }],
    ['empty value', { 'nav.home': ' ' }],
    ['missing placeholder', { 'group.cta.continue': 'Continue' }],
    ['extra placeholder', { 'nav.home': 'Overview {unexpected}' }],
    ['HTML markup', { 'nav.home': '<img src=x onerror=alert(1)>' }],
    ['prototype key', JSON.parse('{"__proto__":{"polluted":true}}')],
  ])('rejects a %s before it can enter site data', (_label, value) => {
    const paths = root()
    write(paths.root, 'en', value)
    expect(() => readSiteMessages(paths, ['en'])).toThrow(/\[i18n\]/)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('reports invalid JSON without echoing its contents', () => {
    const paths = root()
    fs.writeFileSync(path.join(paths.i18nDir, 'en.json'), '{"nav.home":"OWNER_PRIVATE_SENTINEL",BROKEN')
    let message = ''
    try { readSiteMessages(paths, ['en']) } catch (error) { message = String(error) }
    expect(message).toContain('i18n/en.json cannot be read as valid JSON')
    expect(message).not.toContain('OWNER_PRIVATE_SENTINEL')
  })

  it.skipIf(process.platform === 'win32')('refuses symlink dictionaries and directories instead of reading another local file', () => {
    const paths = root()
    const other = root()
    write(other.root, 'en', { 'nav.home': 'Outside data' })
    const file = path.join(paths.i18nDir, 'en.json')
    fs.symlinkSync(path.join(other.i18nDir, 'en.json'), file)
    expect(() => readSiteMessages(paths, ['en'])).toThrow(/regular file/)
    fs.rmSync(paths.i18nDir, { recursive: true })
    fs.symlinkSync(other.i18nDir, paths.i18nDir, 'dir')
    expect(() => readSiteMessages(paths, ['en'])).toThrow(/real directories/)
  })
})

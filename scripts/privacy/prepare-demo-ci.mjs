#!/usr/bin/env node
/** Remove stale owner projections only in a disposable CI checkout pinned to bundled demo content. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ICONS = new Set(['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'icon-192.png'])
const SYSTEM_PAGES = new Set(['index.md', 'dashboard.md'])

export function prepareDemoCi({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const root = path.resolve(repoRoot)
  const demo = path.join(root, 'templates', 'demo-content')
  if (!['1', 'true'].includes(env.CI ?? '')) throw new Error('This command requires a disposable CI checkout')
  if (path.resolve(env.LECTURE_CONTENT_DIR || '.') !== demo || (env.CONTENT_DIR && path.resolve(env.CONTENT_DIR) !== demo)) {
    throw new Error('CI must explicitly select the bundled demo before cleanup')
  }
  if (!fs.existsSync(path.join(demo, 'groups.ts'))) throw new Error('Bundled demo is missing')

  const site = path.join(root, 'site')
  const docs = path.join(site, 'docs')
  const publicDir = path.join(docs, 'public')
  const directory = (dir) => {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('CI engine directory must be an ordinary directory')
  }
  for (const dir of [site, docs, publicDir, path.join(docs, '.vitepress'), path.join(site, '.lecture-build')]) directory(dir)
  const localeDirs = ['en', 'zh'].map((locale) => path.join(docs, locale))
  for (const dir of localeDirs) { directory(dir); directory(path.join(dir, '[group]')) }

  let removed = 0
  const retain = (dir, allowed) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (allowed.has(entry.name)) {
        if (entry.isSymbolicLink()) throw new Error('A bundled CI source cannot be a symlink')
        continue
      }
      // fs.rmSync unlinks symlinks; it does not recurse into their target.
      fs.rmSync(target, { recursive: true, force: true })
      removed++
    }
  }
  retain(docs, new Set(['.vitepress', 'public', 'en', 'zh', ...SYSTEM_PAGES]))
  for (const dir of localeDirs) {
    retain(dir, new Set(['[group]', ...SYSTEM_PAGES]))
    retain(path.join(dir, '[group]'), new Set(['index.md', 'index.paths.mts']))
  }
  retain(publicDir, ICONS)
  for (const target of [path.join(site, '.lecture-build'), ...['dist', 'cache', '.temp'].map((name) => path.join(docs, '.vitepress', name))]) {
    if (fs.existsSync(target)) { fs.rmSync(target, { recursive: true, force: true }); removed++ }
  }
  return { removed }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = prepareDemoCi()
    console.log(`[demo-ci] prepared the bundled demo workspace; removed ${result.removed} stale projection(s)`)
  } catch {
    console.error('[demo-ci] refused cleanup: require CI, a pinned bundled demo, and ordinary engine directories')
    process.exitCode = 1
  }
}

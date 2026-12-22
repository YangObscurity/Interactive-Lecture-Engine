import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { prepareDemoCi } from './prepare-demo-ci.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lecture-demo-ci-'))
  roots.push(root)
  const write = (name) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture\n') }
  for (const name of ['templates/demo-content/groups.ts', 'site/docs/.vitepress/config.mts', 'site/docs/index.md',
    'site/docs/dashboard.md', 'site/docs/en/[group]/index.md', 'site/docs/en/index.md', 'site/docs/zh/dashboard.md',
    'site/docs/public/favicon.svg', 'site/docs/public/icon-192.png', 'content/lectures/lesson.md']) write(name)
  const demo = path.join(root, 'templates/demo-content')
  return { root, write, env: { CI: 'true', CONTENT_DIR: demo, LECTURE_CONTENT_DIR: demo } }
}

test('removes tracked-style stale projections while retaining engine sources and owner originals', () => {
  const { root, write, env } = fixture()
  const stale = ['site/docs/public/exports/private.pdf', 'site/docs/public/brand/private.json', 'site/docs/public/showcase/private.png',
    'site/docs/owner/L01.md', 'site/docs/en/owner/L01.md', 'site/docs/zh/owner/L01.md',
    'site/docs/.vitepress/dist/private.html', 'site/.lecture-build/content-sync.json']
  for (const name of stale) write(name)
  prepareDemoCi({ repoRoot: root, env })
  for (const name of stale) assert.equal(fs.existsSync(path.join(root, name)), false, name)
  for (const name of ['site/docs/.vitepress/config.mts', 'site/docs/index.md', 'site/docs/en/[group]/index.md',
    'site/docs/public/favicon.svg', 'site/docs/public/icon-192.png', 'content/lectures/lesson.md']) assert.ok(fs.existsSync(path.join(root, name)), name)
  assert.equal(prepareDemoCi({ repoRoot: root, env }).removed, 0)
})

test('refuses ordinary developer checkouts and owner-content selection without deleting files', () => {
  const { root, write, env } = fixture()
  write('site/docs/public/brand/private.json')
  assert.throws(() => prepareDemoCi({ repoRoot: root, env: { ...env, CI: '' } }))
  assert.throws(() => prepareDemoCi({ repoRoot: root, env: { ...env, LECTURE_CONTENT_DIR: path.join(root, 'content') } }))
  assert.ok(fs.existsSync(path.join(root, 'site/docs/public/brand/private.json')))
})

test('never follows a stale resource symlink into owner storage', { skip: process.platform === 'win32' }, () => {
  const { root, env } = fixture()
  fs.symlinkSync(path.join(root, 'content'), path.join(root, 'site/docs/public/external'))
  prepareDemoCi({ repoRoot: root, env })
  assert.ok(fs.existsSync(path.join(root, 'content/lectures/lesson.md')))
  assert.equal(fs.existsSync(path.join(root, 'site/docs/public/external')), false)
})

test('refuses a linked public root before touching its destination', { skip: process.platform === 'win32' }, () => {
  const { root, env } = fixture()
  fs.rmSync(path.join(root, 'site/docs/public'), { recursive: true })
  fs.symlinkSync(path.join(root, 'content'), path.join(root, 'site/docs/public'))
  assert.throws(() => prepareDemoCi({ repoRoot: root, env }))
  assert.ok(fs.existsSync(path.join(root, 'content/lectures/lesson.md')))
})

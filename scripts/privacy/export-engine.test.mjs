import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'
import { exportEngine } from './export-engine.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const roots = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lecture-engine-export-'))
  roots.push(home)
  const root = path.join(home, 'source')
  fs.mkdirSync(root)
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  git('config', 'user.name', 'Example Contributor')
  git('config', 'user.email', 'contributor@example.invalid')
  const write = (name, data) => { const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data) }
  write('scripts/privacy/engine-paths.txt', fs.readFileSync(path.join(here, 'engine-paths.txt')))
  write('scripts/privacy/engine.gitignore', fs.readFileSync(path.join(here, 'engine.gitignore')))
  write('docs/authoring/AGENTS.engine.md', '# Generic engine instructions\n')
  write('docs/engine-root/.github/workflows/pr-agent.yml', 'name: Public engine review\non: workflow_dispatch\njobs: {}\n')
  for (const name of ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'CODE_OF_CONDUCT.en.md', 'LICENSE']) {
    write(`docs/engine-root/${name}`, '# Generic public documentation\n')
  }
  write('README.md', '# Private root documentation fixture-private-sentinel\n')
  write('AGENTS.md', '# Private author instructions fixture-private-sentinel\n')
  write('.github/workflows/pr-agent.yml', '# Private workflow fixture-private-sentinel\n')
  write('site/module.ts', 'export const publicValue = 1\n')
  write('templates/demo-content/lectures/en/example/L01.md', '# Public example\n')
  write('content/lectures/private.md', 'fixture-private-sentinel\n')
  write('user-content/i18n/en.json', '{"private":"fixture-private-sentinel"}\n')
  write('site/docs/public/private.json', '{"private":"fixture-private-sentinel"}\n')
  write('site/i18n/en.json', '{"private":"fixture-private-sentinel"}\n')
  git('add', '.')
  git('commit', '-qm', 'fixture sources')
  const options = { repoRoot: root, outDir: path.join(home, 'exported'), env: { LECTURE_PRIVACY_TERMS: 'fixture-private-sentinel' } }
  return { root, home, git, write, options }
}

test('exports only allowlisted committed source and public overlays, without owner content or history', () => {
  const { write, options } = fixture()
  write('site/module.ts', 'fixture-private-sentinel in an uncommitted edit\n')
  const result = exportEngine(options)
  assert.equal(result.written, true)
  assert.equal(fs.readFileSync(path.join(result.output, 'site/module.ts'), 'utf8'), 'export const publicValue = 1\n')
  assert.equal(fs.readFileSync(path.join(result.output, 'README.md'), 'utf8'), '# Generic public documentation\n')
  assert.equal(fs.readFileSync(path.join(result.output, 'AGENTS.md'), 'utf8'), '# Generic engine instructions\n')
  assert.equal(fs.readFileSync(path.join(result.output, '.github/workflows/pr-agent.yml'), 'utf8'), 'name: Public engine review\non: workflow_dispatch\njobs: {}\n')
  for (const rel of ['content', 'user-content', 'site/i18n', 'site/docs/public/private.json', '.git']) assert.equal(fs.existsSync(path.join(result.output, rel)), false, rel)
  assert.ok(fs.existsSync(path.join(result.output, 'scripts/privacy/ENGINE_REPO')))
  assert.ok(fs.existsSync(path.join(result.output, 'templates/demo-content/lectures/en/example/L01.md')))
  assert.ok(!fs.readFileSync(path.join(result.output, 'engine-export.json'), 'utf8').includes('private.md'))
})

for (const [name, privateRoot, source] of [
  ['README', 'docs/engine-root', 'docs/engine-root/README.md'],
  ['AGENTS', 'docs/authoring', 'docs/authoring/AGENTS.engine.md'],
  ['workflow', 'docs/engine-root/.github/workflows', 'docs/engine-root/.github/workflows/pr-agent.yml'],
]) {
  test(`refuses a private overlay source before renaming it: ${name}`, () => {
    const { home, git, write, options } = fixture()
    // Ordinary wording has neither secret-shaped tokens nor a registered private term.
    write(source, 'This wording belongs only to the site owner\n')
    git('add', source)
    git('commit', '-qm', 'synthetic owner content overlaps an overlay source')
    assert.throws(() => exportEngine({ ...options, env: { CONTENT_DIR: privateRoot, LECTURE_PRIVACY_TERMS: '' } }), /private source/)
    assert.equal(fs.existsSync(options.outDir), false)
    assert.deepEqual(fs.readdirSync(home), ['source'])

    // The same boundary remains after a one-command root environment setting is gone.
    write(`${privateRoot}/site.config.ts`, 'export default {}\n')
    git('add', `${privateRoot}/site.config.ts`)
    git('commit', '-qm', 'synthetic content package marker')
    assert.throws(() => exportEngine({ ...options, env: { LECTURE_PRIVACY_TERMS: '' } }), /private source/)
    assert.equal(fs.existsSync(options.outDir), false)
    assert.deepEqual(fs.readdirSync(home), ['source'])
  })
}

test('dry run and a rejected secret leave no output directory', () => {
  const { git, write, options } = fixture()
  assert.equal(exportEngine({ ...options, dryRun: true }).written, false)
  assert.equal(fs.existsSync(options.outDir), false)
  write('site/module.ts', 'fixture-private-sentinel\n')
  git('add', 'site/module.ts')
  git('commit', '-qm', 'private bytes in public path')
  assert.throws(() => exportEngine(options), /privacy finding/)
  assert.equal(fs.existsSync(options.outDir), false)
})

test('missing public overlays cannot fall back to private root documents', () => {
  const { git, options } = fixture()
  git('rm', '-q', 'docs/engine-root/README.md')
  git('commit', '-qm', 'missing public template')
  assert.throws(() => exportEngine(options), /ordinary Git source file/)
  assert.equal(fs.existsSync(options.outDir), false)
})

test('refuses an existing destination and destinations inside the source repository', () => {
  const { root, home, options } = fixture()
  assert.throws(() => exportEngine({ ...options, outDir: path.join(root, 'exported') }), /outside/)
  assert.throws(() => exportEngine({ ...options, outDir: home }), /new and outside/)
})

test('refuses allowlisted symlinks and never reads their external targets', { skip: process.platform === 'win32' }, () => {
  const { root, home, git, options } = fixture()
  const outside = path.join(home, 'outside')
  fs.writeFileSync(outside, 'fixture-private-sentinel\n')
  fs.symlinkSync(outside, path.join(root, 'site/asset.png'))
  git('add', 'site/asset.png')
  git('commit', '-qm', 'linked fixture')
  assert.throws(() => exportEngine(options), /ordinary Git source file/)
  assert.equal(fs.existsSync(options.outDir), false)
  assert.equal(fs.readFileSync(outside, 'utf8'), 'fixture-private-sentinel\n')
})

test('configured in-repository content roots are excluded even beneath a normally public directory', () => {
  const { git, write, options } = fixture()
  write('site/owner-root/i18n/en.json', '{"private":"fixture-private-sentinel"}\n')
  git('add', 'site/owner-root/i18n/en.json')
  git('commit', '-qm', 'custom owner root')
  const result = exportEngine({ ...options, env: { ...options.env, CONTENT_DIR: 'site/owner-root' } })
  assert.equal(fs.existsSync(path.join(result.output, 'site/owner-root')), false)
})

test('a content package stays excluded when its one-command root setting is no longer present', () => {
  const { git, write, options } = fixture()
  write('site/owner-root/groups.ts', 'export default []\n')
  write('site/owner-root/i18n/en.json', '{"plain":"ordinary translated wording"}\n')
  git('add', 'site/owner-root')
  git('commit', '-qm', 'custom package markers')
  const result = exportEngine(options)
  assert.equal(fs.existsSync(path.join(result.output, 'site/owner-root')), false)
})

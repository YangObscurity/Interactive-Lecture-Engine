import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, test } from 'node:test'
import { contentRoots, localContentPaths, loadAllowlist, pathAllowed, scanEntries } from './scan.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = []
afterEach(() => { for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lecture-privacy-boundary-'))
  fixtures.push(root)
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  git('config', 'user.name', 'Example Contributor')
  git('config', 'user.email', 'contributor@example.invalid')
  const write = (name, value) => {
    const target = path.join(root, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, value)
  }
  for (const name of ['scan.mjs', 'install-hook.mjs']) write(`scripts/privacy/${name}`, fs.readFileSync(path.join(here, name)))
  write('scripts/privacy/engine-paths.txt', 'site/\nscripts/\nREADME.md\n')
  write('README.md', '# Example engine\n')
  git('add', '.')
  git('commit', '-qm', 'initial')
  const base = git('rev-parse', 'HEAD')
  const scan = (args, input = '') => spawnSync(process.execPath, ['scripts/privacy/scan.mjs', ...args, '--json'], {
    cwd: root, input, encoding: 'utf8',
    env: { ...process.env, LECTURE_PRIVACY_TERMS: 'fixture-private-sentinel', LECTURE_PRIVACY_TERMS_FILE: '', LECTURE_CONTENT_DIR: '', CONTENT_DIR: '' },
  })
  return { root, git, write, scan, base }
}

test('engine boundaries reject private roots, local overrides and generated public assets', () => {
  const allow = loadAllowlist()
  for (const name of ['content/i18n/en.json', 'user-content/i18n/en.json', 'site/i18n/en.json', 'site/site-texts.json', 'site/access.json',
    'site/docs/public/user-image.png', 'site/docs/public/lecture_catalog.json', 'site/docs/en/lesson/L01.md',
    'site/docs/zh/lesson/L01.md', 'site/docs/.vitepress/dist/private.html', 'site/../content/secret.md', '.env.local',
    'server/credentials.json', 'server/database.sqlite', 'site/customer-backup.zip', 'site/certificate.p12']) {
    assert.equal(pathAllowed(name, allow), false, name)
  }
  for (const name of ['site/docs/.vitepress/i18n/en.ts', 'site/docs/public/favicon.svg', 'site/docs/en/[group]/index.md',
    'site/docs/zh/[group]/index.md', 'templates/demo-content/lectures/en/log/L01.md', '.env.example']) {
    assert.equal(pathAllowed(name, allow), true, name)
  }
  assert.equal(pathAllowed('site/customer/lectures/L01.md', ['site/'], ['site/customer']), false)
})

test('configured local content roots are denied, including dotenv configuration', () => {
  const { root, write } = fixture()
  write('.env.local', 'LECTURE_CONTENT_DIR="site/customer"\n')
  assert.deepEqual(localContentPaths({ repoRoot: root, env: {} }).sort(), ['content', 'site/customer', 'user-content'])
  assert.ok(localContentPaths({ repoRoot: root, env: { CONTENT_DIR: 'site/alias-root' } }).includes('site/alias-root'))
  assert.ok(contentRoots({ repoRoot: root, env: { LECTURE_CONTENT_DIR: '../outside' } }).includes(path.resolve(root, '../outside')))
  assert.ok(!localContentPaths({ repoRoot: root, env: { LECTURE_CONTENT_DIR: '../outside' } }).some((entry) => entry.includes('outside')))
  assert.ok(!localContentPaths({ repoRoot: root, env: { LECTURE_CONTENT_DIR: 'templates/demo-content' } }).includes('templates/demo-content'))
})

test('--tracked and --staged inspect staged bytes even when the worktree is clean', () => {
  const { write, git, scan } = fixture()
  write('site/notes.txt', 'fixture-private-sentinel\n')
  git('add', 'site/notes.txt')
  write('site/notes.txt', 'clean replacement that has not been staged\n')
  for (const mode of ['--tracked', '--staged']) {
    const result = scan([mode])
    assert.equal(result.status, 1)
    assert.ok(JSON.parse(result.stdout).hits.some((hit) => hit.file === 'site/notes.txt' && hit.rule === 'personal-term'))
    assert.ok(!result.stdout.includes('fixture-private-sentinel'))
  }
})

test('--revision inspects immutable committed bytes instead of the current index or worktree', () => {
  const { write, git, scan } = fixture()
  write('site/notes.txt', 'fixture-private-sentinel\n')
  git('add', 'site/notes.txt')
  git('commit', '-qm', 'add example fixture')
  write('site/notes.txt', 'clean\n')
  git('add', 'site/notes.txt')
  const result = scan(['--revision', 'HEAD'])
  assert.equal(result.status, 1)
  assert.ok(JSON.parse(result.stdout).hits.some((hit) => hit.file === 'site/notes.txt'))
})

test('--pre-push catches private content added then removed in the outgoing history', () => {
  const { write, git, scan, base } = fixture()
  write('content/i18n/en.json', '{"message":"example"}\n')
  git('add', 'content/i18n/en.json')
  git('commit', '-qm', 'add private fixture')
  git('rm', '-q', 'content/i18n/en.json')
  git('commit', '-qm', 'remove private fixture')
  const head = git('rev-parse', 'HEAD')
  assert.equal(scan(['--revision', 'HEAD']).status, 0)
  for (const remote of [base, '0'.repeat(40)]) {
    const result = scan(['--pre-push'], `refs/heads/topic ${head} refs/heads/topic ${remote}\n`)
    assert.equal(result.status, 1)
    assert.ok(JSON.parse(result.stdout).hits.some((hit) => hit.file === 'content/i18n/en.json'))
  }
})

test('--pre-push permits a clean contribution and a ref deletion', () => {
  const { write, git, scan, base } = fixture()
  write('site/module.ts', 'export const value = 1\n')
  git('add', 'site/module.ts')
  git('commit', '-qm', 'add module')
  const head = git('rev-parse', 'HEAD')
  assert.equal(scan(['--pre-push'], `refs/heads/topic ${head} refs/heads/topic ${base}\n`).status, 0)
  assert.equal(scan(['--pre-push'], `(delete) ${'0'.repeat(40)} refs/heads/topic ${head}\n`).status, 0)
})

for (const transition of ['regular-to-symlink', 'gitlink-to-regular']) {
  test(`staged and outgoing type changes are blocked: ${transition}`, { skip: process.platform === 'win32' }, () => {
    const { root, write, git, scan, base: initial } = fixture()
    const rel = 'site/source.ts'
    const env = { ...process.env, CONTENT_DIR: '', LECTURE_CONTENT_DIR: '', LECTURE_PRIVACY_TERMS: 'fixture-private-sentinel', LECTURE_PRIVACY_TERMS_FILE: '' }
    write('scripts/privacy/ENGINE_REPO', 'engine\n')
    git('add', 'scripts/privacy/ENGINE_REPO')
    if (transition === 'regular-to-symlink') {
      write(rel, 'export const example = true\n')
      git('add', rel)
    } else {
      git('update-index', '--add', '--cacheinfo', `160000,${initial},${rel}`)
    }
    git('commit', '-qm', 'clean type-change baseline')
    const base = git('rev-parse', 'HEAD')
    const installed = spawnSync(process.execPath, ['scripts/privacy/install-hook.mjs', '--if-engine'], { cwd: root, encoding: 'utf8', env })
    assert.equal(installed.status, 0, installed.stderr)
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'lecture-privacy-type-remote-'))
    fixtures.push(target)
    execFileSync('git', ['init', '--bare', '-q', target], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', target)
    const firstPush = spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/contribution'], { cwd: root, encoding: 'utf8', env })
    assert.equal(firstPush.status, 0, firstPush.stdout + firstPush.stderr)

    const rule = transition === 'regular-to-symlink' ? 'symlink-not-allowed' : 'personal-term'
    if (transition === 'regular-to-symlink') {
      fs.unlinkSync(path.join(root, rel))
      fs.symlinkSync('../owner-fixture.txt', path.join(root, rel))
    } else {
      write(rel, 'fixture-private-sentinel\n')
    }
    git('add', rel)
    assert.equal(git('diff', '--cached', '--name-status', '--', rel), `T\t${rel}`)
    const staged = scan(['--staged'])
    assert.equal(staged.status, 1, staged.stdout + staged.stderr)
    assert.ok(JSON.parse(staged.stdout).hits.some((hit) => hit.file === rel && hit.rule === rule))
    const commit = spawnSync('git', ['commit', '-qm', 'must reject this type change'], { cwd: root, encoding: 'utf8', env })
    assert.notEqual(commit.status, 0)
    assert.ok((commit.stdout + commit.stderr).includes(rule))
    assert.equal(git('rev-parse', 'HEAD'), base)

    // Only the synthetic fixture bypasses commit once, so the separate outgoing-history gate is exercised.
    const emptyHooks = path.join(root, '.test-empty-hooks')
    fs.mkdirSync(emptyHooks)
    git('-c', `core.hooksPath=${emptyHooks}`, 'commit', '-qm', 'type-change history fixture')
    const head = git('rev-parse', 'HEAD')
    const outgoing = scan(['--pre-push'], `refs/heads/contribution ${head} refs/heads/contribution ${base}\n`)
    assert.equal(outgoing.status, 1, outgoing.stdout + outgoing.stderr)
    assert.ok(JSON.parse(outgoing.stdout).hits.some((hit) => hit.file === rel && hit.rule === rule))
    const push = spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/contribution'], { cwd: root, encoding: 'utf8', env })
    assert.notEqual(push.status, 0)
    assert.ok((push.stdout + push.stderr).includes(rule))
    const remoteHead = execFileSync('git', ['--git-dir', target, 'rev-parse', 'refs/heads/contribution'], { encoding: 'utf8' }).trim()
    assert.equal(remoteHead, base)
  })
}

test('symlinks are rejected before extension-based binary skipping or file reading', () => {
  let read = false
  const hits = scanEntries([{ rel: 'site/photo.png', mode: '120000', read: () => { read = true; return Buffer.from('unused') } }],
    { terms: [], allowlist: ['site/'], checkPaths: true })
  assert.equal(read, false)
  assert.equal(hits[0].rule, 'symlink-not-allowed')
})

test('--dir refuses external directory links and loops without following them', { skip: process.platform === 'win32' }, () => {
  const { root, write, scan } = fixture()
  write('outside/private.txt', 'fixture-private-sentinel\n')
  fs.mkdirSync(path.join(root, 'dist'))
  fs.symlinkSync('../outside', path.join(root, 'dist', 'external'))
  fs.symlinkSync('.', path.join(root, 'dist', 'loop'))
  const result = scan(['--dir', 'dist'])
  assert.equal(result.status, 1)
  assert.deepEqual(JSON.parse(result.stdout).hits.map((hit) => hit.rule), ['symlink-not-allowed', 'symlink-not-allowed'])
  assert.ok(!result.stdout.includes('private.txt'))
})

test('push hook preserves an existing hook and gives both consumers the same stdin', { skip: process.platform === 'win32' }, () => {
  const { root, write, git, base } = fixture()
  write('site/notes.txt', 'fixture-private-sentinel\n')
  git('add', 'site/notes.txt')
  git('commit', '-qm', 'fixture before hook installation')
  const head = git('rev-parse', 'HEAD')
  write('.git/hooks/pre-push', '#!/bin/sh\ncat > /dev/null\n')
  fs.chmodSync(path.join(root, '.git/hooks/pre-push'), 0o755)
  const install = spawnSync(process.execPath, ['scripts/privacy/install-hook.mjs'], { cwd: root, encoding: 'utf8' })
  assert.equal(install.status, 0, install.stderr)
  assert.ok(fs.existsSync(path.join(root, '.git/hooks/pre-push.local')))
  assert.ok(fs.existsSync(path.join(root, '.git/hooks/pre-commit')))
  const result = spawnSync('sh', ['.git/hooks/pre-push', 'origin', 'https://example.invalid/repository'], {
    cwd: root, encoding: 'utf8', input: `refs/heads/topic ${head} refs/heads/topic ${base}\n`,
    env: { ...process.env, LECTURE_PRIVACY_TERMS: 'fixture-private-sentinel', LECTURE_CONTENT_DIR: '' },
  })
  assert.equal(result.status, 1)
  assert.ok(result.stdout.includes('personal-term'))
})

test('invalid scan arguments fail closed without disclosing local paths', () => {
  const { scan } = fixture()
  const result = scan(['--dir', '/not-a-real-private-path'])
  assert.equal(result.status, 2)
  assert.ok(!result.stderr.includes('/not-a-real-private-path'))
})

test('automatic hook setup skips a source archive without its own Git repository', () => {
  const { root, write } = fixture()
  fs.rmSync(path.join(root, '.git'), { recursive: true })
  write('scripts/privacy/ENGINE_REPO', 'engine\n')
  const result = spawnSync(process.execPath, ['scripts/privacy/install-hook.mjs', '--if-engine'], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.equal(fs.existsSync(path.join(root, '.git')), false)
})

test('automatic hook setup leaves an unmarked private repository and its tracked content unchanged', () => {
  const { root, write, git } = fixture()
  write('content/i18n/en.json', '{"plain":"site-owned example"}\n')
  git('add', 'content/i18n/en.json')
  git('commit', '-qm', 'existing private repository content')
  const original = '#!/bin/sh\nexit 0\n'
  write('.git/hooks/pre-commit', original)
  fs.chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o755)
  const result = spawnSync(process.execPath, ['scripts/privacy/install-hook.mjs', '--if-engine'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CONTENT_DIR: '', LECTURE_CONTENT_DIR: '' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(fs.readFileSync(path.join(root, '.git/hooks/pre-commit'), 'utf8'), original)
  assert.equal(fs.existsSync(path.join(root, '.git/hooks/pre-push')), false)
  assert.equal(git('ls-files', '--', 'content/i18n/en.json'), 'content/i18n/en.json')
  write('content/i18n/en.json', '{"plain":"normal private maintenance"}\n')
  git('add', '-A')
  git('commit', '-qm', 'private maintenance keeps existing Git semantics')
})

test('automatic engine hooks ignore local content and block private history for every selected remote', { skip: process.platform === 'win32' }, () => {
  const { root, write, git, scan } = fixture()
  write('scripts/privacy/ENGINE_REPO', 'engine\n')
  write('.gitignore', fs.readFileSync(path.join(here, 'engine.gitignore')))
  const env = { ...process.env, CONTENT_DIR: '', LECTURE_CONTENT_DIR: '', LECTURE_PRIVACY_TERMS: 'fixture-private-sentinel', LECTURE_PRIVACY_TERMS_FILE: '' }
  const installed = spawnSync(process.execPath, ['scripts/privacy/install-hook.mjs', '--if-engine'], { cwd: root, encoding: 'utf8', env })
  assert.equal(installed.status, 0, installed.stderr)
  for (const name of ['pre-commit', 'pre-push']) {
    assert.ok(fs.existsSync(path.join(root, '.git/hooks', name)))
    assert.ok(fs.statSync(path.join(root, '.git/hooks', name)).mode & 0o111)
  }
  write('user-content/i18n/en.json', '{"plain":"site-owned example"}\n')
  assert.equal(git('check-ignore', 'user-content/i18n/en.json'), 'user-content/i18n/en.json')
  git('add', '-f', 'user-content/i18n/en.json')
  const commit = spawnSync('git', ['commit', '-qm', 'must be refused'], { cwd: root, encoding: 'utf8', env })
  assert.notEqual(commit.status, 0)
  assert.match(commit.stdout + commit.stderr, /path-not-allowed/)
  // Deliberately bypass the commit hook only inside this synthetic fixture to test the independent push gate.
  const emptyHooks = path.join(root, '.test-empty-hooks')
  fs.mkdirSync(emptyHooks)
  git('-c', `core.hooksPath=${emptyHooks}`, 'commit', '-qm', 'historical private fixture')
  git('rm', '-q', 'user-content/i18n/en.json')
  git('commit', '-qm', 'remove historical private fixture')
  assert.equal(scan(['--revision', 'HEAD']).status, 0)
  for (const name of ['origin', 'upstream', 'personal']) {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'lecture-privacy-remote-'))
    fixtures.push(target)
    execFileSync('git', ['init', '--bare', '-q', target], { stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', name, target)
    const push = spawnSync('git', ['push', name, 'HEAD:refs/heads/contribution'], { cwd: root, encoding: 'utf8', env })
    assert.notEqual(push.status, 0, name)
    assert.match(push.stdout + push.stderr, /user-content\/i18n\/en\.json/, name)
    const remoteRef = spawnSync('git', ['--git-dir', target, 'show-ref', '--verify', '--quiet', 'refs/heads/contribution'])
    assert.notEqual(remoteRef.status, 0, `${name} received no ref`)
  }
})

test('hook installation refuses tracked owner content without changing hooks', () => {
  const { root, write, git } = fixture()
  write('user-content/i18n/en.json', '{}\n')
  git('add', 'user-content/i18n/en.json')
  const result = spawnSync(process.execPath, ['scripts/privacy/install-hook.mjs'], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 3)
  assert.equal(fs.existsSync(path.join(root, '.git/hooks/pre-commit')), false)
  assert.equal(fs.existsSync(path.join(root, '.git/hooks/pre-push')), false)
})

test('a custom content package is recognized after its temporary environment variable is gone', () => {
  const { write, git, scan } = fixture()
  write('site/custom/groups.ts', 'export default []\n')
  write('site/custom/i18n/en.json', '{"plain":"ordinary site copy"}\n')
  git('add', 'site/custom')
  git('commit', '-qm', 'content fixture')
  write('site/custom/i18n/en.json', '{"plain":"changed site copy"}\n')
  git('add', 'site/custom/i18n/en.json')
  const result = scan(['--staged'])
  assert.equal(result.status, 1)
  assert.ok(JSON.parse(result.stdout).hits.some((hit) => hit.file === 'site/custom/i18n/en.json' && hit.rule === 'path-not-allowed'))
})

test('dotenv quoted content root with inline comment is added to privateRoots', () => {
  const { root, write, git, scan } = fixture()
  write('.env', 'CONTENT_DIR="site/customer" # inline note\n')
  write('site/customer/i18n/en.json', '{"plain":"ordinary site copy"}\n')
  git('add', '-f', 'site/customer/i18n/en.json')
  const result = scan(['--staged'])
  assert.equal(result.status, 1)
  assert.ok(JSON.parse(result.stdout).hits.some((hit) => hit.file === 'site/customer/i18n/en.json' && hit.rule === 'path-not-allowed'))
  assert.ok(fs.existsSync(path.join(root, '.env')))
})

test('pre-push handles unknown non-zero remote commit without failing closed with exit 2', () => {
  const { git, write, scan } = fixture()
  write('scripts/privacy/ENGINE_REPO', 'engine\n')
  git('add', 'scripts/privacy/ENGINE_REPO')
  git('commit', '-qm', 'clean engine baseline')
  const head = git('rev-parse', 'HEAD')
  const unknownRemote = 'f'.repeat(40)
  const result = scan(['--pre-push'], `refs/heads/main ${head} refs/heads/main ${unknownRemote}\n`)
  assert.equal(result.status, 0, result.stderr || result.stdout)
})

test('deleting a custom content-root marker in the same commit or stage still blocks sibling user files', () => {
  const { write, git, scan } = fixture()
  write('site/custom/groups.ts', 'export default []\n')
  write('site/custom/i18n/en.json', '{"plain":"ordinary site copy"}\n')
  git('add', 'site/custom')
  git('commit', '-qm', 'initial custom package')
  const base = git('rev-parse', 'HEAD')

  // Same staged change: delete marker and modify sibling file
  git('rm', '-q', 'site/custom/groups.ts')
  write('site/custom/i18n/en.json', '{"plain":"updated site copy"}\n')
  git('add', 'site/custom/i18n/en.json')
  const staged = scan(['--staged'])
  assert.equal(staged.status, 1)
  assert.ok(JSON.parse(staged.stdout).hits.some((hit) => hit.file === 'site/custom/i18n/en.json' && hit.rule === 'path-not-allowed'))

  // Same pushed commit: delete marker and modify sibling file
  git('commit', '-qm', 'remove marker while updating sibling')
  const head = git('rev-parse', 'HEAD')
  const pushed = scan(['--pre-push'], `refs/heads/main ${head} refs/heads/main ${base}\n`)
  assert.equal(pushed.status, 1)
  assert.ok(JSON.parse(pushed.stdout).hits.some((hit) => hit.file === 'site/custom/i18n/en.json' && hit.rule === 'path-not-allowed'))
})

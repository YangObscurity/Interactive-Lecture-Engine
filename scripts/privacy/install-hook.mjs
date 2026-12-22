#!/usr/bin/env node
/**
 * scripts/privacy/install-hook.mjs — install the engine repository's pre-commit and pre-push privacy gates.
 *
 * The commit hook reads the index; the push hook reads every outgoing commit, including earlier additions later deleted.
 * Existing hooks are preserved as <hook>.local and run first. The push input is saved once and supplied to both hooks.
 * --if-engine is safe for npm prepare: it skips a checkout without scripts/privacy/ENGINE_REPO.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { localContentPaths } from './scan.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()

export const HOOK = `#!/bin/sh
# installed by scripts/privacy/install-hook.mjs: refuse commits that would put personal content into the engine
set -eu
here="$(dirname "$0")"
if [ -x "$here/pre-commit.local" ]; then "$here/pre-commit.local" "$@" || exit $?; fi
root="$(git rev-parse --show-toplevel)"
exec node "$root/scripts/privacy/scan.mjs" --staged
`

export const PUSH_HOOK = `#!/bin/sh
# installed by scripts/privacy/install-hook.mjs: inspect the exact commits Git is about to publish
set -eu
here="$(dirname "$0")"
input="$(mktemp "\${TMPDIR:-/tmp}/lecture-privacy-push.XXXXXX")"
trap 'rm -f "$input"' EXIT HUP INT TERM
cat > "$input"
if [ -x "$here/pre-push.local" ]; then "$here/pre-push.local" "$@" < "$input" || exit $?; fi
root="$(git rev-parse --show-toplevel)"
node "$root/scripts/privacy/scan.mjs" --pre-push < "$input"
`

function main() {
  if (process.argv.includes('--if-engine') && !fs.existsSync(path.join(repo, 'scripts', 'privacy', 'ENGINE_REPO'))) return
  try {
    if (git(['rev-parse', '--show-toplevel']) !== repo) {
      if (process.argv.includes('--if-engine')) return
      throw new Error('The engine must be the repository root')
    }
  } catch {
    if (process.argv.includes('--if-engine')) return
    console.error('[privacy-hook] initialize the engine Git repository before installing hooks')
    process.exit(3)
  }
  if (localContentPaths({ repoRoot: repo }).some((root) => !root || git(['ls-files', '--', root]).length > 0)) {
    console.error('[privacy-hook] this repository tracks owner content: install the hook only in the engine repository')
    process.exit(3)
  }
  let hooksDir = ''
  try {
    hooksDir = git(['config', '--get', 'core.hooksPath'])
  } catch {
    hooksDir = ''
  }
  hooksDir = hooksDir ? path.resolve(repo, hooksDir) : path.resolve(repo, git(['rev-parse', '--git-common-dir']), 'hooks')
  fs.mkdirSync(hooksDir, { recursive: true })
  const hooks = [['pre-commit', HOOK], ['pre-push', PUSH_HOOK]]
  // Validate both names before writing either one. Existing non-managed hooks are never overwritten.
  for (const [name, source] of hooks) {
    const target = path.join(hooksDir, name)
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      console.error(`[privacy-hook] ${name} is a symlink; keep its target and configure the gate explicitly`)
      process.exit(3)
    }
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') === source) continue
    const current = fs.readFileSync(target, 'utf8')
    const managed = current.includes('# installed by scripts/privacy/install-hook.mjs:')
    if (!managed && fs.existsSync(`${target}.local`)) {
      console.error(`[privacy-hook] ${name} and its local backup both exist; merge them before installation`)
      process.exit(3)
    }
  }
  for (const [name, source] of hooks) {
    const target = path.join(hooksDir, name)
    if (fs.existsSync(target)) {
      const current = fs.readFileSync(target, 'utf8')
      if (current !== source && !current.includes('# installed by scripts/privacy/install-hook.mjs:')) fs.renameSync(target, `${target}.local`)
    }
    fs.writeFileSync(target, source, { encoding: 'utf8', mode: 0o755 })
    fs.chmodSync(target, 0o755)
    console.log(`[privacy-hook] installed ${name}`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

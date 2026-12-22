#!/usr/bin/env node
/** Export a reviewed engine snapshot. Never copy the working tree or its Git history. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPO_ROOT, inferContentRoots, loadAllowlist, loadTerms, localContentPaths, pathAllowed, privatePathReason, scanEntries } from './scan.mjs'

const ROOT_OVERLAYS = {
  'AGENTS.md': 'docs/authoring/AGENTS.engine.md',
  '.gitignore': 'scripts/privacy/engine.gitignore',
  'README.md': 'docs/engine-root/README.md',
  'README.en.md': 'docs/engine-root/README.en.md',
  'CONTRIBUTING.md': 'docs/engine-root/CONTRIBUTING.md',
  'SECURITY.md': 'docs/engine-root/SECURITY.md',
  'CODE_OF_CONDUCT.md': 'docs/engine-root/CODE_OF_CONDUCT.md',
  'CODE_OF_CONDUCT.en.md': 'docs/engine-root/CODE_OF_CONDUCT.en.md',
  'LICENSE': 'docs/engine-root/LICENSE',
}

function inside(parent, candidate) {
  const rel = path.relative(parent, candidate)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

export function exportEngine({ repoRoot = REPO_ROOT, revision = 'HEAD', outDir, dryRun = false, env = process.env } = {}) {
  const root = fs.realpathSync(repoRoot)
  if (!outDir || revision.startsWith('-')) throw new Error('Specify a new external output directory and a Git revision')
  const requested = path.resolve(outDir)
  const parent = fs.realpathSync(path.dirname(requested))
  const output = path.join(parent, path.basename(requested))
  if (inside(root, output) || fs.existsSync(output)) throw new Error('Output must be new and outside the source repository')
  const git = (args, encoding = 'utf8') => execFileSync('git', args, {
    cwd: root, encoding, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
  })
  const commit = git(['rev-parse', '--verify', `${revision}^{commit}`]).trim()
  const tree = new Map(git(['ls-tree', '-rz', '--full-tree', commit]).split('\0').filter(Boolean).map((record) => {
    const tab = record.indexOf('\t')
    const [mode, , object] = record.slice(0, tab).split(' ')
    return [record.slice(tab + 1), { mode, object }]
  }))
  const allowlist = loadAllowlist(root)
  if (!allowlist.length) throw new Error('The engine allowlist is missing')
  const privateRoots = [...localContentPaths({ repoRoot: root, env }), ...inferContentRoots([...tree.keys()].map((rel) => ({ rel })))]
  const selected = new Map()
  const engineSnapshot = tree.has('scripts/privacy/ENGINE_REPO')
  const add = (rel, source) => {
    // Public overlays may have a different output name; renaming must not erase the source's private boundary.
    if (privatePathReason(source, privateRoots)) throw new Error(`Export refuses a private source for ${rel}`)
    if (!pathAllowed(rel, allowlist, privateRoots)) throw new Error(`Export policy refuses ${rel}`)
    const entry = tree.get(source)
    if (!entry || !['100644', '100755'].includes(entry.mode)) throw new Error(`Export requires an ordinary Git source file: ${rel}`)
    selected.set(rel, { ...entry, bytes: git(['cat-file', 'blob', entry.object], null) })
  }
  for (const rel of tree.keys()) {
    if (Object.hasOwn(ROOT_OVERLAYS, rel) || rel === 'engine-export.json' || rel === 'scripts/privacy/ENGINE_REPO') continue
    if (!engineSnapshot && rel === '.github/workflows/pr-agent.yml') continue
    if (pathAllowed(rel, allowlist, privateRoots)) add(rel, rel)
  }
  for (const [rel, source] of Object.entries(ROOT_OVERLAYS)) add(rel, tree.has(source) ? source : engineSnapshot ? rel : source)
  // Engine-specific workflow templates replace the private repository's corresponding workflow.
  for (const rel of tree.keys()) {
    if (rel.startsWith('docs/engine-root/.github/')) add(rel.slice('docs/engine-root/'.length), rel)
  }
  const marker = Buffer.from('engine\n')
  selected.set('scripts/privacy/ENGINE_REPO', { mode: '100644', bytes: marker })
  const entries = [...selected].map(([rel, entry]) => ({ rel, mode: entry.mode, read: () => entry.bytes }))
  const hits = scanEntries(entries, { terms: loadTerms({ repoRoot: root, env }), allowlist, privateRoots, checkPaths: true })
  if (hits.length) {
    const error = new Error(`Export blocked by ${hits.length} privacy finding(s); no files were written`)
    error.findings = hits
    throw error
  }
  const manifest = {
    version: 1,
    sourceCommit: commit,
    files: [...selected].sort(([a], [b]) => a.localeCompare(b)).map(([name, entry]) => ({
      path: name, sha256: createHash('sha256').update(entry.bytes).digest('hex'), bytes: entry.bytes.length,
    })),
  }
  if (dryRun) return { output, files: selected.size, manifest, written: false }
  const staging = fs.mkdtempSync(path.join(parent, '.lecture-engine-export-'))
  try {
    for (const [rel, entry] of selected) {
      const target = path.join(staging, rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, entry.bytes, { mode: entry.mode === '100755' ? 0o755 : 0o644 })
    }
    fs.writeFileSync(path.join(staging, 'engine-export.json'), JSON.stringify(manifest, null, 2) + '\n')
    if (fs.existsSync(output)) throw new Error('Output appeared during export; refusing to replace it')
    fs.renameSync(staging, output)
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
  return { output, files: selected.size, manifest, written: true }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const options = { dryRun: args.includes('--dry-run') }
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--out') options.outDir = args[++i]
      else if (args[i] === '--revision') options.revision = args[++i]
      else if (args[i] !== '--dry-run') throw new Error('Unknown option')
    }
    const result = exportEngine(options)
    console.log(`[engine-export] ${result.files} selected source file(s); ${result.written ? 'written to the new output directory' : 'dry run, nothing written'}`)
  } catch (error) {
    for (const hit of error.findings ?? []) console.error(`${hit.file}:${hit.line} ${hit.rule}`)
    console.error('[engine-export] export refused; review the selected revision, privacy policy, and output directory')
    process.exitCode = 1
  }
}

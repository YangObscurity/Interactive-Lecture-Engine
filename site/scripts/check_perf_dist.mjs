#!/usr/bin/env node
/**
 * scripts/check_perf_dist.mjs - Verifies Phase 2 static bundle & dist-budget gates (G1-G5).
 *
 * Usage:
 *   node scripts/check_perf_dist.mjs [--dist <dir>] [--reader-default] [--json]
 *
 * Exit codes:
 *   0 - all G1-G5 gates pass
 *   1 - one or more gates failed
 *   2 - dist directory missing or unreadable
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SITE_DIR = path.resolve(__dirname, '..')

const argv = process.argv.slice(2)
const distIdx = argv.indexOf('--dist')
const DIST = path.resolve(
  distIdx > -1 && argv[distIdx + 1]
    ? argv[distIdx + 1]
    : path.join(SITE_DIR, 'docs', '.vitepress', 'dist'),
)
const READER_DEFAULT = argv.includes('--reader-default')
const JSON_OUT = argv.includes('--json')

const LIMITS = {
  themeJsRaw: 420_000,
  themeJsGz9: 145_000,
  jsChunkCount: 200,
  totalJsRaw: 9_500_000,
  styleCssRaw: READER_DEFAULT ? 420_000 : 635_000,
  styleCssGz9: 156_000,
  siteDataBytes: 18_643,
}

const UNUSED_SHIKI_GRAMMARS = [
  'emacs-lisp',
  'wolfram',
  'objective-cpp',
  'angular-ts',
  'mdx',
  'jsx',
  'tsx',
]

const FORBIDDEN_MODULEPRELOAD_TOKENS = [
  'dompurify',
  'purify',
  'MarkdownRenderer',
  'shiki',
  'katex',
  'echartsDeps',
  'mermaid',
  'wavedrom',
  'photoswipe',
]

const TARGET_HTML_ROUTES = ['index.html', 'mea/index.html', 'mea/L01.html']

function broken(msg) {
  console.error(`[perf-dist] GATE BROKEN: ${msg}`)
  process.exit(2)
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function walkJs(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJs(full, out)
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

function walkHtml(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkHtml(full, base, out)
    else if (entry.name.endsWith('.html')) out.push(path.relative(base, full).replace(/\\/g, '/'))
  }
  return out
}

function gz9Size(buf) {
  return zlib.gzipSync(buf, { level: 9 }).length
}

function parseSiteDataBytes(html) {
  const match = /window\.__VP_SITE_DATA__\s*=\s*JSON\.parse\(("(?:[^"\\]|\\.)*")\)/.exec(html)
  if (!match) return null
  const jsonStr = JSON.parse(match[1])
  return Buffer.byteLength(jsonStr, 'utf8')
}

function extractModulePreloads(html) {
  const hrefs = []
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0]
    if (!/\brel=["']modulepreload["']/i.test(tag)) continue
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag)
    if (hrefMatch) hrefs.push(hrefMatch[1])
  }
  return hrefs
}

const failures = []
const fail = (gate, msg) => failures.push(`[${gate}] ${msg}`)

let themeFile = null
let themeRaw = 0
let themeGz9 = 0
let jsChunks = []
let allJsFiles = []
let totalJsRaw = 0
let wasmChunks = []
let unusedGrammarChunks = []
let canvasDataChunk = null
let seedDataChunk = null
let dashboardZhChunk = null
let dashboardEnChunk = null
let enCoreChunk = null
let styleFile = null
let styleRaw = 0
let styleGz9 = 0
let dbRuleHits = 0
let pswpRuleHits = 0
const htmlMetrics = {}
let htmlFileCount = 0

try {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    broken(`no build found at ${DIST} (run build first)`)
  }

  const assetsDir = path.join(DIST, 'assets')
  const chunksDir = path.join(assetsDir, 'chunks')
  if (!fs.existsSync(chunksDir)) broken(`missing chunks directory at ${chunksDir}`)

  const chunkFiles = fs.readdirSync(chunksDir)
  const assetFiles = fs.readdirSync(assetsDir)

  // ---- G1: theme.*.js raw & gz9 ----
  themeFile = chunkFiles.find((f) => /^theme\..+\.js$/.test(f)) ?? null
  let themeStr = ''

  if (!themeFile) {
    fail('G1', 'assets/chunks/theme.*.js not found')
  } else {
    const themeBuf = fs.readFileSync(path.join(chunksDir, themeFile))
    themeStr = themeBuf.toString('utf8')
    themeRaw = themeBuf.length
    themeGz9 = gz9Size(themeBuf)
    if (themeRaw > LIMITS.themeJsRaw) {
      fail('G1', `${themeFile} raw ${themeRaw} B > ${LIMITS.themeJsRaw} B`)
    }
    if (themeGz9 > LIMITS.themeJsGz9) {
      fail('G1', `${themeFile} gz9 ${themeGz9} B > ${LIMITS.themeJsGz9} B`)
    }
  }

  // ---- G2: chunk count, total JS raw, 0 wasm, 0 unused Shiki grammars ----
  jsChunks = chunkFiles.filter((f) => f.endsWith('.js'))
  allJsFiles = walkJs(assetsDir)
  totalJsRaw = allJsFiles.reduce((sum, p) => sum + fs.statSync(p).size, 0)
  wasmChunks = jsChunks.filter((f) => /^wasm\..+\.js$/.test(f))
  unusedGrammarChunks = jsChunks.filter((f) =>
    UNUSED_SHIKI_GRAMMARS.some((g) => new RegExp(`^${escapeRegExp(g)}\\..+\\.js$`).test(f)),
  )

  if (jsChunks.length > LIMITS.jsChunkCount) {
    fail('G2', `assets/chunks/*.js count ${jsChunks.length} > ${LIMITS.jsChunkCount}`)
  }
  if (totalJsRaw > LIMITS.totalJsRaw) {
    fail('G2', `total assets/**/*.js raw ${totalJsRaw} B > ${LIMITS.totalJsRaw} B`)
  }
  if (wasmChunks.length > 0) {
    fail('G2', `unexpected wasm chunks: ${wasmChunks.join(', ')}`)
  }
  if (unusedGrammarChunks.length > 0) {
    fail('G2', `unexpected unused Shiki grammar chunks: ${unusedGrammarChunks.join(', ')}`)
  }

  // ---- G3: dynamic splits & zero heavy modulepreloads ----
  const dashboardLeakMarkers = [
    'dsh.title',
    'dsh.modeLocal',
    'dsh.nav.gPersonal',
    'dsh.nav.overview',
    'dsh.gate.signinTitle',
    'dsh.common.previewChanges',
    '有未保存的改动',
    'Local author mode',
  ]
  const enCoreLeakMarkers = [
    'Previous lecture',
    'Next lecture',
    'Search lecture titles, sections or text',
    'Open the lecture engine dashboard',
  ]
  const curriculumLeakMarkers = [
    'curriculum.data',
    '误差与不确定度',
    '"mea-l01"',
  ]

  if (themeFile) {
    for (const marker of dashboardLeakMarkers) {
      if (themeStr.includes(marker)) fail('G3', `${themeFile} contains dashboard i18n marker "${marker}"`)
    }
    for (const marker of enCoreLeakMarkers) {
      if (themeStr.includes(marker)) fail('G3', `${themeFile} contains non-root en core marker "${marker}"`)
    }
    if (themeStr.includes('ALLOW_UNKNOWN_PROTOCOLS')) {
      fail('G3', `${themeFile} bundles DOMPurify (ALLOW_UNKNOWN_PROTOCOLS)`)
    }
    for (const marker of curriculumLeakMarkers) {
      if (themeStr.includes(marker)) fail('G3', `${themeFile} inlines curriculum.data marker "${marker}"`)
    }
  }

  canvasDataChunk = jsChunks.find((f) => /^canvas\.data\..+\.js$/.test(f)) ?? null
  seedDataChunk = jsChunks.find((f) => /^seed\.data\..+\.js$/.test(f)) ?? null
  dashboardZhChunk = jsChunks.find((f) => /^dashboard\.zh-CN\..+\.js$/.test(f)) ?? null
  dashboardEnChunk = jsChunks.find((f) => /^dashboard\.en\..+\.js$/.test(f)) ?? null
  enCoreChunk = jsChunks.find((f) => /^en\..+\.js$/.test(f)) ?? null

  if (!canvasDataChunk) fail('G3', 'missing async chunk canvas.data.*.js')
  if (!seedDataChunk) fail('G3', 'missing async chunk seed.data.*.js')
  if (!dashboardZhChunk) fail('G3', 'missing lazy i18n chunk dashboard.zh-CN.*.js')
  if (!dashboardEnChunk) fail('G3', 'missing lazy i18n chunk dashboard.en.*.js')
  if (!enCoreChunk) fail('G3', 'missing lazy i18n chunk en.*.js')

  // ---- G4: style.*.css raw, gz9, 0 .db- rules, 0 .pswp rules ----
  styleFile = assetFiles.find((f) => /^style\..+\.css$/.test(f)) ?? null

  if (!styleFile) {
    fail('G4', 'assets/style.*.css not found')
  } else {
    const styleBuf = fs.readFileSync(path.join(assetsDir, styleFile))
    const styleStr = styleBuf.toString('utf8')
    styleRaw = styleBuf.length
    styleGz9 = gz9Size(styleBuf)
    dbRuleHits = (styleStr.match(/\.db-[a-zA-Z0-9_-]+/g) ?? []).length
    pswpRuleHits = (styleStr.match(/\.pswp(?:\b|--|__)/g) ?? []).length

    if (styleRaw > LIMITS.styleCssRaw) {
      fail('G4', `${styleFile} raw ${styleRaw} B > ${LIMITS.styleCssRaw} B`)
    }
    if (styleGz9 > LIMITS.styleCssGz9) {
      fail('G4', `${styleFile} gz9 ${styleGz9} B > ${LIMITS.styleCssGz9} B`)
    }
    if (dbRuleHits > 0) {
      fail('G4', `${styleFile} contains ${dbRuleHits} .db- Dashboard rules (expected 0)`)
    }
    if (pswpRuleHits > 0) {
      fail('G4', `${styleFile} contains ${pswpRuleHits} .pswp PhotoSwipe rules (expected 0)`)
    }
  }

  // ---- G3 modulepreloads, G4 stylesheet preload & G5 __VP_SITE_DATA__ across ALL HTML routes ----
  const targetSet = new Set(TARGET_HTML_ROUTES)
  for (const rel of TARGET_HTML_ROUTES) {
    if (!fs.existsSync(path.join(DIST, rel))) {
      fail('G5', `missing target HTML route ${rel}`)
    }
  }

  const allHtmlRoutes = walkHtml(DIST)
  htmlFileCount = allHtmlRoutes.length
  const expectedStyleHref = styleFile ? `/assets/${styleFile}` : null
  const styleLinkRe = expectedStyleHref
    ? new RegExp(
        `<link\\b[^>]*\\brel=["']preload stylesheet["'][^>]*\\bhref=["']${escapeRegExp(expectedStyleHref)}["']`,
        'i',
      )
    : null

  for (const rel of allHtmlRoutes) {
    const html = fs.readFileSync(path.join(DIST, rel), 'utf8')
    const preloads = extractModulePreloads(html)
    const badPreloads = preloads.filter((href) =>
      FORBIDDEN_MODULEPRELOAD_TOKENS.some((tok) => href.toLowerCase().includes(tok.toLowerCase())),
    )
    if (badPreloads.length > 0) {
      fail('G3', `${rel} modulepreload includes forbidden chunks: ${badPreloads.join(', ')}`)
    }

    const siteDataBytes = parseSiteDataBytes(html)
    if (siteDataBytes === null) {
      if (targetSet.has(rel)) {
        fail('G5', `${rel} missing window.__VP_SITE_DATA__`)
      }
    } else if (siteDataBytes > LIMITS.siteDataBytes) {
      fail('G5', `${rel} __VP_SITE_DATA__ ${siteDataBytes} B > ${LIMITS.siteDataBytes} B`)
    }

    if (styleLinkRe && !styleLinkRe.test(html)) {
      fail('G4', `${rel} missing <link rel="preload stylesheet" href="${expectedStyleHref}">`)
    }

    if (targetSet.has(rel)) {
      htmlMetrics[rel] = {
        modulepreloadCount: preloads.length,
        modulepreloads: preloads,
        siteDataBytes,
      }
    }
  }
} catch (err) {
  broken(err instanceof Error ? err.message : String(err))
}

const summary = {
  ok: failures.length === 0,
  readerDefault: READER_DEFAULT,
  limits: LIMITS,
  g1: { themeFile, rawBytes: themeRaw, gz9Bytes: themeGz9 },
  g2: {
    jsChunkCount: jsChunks.length,
    allJsFileCount: allJsFiles.length,
    totalJsRawBytes: totalJsRaw,
    wasmChunks,
    unusedGrammarChunks,
  },
  g3: {
    canvasDataChunk,
    seedDataChunk,
    dashboardZhChunk,
    dashboardEnChunk,
    enCoreChunk,
  },
  g4: {
    styleFile,
    rawBytes: styleRaw,
    gz9Bytes: styleGz9,
    dbRuleHits,
    pswpRuleHits,
  },
  g5: { htmlFileCount, routes: htmlMetrics },
  failures,
}

if (JSON_OUT) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log(
    `[perf-dist] G1 theme=${themeFile ?? 'missing'} raw=${themeRaw} B gz9=${themeGz9} B`,
  )
  console.log(
    `[perf-dist] G2 chunks=${jsChunks.length} totalJsRaw=${totalJsRaw} B wasm=${wasmChunks.length} unusedShiki=${unusedGrammarChunks.length}`,
  )
  console.log(
    `[perf-dist] G3 async=[${[canvasDataChunk, seedDataChunk, dashboardZhChunk, dashboardEnChunk, enCoreChunk].filter(Boolean).join(', ')}]`,
  )
  console.log(
    `[perf-dist] G4 style=${styleFile ?? 'missing'} raw=${styleRaw} B gz9=${styleGz9} B dbRules=${dbRuleHits} pswpRules=${pswpRuleHits}`,
  )
  console.log(`[perf-dist] G5 checked ${htmlFileCount} HTML file(s)`)
  for (const [rel, m] of Object.entries(htmlMetrics)) {
    console.log(
      `[perf-dist] G5 ${rel}: siteData=${m.siteDataBytes} B preloads=${m.modulepreloadCount}`,
    )
  }
  if (!summary.ok) {
    for (const f of failures) console.error(`[perf-dist] FAIL ${f}`)
  } else {
    console.log('[perf-dist] PASS')
  }
}

if (!summary.ok) process.exit(1)

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppConfig } from '../config/schema.js'
import type { Db } from '../db/types.js'
import { serverLogBuffer } from '../http/logBuffer.js'
import {
  deriveGroupId,
  getAllProgress,
  MAX_PROGRESS_BATCH_ITEMS,
  normalizeLectureId,
  upsertProgressBatch,
  type ProgressRow,
  type ProgressStatus,
  type UpsertProgressInput,
} from '../repo/progress.js'
import { getSetting, setSetting } from '../repo/siteSettings.js'
import { resolveSiteDistDir } from '../tools/loader.js'
import { atomicWriteJsonFile, resolveContentDir, resolveWritableContentDir, resolveWritableDirectory } from './contentSync.js'

const SERVICE_DIR = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_SERVER_ROOT = resolve(SERVICE_DIR, '../..')

export const NOTION_SYNC_SETTING_KEY = 'notion_sync'
export const NOTION_SYNC_LAST_RUN_KEY = 'notion_sync_last_run'

export const MAX_NOTION_PAGES = 20
export const NOTION_PAGE_SIZE = 100
export const NOTION_REQUEST_TIMEOUT_MS = 15_000
export const MAX_REGEX_PATTERN_LENGTH = 128

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
// eslint-disable-next-line no-control-regex
const UNSAFE_DB_ID_CHARS_RE = /[\x00-\x1f\x7f/\\?#\s]/

export interface NotionSyncStatusKeywords {
  completed: string[]
  in_progress: string[]
  not_started: string[]
}

export interface NotionSyncConfig {
  databaseId: string
  titleProperty: string
  idProperty: string
  statusProperty: string
  prereqProperty: string
  lectureIdPattern: string
  statusKeywords: NotionSyncStatusKeywords
  enableTitleFallback: boolean
  titleFallbackThreshold: number
  syncPrerequisites: boolean
  includeNewNodes: boolean
  targetUserId: string
}

export const DEFAULT_NOTION_SYNC_CONFIG: NotionSyncConfig = {
  databaseId: '',
  titleProperty: 'Name',
  idProperty: 'ID',
  statusProperty: 'Status',
  prereqProperty: 'Prerequisites',
  lectureIdPattern: '([a-zA-Z]\\d{2,}-L\\d{2,})',
  statusKeywords: {
    completed: ['已完成', '完成', 'done', 'completed', 'finished', 'mastered', '✓', '✅'],
    in_progress: ['学习中', '进行中', 'in progress', 'doing', 'studying', 'wip', 'reading'],
    not_started: ['未开始', '待开始', '待学', 'not started', 'todo', 'to do', 'backlog', 'unread'],
  },
  enableTitleFallback: true,
  titleFallbackThreshold: 0.5,
  syncPrerequisites: true,
  includeNewNodes: true,
  targetUserId: '',
}

export type NotionSyncMatchedBy =
  | 'page_id'
  | 'node_id'
  | 'lecture_id_prop'
  | 'lecture_id_regex'
  | 'title_exact'
  | 'title_keyword'

export interface NotionSyncStatusChange {
  lectureId: string | null
  nodeId: string | null
  notionPageId: string
  title: string
  fromStatus: ProgressStatus
  toStatus: ProgressStatus
  matchedBy: NotionSyncMatchedBy
  rawNotionStatus: string
  warning?: string
}

export interface NotionSyncNewNode {
  notionPageId: string
  nodeId: string | null
  lectureId: string | null
  title: string
  status: ProgressStatus
  prerequisites: string[]
}

export interface NotionSyncPrereqChange {
  nodeId: string
  lectureId: string | null
  title: string
  added: string[]
  removed: string[]
  before: string[]
  after: string[]
}

export interface NotionSyncUnmatchedCandidate {
  lectureId: string
  nodeId: string | null
  title: string
  score: number
}

export interface NotionSyncUnmatchedItem {
  notionPageId: string
  title: string
  rawId: string
  rawStatus: string
  reason: 'no_matching_lecture' | 'ambiguous_title_match'
  candidates?: NotionSyncUnmatchedCandidate[]
}

export interface NotionSyncStats {
  totalNotionPages: number
  matchedCount: number
  statusChangeCount: number
  newNodeCount: number
  prereqChangeCount: number
  unmatchedCount: number
}

export interface NotionSyncRunResult {
  ok: true
  dryRun: boolean
  ranAt: string
  targetUserId: string
  truncated?: boolean
  stats: NotionSyncStats
  statusChanges: NotionSyncStatusChange[]
  newNodes: NotionSyncNewNode[]
  prereqChanges: NotionSyncPrereqChange[]
  unmatched: NotionSyncUnmatchedItem[]
  progressUpsertedCount?: number
  graphUpdated?: boolean
  graphFilePath?: string | null
  graphWarning?: string
}

export interface NotionSyncLastRun {
  ranAt: string
  ranBy?: string
  targetUserId: string
  truncated?: boolean
  stats: NotionSyncStats
  progressUpsertedCount: number
  graphUpdated: boolean
  graphFilePath: string | null
  graphWarning?: string
}

export interface GraphNodeRecord {
  notionPageId?: string | null
  nodeId?: string | null
  title?: string
  category?: string
  groupId?: string | null
  lectureId?: string | null
  lecturePath?: string | null
  status?: string
  completedDate?: string | null
  prerequisites?: string[]
  subsequents?: string[]
  [key: string]: unknown
}

export interface CurriculumLecture {
  lectureId: string
  nodeId: string | null
  title: string
}

export interface NotionPage {
  id: string
  properties?: Record<string, unknown>
}

export type NotionSyncErrorCode =
  | 'validation_failed'
  | 'notion_token_missing'
  | 'database_id_missing'

export class NotionSyncConfigError extends Error {
  readonly code: NotionSyncErrorCode
  readonly details: string[]

  constructor(
    message: string,
    details: string[] = [message],
    code: NotionSyncErrorCode = 'validation_failed',
  ) {
    super(message)
    this.name = 'NotionSyncConfigError'
    this.code = code
    this.details = details
  }
}

export class NotionUpstreamError extends Error {
  readonly code = 'notion_upstream_error'
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'NotionUpstreamError'
    this.status = status
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function cloneDefaultConfig(): NotionSyncConfig {
  return {
    ...DEFAULT_NOTION_SYNC_CONFIG,
    statusKeywords: {
      completed: [...DEFAULT_NOTION_SYNC_CONFIG.statusKeywords.completed],
      in_progress: [...DEFAULT_NOTION_SYNC_CONFIG.statusKeywords.in_progress],
      not_started: [...DEFAULT_NOTION_SYNC_CONFIG.statusKeywords.not_started],
    },
  }
}

/**
 * Checks a regex pattern for length bounds, syntax validity, and nested-quantifier ReDoS hazards.
 */
export function validateSafeRegexPattern(pattern: string): string | null {
  if (CONTROL_CHAR_RE.test(pattern)) {
    return 'lectureIdPattern cannot contain control characters'
  }
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return `lectureIdPattern must be <= ${MAX_REGEX_PATTERN_LENGTH} characters`
  }
  if (pattern === '') {
    return null
  }

  // Detect nested quantifiers (e.g. (a+)+, (.*)*, ([a-z]+){2,}) and quantified backreferences.
  interface GroupState {
    hasQuantifier: boolean
    hasBackref: boolean
  }
  const stack: GroupState[] = []
  let inCharClass = false
  let i = 0

  const readQuantifierEnd = (idx: number): number => {
    if (idx >= pattern.length) return -1
    const ch = pattern[idx]!
    if (ch === '*' || ch === '+' || ch === '?') {
      return pattern[idx + 1] === '?' || pattern[idx + 1] === '+' ? idx + 2 : idx + 1
    }
    if (ch === '{') {
      const m = /^\{\d+(?:,\d*)?\}[?+]?/.exec(pattern.slice(idx))
      if (m) return idx + m[0].length
    }
    return -1
  }

  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '\\') {
      const next = pattern[i + 1]
      if (!inCharClass && next && /[1-9]/.test(next)) {
        const afterRef = readQuantifierEnd(i + 2)
        if (afterRef !== -1) {
          return 'lectureIdPattern cannot apply quantifiers to backreferences'
        }
        if (stack.length > 0) {
          stack[stack.length - 1]!.hasBackref = true
        }
      }
      i += 2
      continue
    }

    if (ch === '[' && !inCharClass) {
      inCharClass = true
      i += 1
      continue
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false
      const qEnd = readQuantifierEnd(i + 1)
      if (qEnd !== -1) {
        if (stack.length > 0) {
          stack[stack.length - 1]!.hasQuantifier = true
        }
        i = qEnd
        continue
      }
      i += 1
      continue
    }
    if (inCharClass) {
      i += 1
      continue
    }

    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasBackref: false })
      if (pattern[i + 1] === '?') {
        const m = /^\(\?(?::|=|!|<=|<!|<[^>]+>|[ims-]+:)/.exec(pattern.slice(i))
        if (m) {
          i += m[0].length
          continue
        }
        i += 2
        continue
      }
      i += 1
      continue
    }

    if (ch === ')') {
      const closed = stack.pop()
      const qEnd = readQuantifierEnd(i + 1)
      if (qEnd !== -1) {
        if (closed && (closed.hasQuantifier || closed.hasBackref)) {
          return 'lectureIdPattern contains unsafe nested quantifiers'
        }
        if (stack.length > 0) {
          stack[stack.length - 1]!.hasQuantifier = true
        }
        i = qEnd
        continue
      }
      if (closed && (closed.hasQuantifier || closed.hasBackref) && stack.length > 0) {
        if (closed.hasQuantifier) stack[stack.length - 1]!.hasQuantifier = true
        if (closed.hasBackref) stack[stack.length - 1]!.hasBackref = true
      }
      i += 1
      continue
    }

    const qEnd = readQuantifierEnd(i)
    if (qEnd !== -1) {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true
      }
      i = qEnd
      continue
    }

    i += 1
  }

  try {
    new RegExp(pattern)
  } catch (err) {
    return `lectureIdPattern is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`
  }

  return null
}

function validateKeywordArray(
  raw: unknown,
  fieldPath: string,
  details: string[],
): string[] | null {
  if (!Array.isArray(raw)) {
    details.push(`${fieldPath} must be an array of strings`)
    return null
  }
  if (raw.length > 50) {
    details.push(`${fieldPath} must have at most 50 entries`)
    return null
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx]
    if (typeof item !== 'string') {
      details.push(`${fieldPath}[${idx}] must be a string`)
      return null
    }
    if (CONTROL_CHAR_RE.test(item)) {
      details.push(`${fieldPath}[${idx}] cannot contain control characters`)
      return null
    }
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed.length > 64) {
      details.push(`${fieldPath}[${idx}] must be <= 64 characters`)
      return null
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

export function validateNotionSyncConfig(
  raw: unknown,
  base: NotionSyncConfig = DEFAULT_NOTION_SYNC_CONFIG,
):
  | { ok: true; value: NotionSyncConfig }
  | { ok: false; error: 'validation_failed'; message: string; details: string[] } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: 'validation_failed',
      message: 'config must be a JSON object',
      details: ['config must be a JSON object'],
    }
  }

  const details: string[] = []
  const next: NotionSyncConfig = {
    ...base,
    statusKeywords: {
      completed: [...base.statusKeywords.completed],
      in_progress: [...base.statusKeywords.in_progress],
      not_started: [...base.statusKeywords.not_started],
    },
  }

  const validateStrField = (
    key: 'titleProperty' | 'idProperty' | 'statusProperty' | 'prereqProperty' | 'targetUserId',
  ) => {
    if (raw[key] === undefined) return
    const v = raw[key]
    if (typeof v !== 'string') {
      details.push(`${key} must be a string`)
      return
    }
    if (CONTROL_CHAR_RE.test(v)) {
      details.push(`${key} cannot contain control characters`)
      return
    }
    const trimmed = v.trim()
    if (trimmed.length > 128) {
      details.push(`${key} must be <= 128 characters`)
      return
    }
    next[key] = trimmed
  }

  if (raw.databaseId !== undefined) {
    if (typeof raw.databaseId !== 'string') {
      details.push('databaseId must be a string')
    } else {
      const trimmed = raw.databaseId.trim()
      if (UNSAFE_DB_ID_CHARS_RE.test(trimmed)) {
        details.push('databaseId cannot contain whitespace, slashes, or control characters')
      } else if (trimmed.length > 128) {
        details.push('databaseId must be <= 128 characters')
      } else {
        next.databaseId = trimmed
      }
    }
  }

  validateStrField('titleProperty')
  validateStrField('idProperty')
  validateStrField('statusProperty')
  validateStrField('prereqProperty')
  validateStrField('targetUserId')

  if (raw.lectureIdPattern !== undefined) {
    if (typeof raw.lectureIdPattern !== 'string') {
      details.push('lectureIdPattern must be a string')
    } else {
      const trimmed = raw.lectureIdPattern.trim()
      const err = validateSafeRegexPattern(trimmed)
      if (err) {
        details.push(err)
      } else {
        next.lectureIdPattern = trimmed
      }
    }
  }

  if (raw.statusKeywords !== undefined) {
    if (!isPlainObject(raw.statusKeywords)) {
      details.push('statusKeywords must be an object with completed, in_progress, not_started arrays')
    } else {
      for (const bucket of ['completed', 'in_progress', 'not_started'] as const) {
        if (raw.statusKeywords[bucket] !== undefined) {
          const parsed = validateKeywordArray(
            raw.statusKeywords[bucket],
            `statusKeywords.${bucket}`,
            details,
          )
          if (parsed !== null) {
            next.statusKeywords[bucket] = parsed
          }
        }
      }
    }
  }

  for (const boolKey of ['enableTitleFallback', 'syncPrerequisites', 'includeNewNodes'] as const) {
    if (raw[boolKey] !== undefined) {
      if (typeof raw[boolKey] !== 'boolean') {
        details.push(`${boolKey} must be a boolean`)
      } else {
        next[boolKey] = raw[boolKey]
      }
    }
  }

  if (raw.titleFallbackThreshold !== undefined) {
    const v = raw.titleFallbackThreshold
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.3 || v > 1.0) {
      details.push('titleFallbackThreshold must be a number between 0.3 and 1.0')
    } else {
      next.titleFallbackThreshold = v
    }
  }

  if (details.length > 0) {
    return {
      ok: false,
      error: 'validation_failed',
      message: details[0]!,
      details,
    }
  }

  return { ok: true, value: next }
}

export function normalizeStoredNotionSyncConfig(raw: unknown): NotionSyncConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneDefaultConfig()
  }
  const validated = validateNotionSyncConfig(raw, cloneDefaultConfig())
  return validated.ok ? validated.value : cloneDefaultConfig()
}

export function resolveNotionGraphFile(
  config: AppConfig,
  options?: { cwd?: string; serverRoot?: string },
): string | null {
  const cwd = options?.cwd ?? process.cwd()
  const serverRoot = options?.serverRoot ?? DEFAULT_SERVER_ROOT

  const explicit = typeof config.notionGraphFile === 'string' ? config.notionGraphFile.trim() : ''
  if (explicit) {
    if (isAbsolute(explicit)) return explicit
    const fromCwd = resolve(cwd, explicit)
    if (existsSync(fromCwd)) return fromCwd
    const fromServer = resolve(serverRoot, explicit)
    if (existsSync(fromServer)) return fromServer
    const fromRepo = resolve(serverRoot, '..', explicit)
    if (existsSync(fromRepo)) return fromRepo
    return fromCwd
  }

  const distDir = resolveSiteDistDir(config.siteDistDir, { serverRoot, cwd })
  const distGraph = resolve(distDir, 'notion_knowledge_graph.json')
  if (existsSync(distGraph)) {
    return distGraph
  }

  const contentDir = resolveContentDir(config)
  if (contentDir) {
    const contentGraph = resolve(contentDir, 'graph/notion_knowledge_graph.json')
    if (existsSync(contentGraph)) {
      return contentGraph
    }
  }

  return null
}

export function loadGraphNodesFromFile(graphFilePath: string | null): {
  nodes: GraphNodeRecord[]
  warning?: string
} {
  if (!graphFilePath) {
    return { nodes: [] }
  }
  if (!existsSync(graphFilePath)) {
    return { nodes: [] }
  }
  try {
    const raw = JSON.parse(readFileSync(graphFilePath, 'utf8').replace(/^\uFEFF/, '')) as unknown
    if (!Array.isArray(raw)) {
      return { nodes: [], warning: 'notion_knowledge_graph.json is not a JSON array' }
    }
    return { nodes: raw.filter((item): item is GraphNodeRecord => isPlainObject(item)) }
  } catch (err) {
    return {
      nodes: [],
      warning: `Failed to parse notion_knowledge_graph.json: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function tryCanonicalLectureId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    return normalizeLectureId(raw)
  } catch {
    return null
  }
}

export function loadCurriculumLectures(
  config: AppConfig,
  graphNodes: readonly GraphNodeRecord[],
  options?: { cwd?: string; serverRoot?: string },
): CurriculumLecture[] {
  const byLectureId = new Map<string, CurriculumLecture>()

  const upsertLecture = (lectureId: string, title: string, nodeId: string | null) => {
    const existing = byLectureId.get(lectureId)
    if (!existing) {
      byLectureId.set(lectureId, { lectureId, title: title.trim(), nodeId })
      return
    }
    byLectureId.set(lectureId, {
      lectureId,
      title: existing.title || title.trim(),
      nodeId: existing.nodeId ?? nodeId,
    })
  }

  for (const node of graphNodes) {
    const lid = tryCanonicalLectureId(node.lectureId)
    if (!lid) continue
    upsertLecture(
      lid,
      typeof node.title === 'string' ? node.title : '',
      typeof node.nodeId === 'string' && node.nodeId.trim() ? node.nodeId.trim() : null,
    )
  }

  const distDir = resolveSiteDistDir(config.siteDistDir, options)
  const contentDir = resolveContentDir(config)

  const tryLoadCatalogArray = (filePath: string) => {
    if (!existsSync(filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : isPlainObject(parsed) && Array.isArray(parsed.lectures)
          ? parsed.lectures
          : []
      for (const item of list) {
        if (!isPlainObject(item)) continue
        const lid = tryCanonicalLectureId(item.id ?? item.lectureId)
        if (!lid) continue
        const title = typeof item.title === 'string' ? item.title : ''
        const nodeId =
          typeof item.nodeId === 'string' && item.nodeId.trim() ? item.nodeId.trim() : null
        upsertLecture(lid, title, nodeId)
      }
    } catch {
      // ignore unreadable catalog files
    }
  }

  tryLoadCatalogArray(resolve(distDir, 'tools/lectures.json'))
  tryLoadCatalogArray(resolve(distDir, 'lecture_catalog.json'))
  if (contentDir) {
    tryLoadCatalogArray(resolve(contentDir, 'public/lecture_catalog.json'))
  }

  return [...byLectureId.values()]
}

export function normalizeNotionUuid(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().toLowerCase().replace(/-/g, '')
}

export function findNotionProperty(
  properties: Record<string, unknown> | undefined,
  targetName: string,
  fallbackToTitleType = false,
): Record<string, unknown> | undefined {
  if (!properties || !isPlainObject(properties)) return undefined

  const trimmed = targetName.trim()
  if (trimmed && Object.hasOwn(properties, trimmed)) {
    const direct = properties[trimmed]
    return isPlainObject(direct) ? direct : undefined
  }

  if (trimmed) {
    const lower = trimmed.toLowerCase()
    for (const [k, v] of Object.entries(properties)) {
      if (k.trim().toLowerCase() === lower && isPlainObject(v)) {
        return v
      }
    }
  }

  if (fallbackToTitleType) {
    for (const v of Object.values(properties)) {
      if (isPlainObject(v) && v.type === 'title') {
        return v
      }
    }
  }

  return undefined
}

function joinRichTextArray(arr: unknown): string {
  if (!Array.isArray(arr)) return ''
  const parts: string[] = []
  for (const item of arr) {
    if (!isPlainObject(item)) continue
    if (typeof item.plain_text === 'string') {
      parts.push(item.plain_text)
    } else if (isPlainObject(item.text) && typeof item.text.content === 'string') {
      parts.push(item.text.content)
    }
  }
  return parts.join('').trim()
}

export function extractNotionTextValue(prop: Record<string, unknown> | undefined): string {
  if (!prop) return ''
  const type = typeof prop.type === 'string' ? prop.type : ''

  switch (type) {
    case 'title':
      return joinRichTextArray(prop.title)
    case 'rich_text':
      return joinRichTextArray(prop.rich_text)
    case 'select':
      return isPlainObject(prop.select) && typeof prop.select.name === 'string'
        ? prop.select.name.trim()
        : ''
    case 'status':
      return isPlainObject(prop.status) && typeof prop.status.name === 'string'
        ? prop.status.name.trim()
        : ''
    case 'multi_select':
      return Array.isArray(prop.multi_select)
        ? prop.multi_select
            .map((o) => (isPlainObject(o) && typeof o.name === 'string' ? o.name.trim() : ''))
            .filter(Boolean)
            .join(', ')
        : ''
    case 'number':
      return typeof prop.number === 'number' && Number.isFinite(prop.number)
        ? String(prop.number)
        : ''
    case 'unique_id': {
      if (!isPlainObject(prop.unique_id)) return ''
      const num = prop.unique_id.number
      if (typeof num !== 'number' || !Number.isFinite(num)) return ''
      const prefix =
        typeof prop.unique_id.prefix === 'string' ? prop.unique_id.prefix.trim() : ''
      return prefix ? `${prefix}-${num}` : String(num)
    }
    case 'formula': {
      if (!isPlainObject(prop.formula)) return ''
      const fType = prop.formula.type
      if (fType === 'string' && typeof prop.formula.string === 'string') {
        return prop.formula.string.trim()
      }
      if (
        fType === 'number' &&
        typeof prop.formula.number === 'number' &&
        Number.isFinite(prop.formula.number)
      ) {
        return String(prop.formula.number)
      }
      if (fType === 'boolean' && typeof prop.formula.boolean === 'boolean') {
        return String(prop.formula.boolean)
      }
      return ''
    }
    case 'checkbox':
      return typeof prop.checkbox === 'boolean' ? String(prop.checkbox) : ''
    default:
      return ''
  }
}

function hasNegationBefore(lower: string, idx: number): boolean {
  const prefix = lower.slice(0, idx)
  if (/(?:未|没|非|不)\s*$/.test(prefix)) return true
  if (/(?:^|[\s([/,_-])(?:not|no|never|non)\s+$/.test(prefix)) return true
  return false
}

function isAsciiTokenKeyword(k: string): boolean {
  return /^[a-z0-9 _-]+$/.test(k)
}

function matchesKeyword(lower: string, rawKw: string, guardNegation: boolean): boolean {
  const k = rawKw.trim().toLowerCase()
  if (!k) return false
  const ascii = isAsciiTokenKeyword(k)
  let searchFrom = 0
  while (searchFrom <= lower.length - k.length) {
    const idx = lower.indexOf(k, searchFrom)
    if (idx === -1) return false
    const leftOk = !ascii || idx === 0 || !/[a-z0-9]/.test(lower[idx - 1]!)
    const rightIdx = idx + k.length
    const rightOk = !ascii || rightIdx >= lower.length || !/[a-z0-9]/.test(lower[rightIdx]!)
    if (leftOk && rightOk && (!guardNegation || !hasNegationBefore(lower, idx))) {
      return true
    }
    searchFrom = idx + 1
  }
  return false
}

export function mapNotionStatus(
  prop: Record<string, unknown> | undefined,
  keywords: NotionSyncStatusKeywords,
): { status: ProgressStatus; rawNotionStatus: string; warning?: string } {
  if (!prop) {
    return { status: '未开始', rawNotionStatus: '' }
  }

  if (prop.type === 'checkbox') {
    const checked = Boolean(prop.checkbox)
    return {
      status: checked ? '已完成' : '未开始',
      rawNotionStatus: String(checked),
    }
  }

  if (
    prop.type === 'formula' &&
    isPlainObject(prop.formula) &&
    prop.formula.type === 'boolean' &&
    typeof prop.formula.boolean === 'boolean'
  ) {
    const checked = prop.formula.boolean
    return {
      status: checked ? '已完成' : '未开始',
      rawNotionStatus: String(checked),
    }
  }

  const rawText = extractNotionTextValue(prop).trim()
  if (!rawText) {
    return { status: '未开始', rawNotionStatus: '' }
  }

  if (rawText === '已完成' || rawText === '学习中' || rawText === '未开始') {
    return { status: rawText, rawNotionStatus: rawText }
  }

  const lower = rawText.toLowerCase()
  const matchesExact = (list: readonly string[]): boolean =>
    list.some((kw) => {
      const k = kw.trim().toLowerCase()
      return k.length > 0 && lower === k
    })

  if (matchesExact(keywords.not_started)) {
    return { status: '未开始', rawNotionStatus: rawText }
  }
  if (matchesExact(keywords.in_progress)) {
    return { status: '学习中', rawNotionStatus: rawText }
  }
  if (matchesExact(keywords.completed)) {
    return { status: '已完成', rawNotionStatus: rawText }
  }

  const matchesAny = (list: readonly string[], guardNegation: boolean): boolean =>
    list.some((kw) => matchesKeyword(lower, kw, guardNegation))

  if (matchesAny(keywords.not_started, false)) {
    return { status: '未开始', rawNotionStatus: rawText }
  }
  if (matchesAny(keywords.in_progress, true)) {
    return { status: '学习中', rawNotionStatus: rawText }
  }
  if (matchesAny(keywords.completed, true)) {
    return { status: '已完成', rawNotionStatus: rawText }
  }

  return {
    status: '未开始',
    rawNotionStatus: rawText,
    warning: `unrecognized_status:${rawText}`,
  }
}

interface ExtractedPrereqs {
  present: boolean
  relationPageIds: string[]
  directRefs: string[]
}

export function extractNotionPrereqs(prop: Record<string, unknown> | undefined): ExtractedPrereqs {
  if (!prop) {
    return { present: false, relationPageIds: [], directRefs: [] }
  }
  const type = typeof prop.type === 'string' ? prop.type : ''
  if (type === 'relation') {
    const relationPageIds = Array.isArray(prop.relation)
      ? prop.relation
          .map((item) => (isPlainObject(item) && typeof item.id === 'string' ? item.id.trim() : ''))
          .filter(Boolean)
      : []
    return { present: true, relationPageIds, directRefs: [] }
  }
  if (type === 'multi_select') {
    const directRefs = Array.isArray(prop.multi_select)
      ? prop.multi_select
          .map((item) =>
            isPlainObject(item) && typeof item.name === 'string' ? item.name.trim() : '',
          )
          .filter(Boolean)
      : []
    return { present: true, relationPageIds: [], directRefs }
  }
  const text = extractNotionTextValue(prop)
  const directRefs = text
    .split(/[,，;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return { present: true, relationPageIds: [], directRefs }
}

export function stripLecturePrefix(title: string): string {
  return title
    .replace(/^第\s*\d+\s*讲[\s·:：.\-—_]*/i, '')
    .trim()
}

function normalizeTitleForExactCompare(title: string): string {
  return stripLecturePrefix(title)
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '')
}

export function tokenizeLectureTitle(title: string): Set<string> {
  const cleaned = stripLecturePrefix(title).toLowerCase()
  const tokens = new Set<string>()

  // Alphanumeric words
  for (const m of cleaned.matchAll(/[a-z0-9]+/g)) {
    tokens.add(m[0])
  }

  // CJK contiguous runs -> bigrams (or unigram if length 1)
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0]
    if (seg.length === 1) {
      tokens.add(seg)
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2))
      }
    }
  }

  return tokens
}

function titleTokenOverlapScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const t of a) {
    if (b.has(t)) intersection++
  }
  if (intersection === 0) return 0
  return intersection / Math.min(a.size, b.size)
}

export async function fetchNotionDatabasePages(params: {
  databaseId: string
  notionToken: string
  notionApiBase: string
  notionApiVersion: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<{ pages: NotionPage[]; truncated: boolean }> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch
  const apiBase = params.notionApiBase.replace(/\/+$/, '')
  const url = `${apiBase}/v1/databases/${encodeURIComponent(params.databaseId)}/query`
  const timeoutMs = params.timeoutMs ?? NOTION_REQUEST_TIMEOUT_MS

  const pages: NotionPage[] = []
  let startCursor: string | undefined
  let truncated = false

  for (let pageIdx = 0; pageIdx < MAX_NOTION_PAGES; pageIdx++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    let payload: unknown
    try {
      let res: Response
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${params.notionToken}`,
            'Notion-Version': params.notionApiVersion,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            page_size: NOTION_PAGE_SIZE,
            ...(startCursor ? { start_cursor: startCursor } : {}),
          }),
          signal: controller.signal,
        })
      } catch (err) {
        const msg = err instanceof Error && err.name === 'AbortError'
          ? `Notion API request timed out after ${timeoutMs}ms`
          : 'Failed to reach Notion API'
        throw new NotionUpstreamError(msg)
      }

      if (!res.ok) {
        let detail = ''
        try {
          const errJson = (await res.json()) as { message?: unknown; code?: unknown }
          if (typeof errJson?.message === 'string') {
            detail = errJson.message.slice(0, 200)
            if (params.notionToken) {
              detail = detail.split(params.notionToken).join('[REDACTED]')
            }
            detail = detail.replace(/\b(?:ntn|secret)_[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
          }
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') {
            throw new NotionUpstreamError(`Notion API request timed out after ${timeoutMs}ms`)
          }
          // ignore non-json error body
        }
        throw new NotionUpstreamError(
          detail ? `Notion API HTTP ${res.status}: ${detail}` : `Notion API returned HTTP ${res.status}`,
          res.status,
        )
      }

      try {
        payload = await res.json()
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw new NotionUpstreamError(`Notion API request timed out after ${timeoutMs}ms`)
        }
        throw new NotionUpstreamError('Notion API returned invalid JSON')
      }
    } finally {
      clearTimeout(timer)
    }

    if (!isPlainObject(payload) || !Array.isArray(payload.results)) {
      throw new NotionUpstreamError('Notion API response missing results array')
    }

    for (const item of payload.results) {
      if (isPlainObject(item) && typeof item.id === 'string') {
        pages.push({
          id: item.id,
          properties: isPlainObject(item.properties) ? item.properties : {},
        })
      }
    }

    const hasMore = payload.has_more === true
    const nextCursor = typeof payload.next_cursor === 'string' ? payload.next_cursor : ''
    if (!hasMore || !nextCursor) {
      break
    }
    if (pageIdx === MAX_NOTION_PAGES - 1) {
      truncated = true
      break
    }
    startCursor = nextCursor
  }

  return { pages, truncated }
}

export interface ReconcileInput {
  pages: readonly NotionPage[]
  syncConfig: NotionSyncConfig
  existingGraph: readonly GraphNodeRecord[]
  curriculumLectures: readonly CurriculumLecture[]
  existingProgress: readonly ProgressRow[]
  targetUserId: string
  now?: Date
}

export interface ReconcileOutput {
  dryRunResult: NotionSyncRunResult
  progressUpserts: UpsertProgressInput[]
  nextGraph: GraphNodeRecord[]
}

function buildLecturePathFromCanonical(lectureId: string): string {
  const idx = lectureId.lastIndexOf('-l')
  if (idx <= 0) return ''
  const grp = lectureId.slice(0, idx).toLowerCase()
  const num = lectureId.slice(idx + 2)
  return `/${grp}/L${num}`
}

export function reconcileNotionPages(input: ReconcileInput): ReconcileOutput {
  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const cfg = input.syncConfig

  const compiledPattern = cfg.lectureIdPattern
    ? new RegExp(cfg.lectureIdPattern, 'i')
    : null

  // Index existing graph
  const graphCopy: GraphNodeRecord[] = input.existingGraph.map((n) => ({
    ...n,
    prerequisites: Array.isArray(n.prerequisites) ? [...n.prerequisites] : [],
    subsequents: Array.isArray(n.subsequents) ? [...n.subsequents] : [],
  }))
  const graphByNormPageId = new Map<string, number>()
  const graphByNodeId = new Map<string, number>()
  const graphByNodeIdLower = new Map<string, number>()
  const graphByLectureId = new Map<string, number>()

  for (let i = 0; i < graphCopy.length; i++) {
    const node = graphCopy[i]!
    const normPid = normalizeNotionUuid(
      typeof node.notionPageId === 'string' ? node.notionPageId : '',
    )
    if (normPid && !graphByNormPageId.has(normPid)) {
      graphByNormPageId.set(normPid, i)
    }
    const nid = typeof node.nodeId === 'string' ? node.nodeId.trim() : ''
    if (nid) {
      if (!graphByNodeId.has(nid)) graphByNodeId.set(nid, i)
      const lowerNid = nid.toLowerCase()
      if (!graphByNodeIdLower.has(lowerNid)) graphByNodeIdLower.set(lowerNid, i)
    }
    const lid = tryCanonicalLectureId(node.lectureId)
    if (lid && !graphByLectureId.has(lid)) {
      graphByLectureId.set(lid, i)
    }
  }

  // Index existing DB progress
  const progressByLectureId = new Map<string, ProgressRow>()
  const progressByNormPageId = new Map<string, ProgressRow>()
  for (const row of input.existingProgress) {
    progressByLectureId.set(row.lecture_id, row)
    const normPid = normalizeNotionUuid(row.notion_page_id)
    if (normPid && !progressByNormPageId.has(normPid)) {
      progressByNormPageId.set(normPid, row)
    }
  }

  // Index curriculum lectures for level 3 metadata + level 4 title fallback
  const curriculumByLectureId = new Map<string, CurriculumLecture>()
  for (const lec of input.curriculumLectures) {
    const lid = tryCanonicalLectureId(lec.lectureId)
    if (lid) {
      curriculumByLectureId.set(lid, {
        lectureId: lid,
        nodeId: lec.nodeId,
        title: lec.title,
      })
    }
  }
  for (const node of graphCopy) {
    const lid = tryCanonicalLectureId(node.lectureId)
    if (lid && !curriculumByLectureId.has(lid)) {
      curriculumByLectureId.set(lid, {
        lectureId: lid,
        nodeId: typeof node.nodeId === 'string' && node.nodeId.trim() ? node.nodeId.trim() : null,
        title: typeof node.title === 'string' ? node.title : '',
      })
    }
  }

  const curriculumExactMap = new Map<string, CurriculumLecture[]>()
  const curriculumTokenIndex: Array<{
    lecture: CurriculumLecture
    tokens: Set<string>
  }> = []
  for (const lec of curriculumByLectureId.values()) {
    const normTitle = normalizeTitleForExactCompare(lec.title)
    if (normTitle) {
      const arr = curriculumExactMap.get(normTitle) ?? []
      arr.push(lec)
      curriculumExactMap.set(normTitle, arr)
    }
    const tokens = tokenizeLectureTitle(lec.title)
    if (tokens.size > 0) {
      curriculumTokenIndex.push({ lecture: lec, tokens })
    }
  }

  interface MatchedPageRecord {
    page: NotionPage
    title: string
    rawId: string
    toStatus: ProgressStatus
    rawNotionStatus: string
    hasStatusValue: boolean
    warning?: string
    matchedBy: NotionSyncMatchedBy
    graphIndex: number | null
    lectureId: string | null
    nodeId: string | null
    prereqs: ExtractedPrereqs
  }

  const matchedPages: MatchedPageRecord[] = []
  const unmatched: NotionSyncUnmatchedItem[] = []
  const matchedNormPageIdToNodeId = new Map<string, string>()

  // Pass 1: Match every Notion page to graph node / lecture
  for (const page of input.pages) {
    const normPageId = normalizeNotionUuid(page.id)
    const titleProp = findNotionProperty(page.properties, cfg.titleProperty, true)
    const idProp = findNotionProperty(page.properties, cfg.idProperty, false)
    const statusProp = findNotionProperty(page.properties, cfg.statusProperty, false)
    const prereqProp = findNotionProperty(page.properties, cfg.prereqProperty, false)

    const title = extractNotionTextValue(titleProp)
    const rawId = extractNotionTextValue(idProp)
    const statusMapped = mapNotionStatus(statusProp, cfg.statusKeywords)
    const hasStatusValue =
      Boolean(statusProp) &&
      !statusMapped.warning &&
      (statusMapped.rawNotionStatus !== '' || statusProp?.type === 'checkbox')
    const prereqs = extractNotionPrereqs(prereqProp)

    let matchedBy: NotionSyncMatchedBy | null = null
    let graphIndex: number | null = null
    let lectureId: string | null = null
    let nodeId: string | null = null

    // Level 1: page_id (graph notionPageId or DB notion_page_id)
    if (normPageId && graphByNormPageId.has(normPageId)) {
      graphIndex = graphByNormPageId.get(normPageId)!
      const gNode = graphCopy[graphIndex]!
      matchedBy = 'page_id'
      lectureId = tryCanonicalLectureId(gNode.lectureId)
      nodeId = typeof gNode.nodeId === 'string' && gNode.nodeId.trim() ? gNode.nodeId.trim() : null
    } else if (normPageId && progressByNormPageId.has(normPageId)) {
      const dbRow = progressByNormPageId.get(normPageId)!
      matchedBy = 'page_id'
      lectureId = dbRow.lecture_id
      graphIndex = graphByLectureId.get(lectureId) ?? null
      const gNode = graphIndex !== null ? graphCopy[graphIndex] : undefined
      nodeId =
        (typeof gNode?.nodeId === 'string' && gNode.nodeId.trim() ? gNode.nodeId.trim() : null) ??
        dbRow.notion_node_id ??
        curriculumByLectureId.get(lectureId)?.nodeId ??
        null
    }

    // Level 2: node_id (rawId matches existing graph nodeId)
    if (!matchedBy && rawId) {
      const idx =
        graphByNodeId.get(rawId) ?? graphByNodeIdLower.get(rawId.toLowerCase()) ?? null
      if (idx !== null) {
        graphIndex = idx
        const gNode = graphCopy[idx]!
        matchedBy = 'node_id'
        lectureId = tryCanonicalLectureId(gNode.lectureId)
        nodeId = typeof gNode.nodeId === 'string' && gNode.nodeId.trim() ? gNode.nodeId.trim() : rawId
      }
    }

    // Level 3: lecture_id_prop / lecture_id_regex
    if (!matchedBy) {
      let extractedLid: string | null = null
      let via: 'lecture_id_prop' | 'lecture_id_regex' | null = null

      if (rawId) {
        const direct = tryCanonicalLectureId(rawId)
        if (direct) {
          extractedLid = direct
          via = 'lecture_id_prop'
        } else if (compiledPattern) {
          const m = compiledPattern.exec(rawId)
          if (m) {
            const candidate = tryCanonicalLectureId(m[1] ?? m[0])
            if (candidate) {
              extractedLid = candidate
              via = 'lecture_id_prop'
            }
          }
        }
      }

      if (!extractedLid && title && compiledPattern) {
        const m = compiledPattern.exec(title)
        if (m) {
          const candidate = tryCanonicalLectureId(m[1] ?? m[0])
          if (candidate) {
            extractedLid = candidate
            via = 'lecture_id_regex'
          }
        }
      }

      if (extractedLid && via) {
        matchedBy = via
        lectureId = extractedLid
        graphIndex = graphByLectureId.get(extractedLid) ?? null
        const gNode = graphIndex !== null ? graphCopy[graphIndex] : undefined
        nodeId =
          (typeof gNode?.nodeId === 'string' && gNode.nodeId.trim() ? gNode.nodeId.trim() : null) ??
          curriculumByLectureId.get(extractedLid)?.nodeId ??
          (rawId || null)
      }
    }

    // Level 4: title_exact / title_keyword
    let ambiguousItem: NotionSyncUnmatchedItem | null = null
    if (!matchedBy && cfg.enableTitleFallback && title) {
      const normTitle = normalizeTitleForExactCompare(title)
      if (normTitle && curriculumExactMap.has(normTitle)) {
        const exactMatches = curriculumExactMap.get(normTitle)!
        if (exactMatches.length === 1) {
          const lec = exactMatches[0]!
          matchedBy = 'title_exact'
          lectureId = lec.lectureId
          graphIndex = graphByLectureId.get(lec.lectureId) ?? null
          const gNode = graphIndex !== null ? graphCopy[graphIndex] : undefined
          nodeId =
            (typeof gNode?.nodeId === 'string' && gNode.nodeId.trim()
              ? gNode.nodeId.trim()
              : null) ??
            lec.nodeId ??
            (rawId || null)
        } else {
          ambiguousItem = {
            notionPageId: page.id,
            title,
            rawId,
            rawStatus: statusMapped.rawNotionStatus,
            reason: 'ambiguous_title_match',
            candidates: exactMatches.map((c) => ({
              lectureId: c.lectureId,
              nodeId: c.nodeId,
              title: c.title,
              score: 1,
            })),
          }
        }
      }

      if (!matchedBy && !ambiguousItem) {
        const queryTokens = tokenizeLectureTitle(title)
        if (queryTokens.size > 0) {
          const scored: NotionSyncUnmatchedCandidate[] = []
          for (const entry of curriculumTokenIndex) {
            const score = titleTokenOverlapScore(queryTokens, entry.tokens)
            if (score >= cfg.titleFallbackThreshold) {
              scored.push({
                lectureId: entry.lecture.lectureId,
                nodeId: entry.lecture.nodeId,
                title: entry.lecture.title,
                score: Number(score.toFixed(4)),
              })
            }
          }
          scored.sort((a, b) => b.score - a.score || a.lectureId.localeCompare(b.lectureId))

          if (scored.length > 0) {
            const bestScore = scored[0]!.score
            const tied = scored.filter((c) => Math.abs(c.score - bestScore) <= 1e-6)
            if (tied.length === 1) {
              const best = tied[0]!
              matchedBy = 'title_keyword'
              lectureId = best.lectureId
              graphIndex = graphByLectureId.get(best.lectureId) ?? null
              const gNode = graphIndex !== null ? graphCopy[graphIndex] : undefined
              nodeId =
                (typeof gNode?.nodeId === 'string' && gNode.nodeId.trim()
                  ? gNode.nodeId.trim()
                  : null) ??
                best.nodeId ??
                (rawId || null)
            } else {
              ambiguousItem = {
                notionPageId: page.id,
                title,
                rawId,
                rawStatus: statusMapped.rawNotionStatus,
                reason: 'ambiguous_title_match',
                candidates: tied,
              }
            }
          }
        }
      }
    }

    if (!matchedBy) {
      unmatched.push(
        ambiguousItem ?? {
          notionPageId: page.id,
          title,
          rawId,
          rawStatus: statusMapped.rawNotionStatus,
          reason: 'no_matching_lecture',
        },
      )
      continue
    }

    if (normPageId && (nodeId || lectureId)) {
      matchedNormPageIdToNodeId.set(normPageId, nodeId ?? lectureId!)
    }

    matchedPages.push({
      page,
      title,
      rawId,
      toStatus: statusMapped.status,
      rawNotionStatus: statusMapped.rawNotionStatus,
      hasStatusValue,
      ...(statusMapped.warning ? { warning: statusMapped.warning } : {}),
      matchedBy,
      graphIndex,
      lectureId,
      nodeId,
      prereqs,
    })
  }

  // Pass 2: Compute diffs (statusChanges, newNodes, prereqChanges, progressUpserts, nextGraph)
  const statusChanges: NotionSyncStatusChange[] = []
  const newNodes: NotionSyncNewNode[] = []
  const prereqChanges: NotionSyncPrereqChange[] = []
  const progressUpsertByLecture = new Map<string, UpsertProgressInput>()
  const addedGraphByLectureId = new Map<string, number>()
  const addedGraphByNodeId = new Map<string, number>()
  const addedGraphByNormPageId = new Map<string, number>()

  const resolvePrereqList = (prereqs: ExtractedPrereqs): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    const add = (val: string) => {
      if (val && !seen.has(val)) {
        seen.add(val)
        out.push(val)
      }
    }
    for (const pid of prereqs.relationPageIds) {
      const norm = normalizeNotionUuid(pid)
      const gIdx = norm ? graphByNormPageId.get(norm) : undefined
      if (gIdx !== undefined) {
        const gNode = graphCopy[gIdx]!
        const resolved =
          (typeof gNode.nodeId === 'string' && gNode.nodeId.trim()) ||
          tryCanonicalLectureId(gNode.lectureId) ||
          pid
        add(resolved)
      } else if (norm && matchedNormPageIdToNodeId.has(norm)) {
        add(matchedNormPageIdToNodeId.get(norm)!)
      } else {
        add(pid)
      }
    }
    for (const ref of prereqs.directRefs) {
      add(ref)
    }
    return out
  }

  for (const item of matchedPages) {
    const normItemPageId = normalizeNotionUuid(item.page.id)
    const dedupedAddedIdx =
      (item.lectureId ? addedGraphByLectureId.get(item.lectureId) : undefined) ??
      (item.nodeId ? addedGraphByNodeId.get(item.nodeId.toLowerCase()) : undefined) ??
      (normItemPageId ? addedGraphByNormPageId.get(normItemPageId) : undefined) ??
      null
    const effectiveGraphIdx = item.graphIndex ?? dedupedAddedIdx
    const existingGraphNode = effectiveGraphIdx !== null ? graphCopy[effectiveGraphIdx]! : null
    const existingDbRow = item.lectureId ? progressByLectureId.get(item.lectureId) : undefined

    const graphStatus =
      existingGraphNode &&
      (existingGraphNode.status === '已完成' ||
        existingGraphNode.status === '学习中' ||
        existingGraphNode.status === '未开始')
        ? (existingGraphNode.status as ProgressStatus)
        : '未开始'

    const fromStatus: ProgressStatus = existingDbRow?.status ?? graphStatus
    const preserveExistingStatus = !item.hasStatusValue && fromStatus !== '未开始'
    const effectiveToStatus: ProgressStatus = preserveExistingStatus ? fromStatus : item.toStatus
    const statusWarning =
      item.warning ??
      (preserveExistingStatus
        ? item.rawNotionStatus
          ? `status_preserved:${item.rawNotionStatus}`
          : 'status_missing_preserved'
        : undefined)

    if (fromStatus !== effectiveToStatus || statusWarning) {
      statusChanges.push({
        lectureId: item.lectureId,
        nodeId: item.nodeId,
        notionPageId: item.page.id,
        title: item.title || (typeof existingGraphNode?.title === 'string' ? existingGraphNode.title : ''),
        fromStatus,
        toStatus: effectiveToStatus,
        matchedBy: item.matchedBy,
        rawNotionStatus: item.rawNotionStatus,
        ...(statusWarning ? { warning: statusWarning } : {}),
      })
    }

    if (item.lectureId && (item.hasStatusValue || !existingDbRow)) {
      const targetDbStatus = item.hasStatusValue ? effectiveToStatus : fromStatus
      const needsDbUpsert =
        !existingDbRow ||
        existingDbRow.status !== targetDbStatus ||
        (item.nodeId !== null && existingDbRow.notion_node_id !== item.nodeId) ||
        existingDbRow.notion_page_id !== item.page.id

      if (needsDbUpsert) {
        progressUpsertByLecture.set(item.lectureId, {
          lecture_id: item.lectureId,
          group_id: deriveGroupId(item.lectureId),
          status: targetDbStatus,
          notion_node_id: item.nodeId,
          notion_page_id: item.page.id,
        })
      }
    }

    const resolvedPrereqs = cfg.syncPrerequisites && item.prereqs.present
      ? resolvePrereqList(item.prereqs)
      : null

    if (existingGraphNode) {
      if (item.hasStatusValue || !existingGraphNode.status) {
        existingGraphNode.status = effectiveToStatus
        if (effectiveToStatus === '已完成') {
          existingGraphNode.completedDate =
            typeof existingGraphNode.completedDate === 'string' &&
            existingGraphNode.completedDate.trim() !== ''
              ? existingGraphNode.completedDate
              : nowIso
        } else {
          existingGraphNode.completedDate = null
        }
      }
      if (!existingGraphNode.notionPageId) {
        existingGraphNode.notionPageId = item.page.id
      }

      if (resolvedPrereqs !== null) {
        const before = Array.isArray(existingGraphNode.prerequisites)
          ? existingGraphNode.prerequisites.filter((x): x is string => typeof x === 'string')
          : []
        const beforeSet = new Set(before)
        const afterSet = new Set(resolvedPrereqs)
        const added = resolvedPrereqs.filter((x) => !beforeSet.has(x))
        const removed = before.filter((x) => !afterSet.has(x))
        if (added.length > 0 || removed.length > 0) {
          prereqChanges.push({
            nodeId:
              (typeof existingGraphNode.nodeId === 'string' && existingGraphNode.nodeId) ||
              item.nodeId ||
              item.lectureId ||
              item.page.id,
            lectureId: item.lectureId,
            title: item.title || (typeof existingGraphNode.title === 'string' ? existingGraphNode.title : ''),
            added,
            removed,
            before,
            after: resolvedPrereqs,
          })
          existingGraphNode.prerequisites = resolvedPrereqs
        }
      }
    } else if (cfg.includeNewNodes) {
      const newPrereqs = resolvedPrereqs ?? []
      const newNodeItem: NotionSyncNewNode = {
        notionPageId: item.page.id,
        nodeId: item.nodeId,
        lectureId: item.lectureId,
        title: item.title,
        status: effectiveToStatus,
        prerequisites: newPrereqs,
      }
      newNodes.push(newNodeItem)

      const grp = item.lectureId ? deriveGroupId(item.lectureId).toUpperCase() : ''
      const upperLectureId = item.lectureId ? item.lectureId.toUpperCase() : null
      const resolvedNodeId = item.nodeId ?? item.lectureId ?? item.page.id
      const newIdx = graphCopy.length
      graphCopy.push({
        notionPageId: item.page.id,
        nodeId: resolvedNodeId,
        title: item.title,
        category: grp ? `${grp} 课程模块` : 'Notion Sync',
        groupId: grp || null,
        lectureId: upperLectureId,
        lecturePath: item.lectureId ? buildLecturePathFromCanonical(item.lectureId) : null,
        status: effectiveToStatus,
        completedDate: effectiveToStatus === '已完成' ? nowIso : null,
        prerequisites: newPrereqs,
        subsequents: [],
      })
      if (item.lectureId && !addedGraphByLectureId.has(item.lectureId)) {
        addedGraphByLectureId.set(item.lectureId, newIdx)
      }
      if (resolvedNodeId && !addedGraphByNodeId.has(resolvedNodeId.toLowerCase())) {
        addedGraphByNodeId.set(resolvedNodeId.toLowerCase(), newIdx)
      }
      if (normItemPageId && !addedGraphByNormPageId.has(normItemPageId)) {
        addedGraphByNormPageId.set(normItemPageId, newIdx)
      }
    }
  }

  return {
    dryRunResult: {
      ok: true,
      dryRun: true,
      ranAt: nowIso,
      targetUserId: input.targetUserId,
      stats: {
        totalNotionPages: input.pages.length,
        matchedCount: matchedPages.length,
        statusChangeCount: statusChanges.length,
        newNodeCount: newNodes.length,
        prereqChangeCount: prereqChanges.length,
        unmatchedCount: unmatched.length,
      },
      statusChanges,
      newNodes,
      prereqChanges,
      unmatched,
    },
    progressUpserts: [...progressUpsertByLecture.values()],
    nextGraph: graphCopy,
  }
}

export async function loadSavedNotionSyncConfig(db: Db): Promise<NotionSyncConfig> {
  const raw = await getSetting<unknown>(db, NOTION_SYNC_SETTING_KEY)
  return normalizeStoredNotionSyncConfig(raw)
}

export async function loadLastNotionSyncRun(db: Db): Promise<NotionSyncLastRun | null> {
  const raw = await getSetting<unknown>(db, NOTION_SYNC_LAST_RUN_KEY)
  if (!isPlainObject(raw) || typeof raw.ranAt !== 'string') {
    return null
  }
  return raw as unknown as NotionSyncLastRun
}

export interface ExecuteNotionSyncOptions {
  appConfig: AppConfig
  db: Db
  actorUserId: string
  overrideConfig?: unknown
  targetUserId?: string
  dryRun: boolean
  updateGraphFile?: boolean
  fetchImpl?: typeof fetch
  now?: Date
}

let applyLock: Promise<void> = Promise.resolve()

function withApplyLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = applyLock
  let release!: () => void
  applyLock = new Promise<void>((resolve) => {
    release = resolve
  })
  return prev.then(fn).finally(() => release())
}

export async function executeNotionSync(
  opts: ExecuteNotionSyncOptions,
): Promise<NotionSyncRunResult> {
  if (!opts.appConfig.notionToken || opts.appConfig.notionToken.trim() === '') {
    throw new NotionSyncConfigError(
      'NOTION_TOKEN is not configured on the server',
      ['NOTION_TOKEN is not configured on the server'],
      'notion_token_missing',
    )
  }

  const runOnce = async (): Promise<NotionSyncRunResult> => {
    const savedConfig = await loadSavedNotionSyncConfig(opts.db)
    let effectiveConfig = savedConfig

    if (opts.overrideConfig !== undefined) {
      const validated = validateNotionSyncConfig(opts.overrideConfig, savedConfig)
      if (!validated.ok) {
        throw new NotionSyncConfigError(validated.message, validated.details, 'validation_failed')
      }
      effectiveConfig = validated.value
    }

    if (!effectiveConfig.databaseId) {
      throw new NotionSyncConfigError(
        'databaseId is required',
        ['databaseId is required'],
        'database_id_missing',
      )
    }

    const effectiveTargetUserId =
      (typeof opts.targetUserId === 'string' && opts.targetUserId.trim()) ||
      effectiveConfig.targetUserId.trim() ||
      opts.actorUserId.trim()

    if (!effectiveTargetUserId) {
      throw new NotionSyncConfigError(
        'targetUserId could not be resolved',
        ['targetUserId could not be resolved'],
        'validation_failed',
      )
    }

    const now = opts.now ?? new Date()
    const graphFileResolved = resolveNotionGraphFile(opts.appConfig)
    const { nodes: existingGraph, warning: graphLoadWarning } = loadGraphNodesFromFile(
      graphFileResolved,
    )
    const curriculumLectures = loadCurriculumLectures(opts.appConfig, existingGraph)
    const existingProgress = await getAllProgress(opts.db, effectiveTargetUserId)

    const { pages, truncated } = await fetchNotionDatabasePages({
      databaseId: effectiveConfig.databaseId,
      notionToken: opts.appConfig.notionToken!,
      notionApiBase: opts.appConfig.notionApiBase,
      notionApiVersion: opts.appConfig.notionApiVersion,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    })

    const reconciled = reconcileNotionPages({
      pages,
      syncConfig: effectiveConfig,
      existingGraph,
      curriculumLectures,
      existingProgress,
      targetUserId: effectiveTargetUserId,
      now,
    })

    if (opts.dryRun) {
      return {
        ...reconciled.dryRunResult,
        ...(truncated ? { truncated: true } : {}),
      }
    }

    // Apply 1: Batch-upsert progress rows in chunks <= MAX_PROGRESS_BATCH_ITEMS (200)
    let progressUpsertedCount = 0
    for (let i = 0; i < reconciled.progressUpserts.length; i += MAX_PROGRESS_BATCH_ITEMS) {
      const chunk = reconciled.progressUpserts.slice(i, i + MAX_PROGRESS_BATCH_ITEMS)
      const upserted = await upsertProgressBatch(opts.db, effectiveTargetUserId, chunk, now)
      progressUpsertedCount += upserted.length
    }

    // Apply 2: Atomically update runtime notion_knowledge_graph.json when configured/writable
    let graphUpdated = false
    let graphFilePath = graphFileResolved
    let graphWarning: string | undefined = graphLoadWarning

    if (opts.updateGraphFile !== false) {
      if (graphLoadWarning) {
        graphWarning = `${graphLoadWarning}; skipped overwriting graph file to prevent data loss`
      } else {
        const explicitGraph = opts.appConfig.notionGraphFile?.trim() && graphFileResolved
        const writeDir = explicitGraph
          ? resolveWritableDirectory(dirname(graphFileResolved), opts.appConfig)
          : resolveWritableContentDir(opts.appConfig)
        const writeName = explicitGraph ? basename(graphFileResolved) : 'graph/notion_knowledge_graph.json'
        if (!writeDir) {
          graphWarning = 'Set CONTENT_DIR or NOTION_GRAPH_FILE to an existing writable owner location. Bundled demo content is read-only.'
        } else {
          const wrote = atomicWriteJsonFile(
            writeDir,
            writeName,
            reconciled.nextGraph,
          )
          if (wrote) {
            graphUpdated = true
            graphFilePath = resolve(writeDir, writeName)
          } else {
            graphWarning = 'Configured graph file could not be written (permissions or read-only filesystem)'
          }
        }
      }
    }

    const result: NotionSyncRunResult = {
      ...reconciled.dryRunResult,
      dryRun: false,
      ...(truncated ? { truncated: true } : {}),
      progressUpsertedCount,
      graphUpdated,
      graphFilePath,
      ...(graphWarning ? { graphWarning } : {}),
    }

    // Apply 3: Persist last run summary and emit audit log (never log NOTION_TOKEN)
    const lastRun: NotionSyncLastRun = {
      ranAt: result.ranAt,
      ranBy: opts.actorUserId,
      targetUserId: effectiveTargetUserId,
      ...(truncated ? { truncated: true } : {}),
      stats: result.stats,
      progressUpsertedCount,
      graphUpdated,
      graphFilePath: graphFileResolved,
      ...(graphWarning ? { graphWarning } : {}),
    }
    await setSetting(opts.db, NOTION_SYNC_LAST_RUN_KEY, lastRun, opts.actorUserId)

    serverLogBuffer.add({
      level: 'info',
      category: 'admin',
      message: `Notion sync applied by ${opts.actorUserId} for user ${effectiveTargetUserId}: pages=${result.stats.totalNotionPages}, matched=${result.stats.matchedCount}, upserted=${progressUpsertedCount}, graphUpdated=${String(graphUpdated)}`,
      details: {
        targetUserId: effectiveTargetUserId,
        stats: result.stats,
        progressUpsertedCount,
        graphUpdated,
      },
    })

    return result
  }

  return opts.dryRun ? runOnce() : withApplyLock(runOnce)
}

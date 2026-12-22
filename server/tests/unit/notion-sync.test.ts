import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config/load.js'
import {
  DEFAULT_NOTION_SYNC_CONFIG,
  extractNotionPrereqs,
  extractNotionTextValue,
  fetchNotionDatabasePages,
  findNotionProperty,
  mapNotionStatus,
  NotionUpstreamError,
  reconcileNotionPages,
  resolveNotionGraphFile,
  validateNotionSyncConfig,
  validateSafeRegexPattern,
  type CurriculumLecture,
  type GraphNodeRecord,
  type NotionPage,
} from '../../src/services/notionSync.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'notion-sync-unit-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('NotionSyncConfig validation', () => {
  it('accepts defaults and trims/deduplicates statusKeywords', () => {
    const res = validateNotionSyncConfig({
      databaseId: '  00000000-0000-4000-8000-000000000301  ',
      titleProperty: '  Title  ',
      lectureIdPattern: '([a-zA-Z]\\d{2,}-L\\d{2,})',
      statusKeywords: {
        completed: [' done ', 'done', ' ', '已完成'],
        in_progress: [' wip '],
        not_started: [' todo '],
      },
      titleFallbackThreshold: 0.75,
    })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.databaseId).toBe('00000000-0000-4000-8000-000000000301')
      expect(res.value.titleProperty).toBe('Title')
      expect(res.value.statusKeywords.completed).toEqual(['done', '已完成'])
      expect(res.value.statusKeywords.in_progress).toEqual(['wip'])
      expect(res.value.statusKeywords.not_started).toEqual(['todo'])
      expect(res.value.titleFallbackThreshold).toBe(0.75)
    }
  })

  it('rejects unsafe regexes, overlong patterns, out-of-range thresholds, and control chars', () => {
    // Nested quantifiers (ReDoS risk)
    expect(validateSafeRegexPattern('(a+)+')).toMatch(/nested quantifiers/i)
    expect(validateSafeRegexPattern('([a-z]+)*')).toMatch(/nested quantifiers/i)
    expect(validateSafeRegexPattern('(.*){2,}')).toMatch(/nested quantifiers/i)
    // Length > 128
    expect(validateSafeRegexPattern('a'.repeat(129))).toMatch(/<= 128/)
    // Syntax error
    expect(validateSafeRegexPattern('([a-z')).toMatch(/valid regular expression/i)

    const badThresholdLow = validateNotionSyncConfig({ titleFallbackThreshold: 0.2 })
    expect(badThresholdLow.ok).toBe(false)

    const badThresholdHigh = validateNotionSyncConfig({ titleFallbackThreshold: 1.2 })
    expect(badThresholdHigh.ok).toBe(false)

    const badRegex = validateNotionSyncConfig({ lectureIdPattern: '(a+)+' })
    expect(badRegex.ok).toBe(false)

    const badDbId = validateNotionSyncConfig({ databaseId: 'db/../other' })
    expect(badDbId.ok).toBe(false)

    const badCtrl = validateNotionSyncConfig({ titleProperty: 'Name\x00' })
    expect(badCtrl.ok).toBe(false)
  })
})

describe('Property lookup & value extraction', () => {
  it('supports exact -> case-insensitive -> type === title fallback', () => {
    const props = {
      'Course Title': { type: 'title', title: [{ plain_text: '第1讲 · 电阻与电容' }] },
      status: { type: 'status', status: { name: '学习中' } },
      ID: { type: 'unique_id', unique_id: { prefix: 'LEC', number: 42 } },
    }

    expect(extractNotionTextValue(findNotionProperty(props, 'Status', false))).toBe('学习中')
    expect(extractNotionTextValue(findNotionProperty(props, 'Name', true))).toBe('第1讲 · 电阻与电容')
    expect(findNotionProperty(props, 'Missing', false)).toBeUndefined()
    expect(extractNotionTextValue(findNotionProperty(props, 'ID', false))).toBe('LEC-42')
  })

  it('extracts rich_text, formula, number, select, and prerequisites', () => {
    const props = {
      rt: { type: 'rich_text', rich_text: [{ plain_text: 'G01-L02' }] },
      fmStr: { type: 'formula', formula: { type: 'string', string: 'G01-L03' } },
      fmNum: { type: 'formula', formula: { type: 'number', number: 7 } },
      num: { type: 'number', number: 12 },
      sel: { type: 'select', select: { name: 'demo_module' } },
      rel: { type: 'relation', relation: [{ id: 'page-1' }, { id: 'page-2' }] },
      ms: { type: 'multi_select', multi_select: [{ name: 'node_a' }, { name: 'node_b' }] },
      prereqText: { type: 'rich_text', rich_text: [{ plain_text: 'node_x, node_y；node_z' }] },
    }

    expect(extractNotionTextValue(props.rt)).toBe('G01-L02')
    expect(extractNotionTextValue(props.fmStr)).toBe('G01-L03')
    expect(extractNotionTextValue(props.fmNum)).toBe('7')
    expect(extractNotionTextValue(props.num)).toBe('12')
    expect(extractNotionTextValue(props.sel)).toBe('demo_module')
    expect(extractNotionPrereqs(props.rel)).toEqual({
      present: true,
      relationPageIds: ['page-1', 'page-2'],
      directRefs: [],
    })
    expect(extractNotionPrereqs(props.ms)).toEqual({
      present: true,
      relationPageIds: [],
      directRefs: ['node_a', 'node_b'],
    })
    expect(extractNotionPrereqs(props.prereqText)).toEqual({
      present: true,
      relationPageIds: [],
      directRefs: ['node_x', 'node_y', 'node_z'],
    })
  })
})

describe('Status keyword & checkbox mapping', () => {
  const keywords = DEFAULT_NOTION_SYNC_CONFIG.statusKeywords

  it('maps exact statuses, checkboxes, case-insensitive keywords, empty, and unrecognized', () => {
    expect(mapNotionStatus({ type: 'status', status: { name: '已完成' } }, keywords)).toEqual({
      status: '已完成',
      rawNotionStatus: '已完成',
    })
    expect(mapNotionStatus({ type: 'checkbox', checkbox: true }, keywords)).toEqual({
      status: '已完成',
      rawNotionStatus: 'true',
    })
    expect(mapNotionStatus({ type: 'checkbox', checkbox: false }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: 'false',
    })
    expect(mapNotionStatus({ type: 'select', select: { name: 'Mastered ✅' } }, keywords)).toEqual({
      status: '已完成',
      rawNotionStatus: 'Mastered ✅',
    })
    expect(
      mapNotionStatus({ type: 'multi_select', multi_select: [{ name: 'WIP' }] }, keywords),
    ).toEqual({
      status: '学习中',
      rawNotionStatus: 'WIP',
    })
    expect(mapNotionStatus({ type: 'rich_text', rich_text: [{ plain_text: 'Backlog' }] }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: 'Backlog',
    })
    expect(mapNotionStatus({ type: 'status', status: null }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: '',
    })
    expect(mapNotionStatus({ type: 'select', select: { name: 'Blocked' } }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: 'Blocked',
      warning: 'unrecognized_status:Blocked',
    })
    // Negated completion terms must not falsely map to '已完成'
    expect(mapNotionStatus({ type: 'status', status: { name: '未完成' } }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: '未完成',
      warning: 'unrecognized_status:未完成',
    })
    expect(mapNotionStatus({ type: 'status', status: { name: 'not completed' } }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: 'not completed',
      warning: 'unrecognized_status:not completed',
    })
    expect(mapNotionStatus({ type: 'status', status: { name: 'undone' } }, keywords)).toEqual({
      status: '未开始',
      rawNotionStatus: 'undone',
      warning: 'unrecognized_status:undone',
    })
  })

  it('deduplicates new graph nodes and preserves existing progress on missing/unrecognized status', () => {
    const out = reconcileNotionPages({
      pages: [
        {
          id: 'dup-1',
          properties: {
            Name: { type: 'title', title: [{ plain_text: 'G01-L02 第一版' }] },
            Status: { type: 'status', status: { name: '学习中' } },
          },
        },
        {
          id: 'dup-2',
          properties: {
            Name: { type: 'title', title: [{ plain_text: 'G01-L02 第二版' }] },
            Status: { type: 'status', status: { name: '已完成' } },
          },
        },
        {
          id: 'existing-missing-status',
          properties: {
            Name: { type: 'title', title: [{ plain_text: 'G06-L03' }] },
            ID: { type: 'rich_text', rich_text: [{ plain_text: 'G06-L03' }] },
            // No Status property -> must preserve existing '已完成' instead of resetting
          },
        },
      ],
      syncConfig: DEFAULT_NOTION_SYNC_CONFIG,
      existingGraph: [
        {
          notionPageId: 'page-g06-l03',
          nodeId: 'demo_module_alpha',
          title: 'G06-L03',
          groupId: 'G06',
          lectureId: 'G06-L03',
          status: '已完成',
        },
      ],
      curriculumLectures: [],
      existingProgress: [
        {
          lecture_id: 'g06-l03',
          group_id: 'g06',
          status: '已完成',
          completed_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-01T00:00:00.000Z',
          notion_node_id: 'demo_module_alpha',
          notion_page_id: 'page-g06-l03',
        },
      ],
      targetUserId: 'admin-1',
    })

    // Only one new node added for G01-L02 despite two Notion pages
    expect(out.dryRunResult.newNodes).toHaveLength(1)
    expect(out.nextGraph.filter((n) => n.lectureId === 'G01-L02')).toHaveLength(1)
    // Existing '已完成' progress for g06-l03 is preserved (not reset to '未开始')
    expect(out.progressUpserts.find((p) => p.lecture_id === 'g06-l03')).toBeUndefined()
    expect(out.nextGraph.find((n) => n.lectureId === 'G06-L03')?.status).toBe('已完成')
  })
})

describe('4-level lecture/node matching, ambiguity detection & diff calculation', () => {
  const existingGraph: GraphNodeRecord[] = [
    {
      notionPageId: '00000000-0000-4000-8000-000000000101',
      nodeId: 'demo_module_alpha',
      title: '第3讲 · 示例模块 Alpha',
      groupId: 'G06',
      lectureId: 'G06-L03',
      lecturePath: '/g06/L03',
      status: '未开始',
      completedDate: null,
      prerequisites: ['db_sql_basics'],
      subsequents: [],
    },
    {
      notionPageId: '00000000-0000-4000-8000-000000000102',
      nodeId: 'demo_topic_alpha',
      title: '第1讲 · 示例主题 Alpha',
      groupId: 'G01',
      lectureId: 'G01-L01',
      lecturePath: '/g01/L01',
      status: '学习中',
      completedDate: null,
      prerequisites: [],
      subsequents: [],
    },
  ]

  const curriculumLectures: CurriculumLecture[] = [
    { lectureId: 'g06-l03', nodeId: 'demo_module_alpha', title: '第3讲 · 示例模块 Alpha' },
    { lectureId: 'g01-l01', nodeId: 'demo_topic_alpha', title: '第1讲 · 示例主题 Alpha' },
    { lectureId: 'g01-l02', nodeId: 'demo_topic_beta', title: '第2讲 · 示例主题 Beta' },
    { lectureId: 'g03-l10', nodeId: 'esp_http_client', title: 'ESP-IDF HTTP Client（POST / JSON / 超时与状态码）' },
    { lectureId: 'g02-l01', nodeId: 'net_tcp_handshake', title: '第1讲 · 网络协议基础与报文分析' },
    { lectureId: 'g02-l02', nodeId: 'net_udp_datagram', title: '第2讲 · 网络协议基础与可靠传输' },
  ]

  it('matches across page_id, node_id, lecture_id_prop, lecture_id_regex, title_exact, title_keyword, and flags ambiguous ties', () => {
    const pages: NotionPage[] = [
      // 1. page_id (without dashes to verify UUID normalization) + relation prereq
      {
        id: '00000000000040008000000000000101',
        properties: {
          Name: { type: 'title', title: [{ plain_text: 'SQLAlchemy' }] },
          Status: { type: 'status', status: { name: 'Done' } },
          Prerequisites: {
            type: 'relation',
            relation: [{ id: '00000000-0000-4000-8000-000000000102' }],
          },
        },
      },
      // 2. node_id
      {
        id: 'new-page-for-ee',
        properties: {
          Name: { type: 'title', title: [{ plain_text: '元件模型' }] },
          ID: { type: 'rich_text', rich_text: [{ plain_text: 'demo_topic_alpha' }] },
          Status: { type: 'checkbox', checkbox: true },
        },
      },
      // 3. lecture_id_regex in title + new node (not in existingGraph)
      {
        id: 'page-g01-l02',
        properties: {
          Name: { type: 'title', title: [{ plain_text: 'G01-L02 直流与交流元件' }] },
          Status: { type: 'select', select: { name: '学习中' } },
          Prerequisites: { type: 'multi_select', multi_select: [{ name: 'demo_topic_alpha' }] },
        },
      },
      // 4a. title_keyword unique match (not in existingGraph -> new node)
      {
        id: 'page-esp-http',
        properties: {
          Name: { type: 'title', title: [{ plain_text: 'ESP-IDF HTTP Client' }] },
          Status: { type: 'status', status: { name: '已完成' } },
        },
      },
      // 4b. ambiguous title match -> ties on g02-l01 & g02-l02
      {
        id: 'page-ambig',
        properties: {
          Name: { type: 'title', title: [{ plain_text: '网络协议基础' }] },
          Status: { type: 'status', status: { name: '学习中' } },
        },
      },
      // Unmatched
      {
        id: 'page-unknown',
        properties: {
          Name: { type: 'title', title: [{ plain_text: '量子引力导论' }] },
          ID: { type: 'rich_text', rich_text: [{ plain_text: 'unknown_node' }] },
          Status: { type: 'status', status: { name: 'WeirdStatus' } },
        },
      },
    ]

    const out = reconcileNotionPages({
      pages,
      syncConfig: DEFAULT_NOTION_SYNC_CONFIG,
      existingGraph,
      curriculumLectures,
      existingProgress: [
        {
          lecture_id: 'g01-l01',
          group_id: 'g01',
          status: '学习中',
          completed_at: null,
          updated_at: '2026-12-01T00:00:00.000Z',
          notion_node_id: 'demo_topic_alpha',
          notion_page_id: null,
        },
      ],
      targetUserId: 'admin-1',
      now: new Date('2026-12-15T10:00:00.000Z'),
    })

    expect(out.dryRunResult.stats).toEqual({
      totalNotionPages: 6,
      matchedCount: 4,
      statusChangeCount: 4,
      newNodeCount: 2,
      prereqChangeCount: 1,
      unmatchedCount: 2,
    })

    expect(out.dryRunResult.statusChanges.map((s) => [s.lectureId, s.matchedBy, s.fromStatus, s.toStatus])).toEqual([
      ['g06-l03', 'page_id', '未开始', '已完成'],
      ['g01-l01', 'node_id', '学习中', '已完成'],
      ['g01-l02', 'lecture_id_regex', '未开始', '学习中'],
      ['g03-l10', 'title_keyword', '未开始', '已完成'],
    ])

    expect(out.dryRunResult.prereqChanges).toEqual([
      {
        nodeId: 'demo_module_alpha',
        lectureId: 'g06-l03',
        title: 'SQLAlchemy',
        added: ['demo_topic_alpha'],
        removed: ['db_sql_basics'],
        before: ['db_sql_basics'],
        after: ['demo_topic_alpha'],
      },
    ])

    expect(out.dryRunResult.newNodes.map((n) => n.lectureId)).toEqual(['g01-l02', 'g03-l10'])

    expect(out.dryRunResult.unmatched).toHaveLength(2)
    expect(out.dryRunResult.unmatched[0]?.reason).toBe('ambiguous_title_match')
    expect(out.dryRunResult.unmatched[0]?.candidates?.map((c) => c.lectureId)).toEqual([
      'g02-l01',
      'g02-l02',
    ])
    expect(out.dryRunResult.unmatched[1]?.reason).toBe('no_matching_lecture')
  })

  it('respects enableTitleFallback=false, syncPrerequisites=false, and includeNewNodes=false', () => {
    const pages: NotionPage[] = [
      {
        id: '00000000-0000-4000-8000-000000000101',
        properties: {
          Name: { type: 'title', title: [{ plain_text: 'SQLAlchemy' }] },
          Status: { type: 'status', status: { name: '已完成' } },
          Prerequisites: { type: 'rich_text', rich_text: [{ plain_text: 'other_node' }] },
        },
      },
      {
        id: 'page-esp-http',
        properties: {
          Name: { type: 'title', title: [{ plain_text: 'ESP-IDF HTTP Client' }] },
          Status: { type: 'status', status: { name: '已完成' } },
        },
      },
      {
        id: 'page-g01-l02',
        properties: {
          ID: { type: 'rich_text', rich_text: [{ plain_text: 'G01-L02' }] },
          Name: { type: 'title', title: [{ plain_text: '直流与交流' }] },
          Status: { type: 'status', status: { name: '学习中' } },
        },
      },
    ]

    const out = reconcileNotionPages({
      pages,
      syncConfig: {
        ...DEFAULT_NOTION_SYNC_CONFIG,
        enableTitleFallback: false,
        syncPrerequisites: false,
        includeNewNodes: false,
      },
      existingGraph,
      curriculumLectures,
      existingProgress: [],
      targetUserId: 'admin-1',
    })

    // ESP-IDF HTTP Client is unmatched because enableTitleFallback=false
    expect(out.dryRunResult.stats.unmatchedCount).toBe(1)
    expect(out.dryRunResult.unmatched[0]?.notionPageId).toBe('page-esp-http')
    // G01-L02 matched by lecture_id_prop, updates progress DB, but not added to newNodes
    expect(out.dryRunResult.stats.newNodeCount).toBe(0)
    expect(out.dryRunResult.stats.prereqChangeCount).toBe(0)
    expect(out.progressUpserts.map((p) => p.lecture_id)).toEqual(['g06-l03', 'g01-l02'])
  })
})

describe('fetchNotionDatabasePages & resolveNotionGraphFile', () => {
  it('paginates through cursor pages and never leaks token on upstream errors', async () => {
    const secretToken = 'ntn_super_secret_token_abc123'
    let callCount = 0
    const mockFetch: typeof fetch = async (_url, init) => {
      callCount++
      expect((init?.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${secretToken}`)
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            results: [{ id: 'p1', properties: {} }],
            has_more: true,
            next_cursor: 'cursor-2',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          results: [{ id: 'p2', properties: {} }],
          has_more: false,
          next_cursor: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const res = await fetchNotionDatabasePages({
      databaseId: 'db-123',
      notionToken: secretToken,
      notionApiBase: 'https://api.notion.com/',
      notionApiVersion: '2022-06-28',
      fetchImpl: mockFetch,
    })

    expect(callCount).toBe(2)
    expect(res.pages.map((p) => p.id)).toEqual(['p1', 'p2'])
    expect(res.truncated).toBe(false)

    const failingFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ message: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })

    let caught: unknown
    try {
      await fetchNotionDatabasePages({
        databaseId: 'db-123',
        notionToken: secretToken,
        notionApiBase: 'https://api.notion.com',
        notionApiVersion: '2022-06-28',
        fetchImpl: failingFetch,
      })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(NotionUpstreamError)
    expect((caught as Error).message).not.toContain(secretToken)
  })

  it('resolves explicit NOTION_GRAPH_FILE before siteDistDir fallback', () => {
    const dir = makeTempDir()
    const explicitPath = join(dir, 'custom_graph.json')
    const distDir = join(dir, 'dist')
    writeFileSync(explicitPath, '[]', 'utf8')

    const cfgExplicit = loadConfig({
      DATABASE_URL: 'pglite:memory',
      NOTION_GRAPH_FILE: explicitPath,
      SITE_DIST_DIR: distDir,
    })
    expect(resolveNotionGraphFile(cfgExplicit)).toBe(explicitPath)
  })

  it('accepts quantified non-capturing/named/lookahead groups while rejecting nested quantifiers', () => {
    for (const valid of ['(?:a)+', '(?<id>G\\d)+', '(?=G)\\w+']) {
      expect(validateSafeRegexPattern(valid), valid).toBeNull()
    }
    for (const unsafe of ['(?:a+)+', '(?<id>G\\d+)+']) {
      expect(validateSafeRegexPattern(unsafe), unsafe).toContain('nested quantifiers')
    }
  })
})

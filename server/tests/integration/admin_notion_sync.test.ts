import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/app.js'
import type { AppConfig } from '../../src/config/schema.js'
import { createDb } from '../../src/db/index.js'
import { runMigrations } from '../../src/db/migrate.js'
import type { Db } from '../../src/db/types.js'
import { serverLogBuffer } from '../../src/http/logBuffer.js'
import { getAllProgress } from '../../src/repo/progress.js'
import { getSetting } from '../../src/repo/siteSettings.js'
import type { GraphNodeRecord, NotionSyncRunResult } from '../../src/services/notionSync.js'

const SECRET_NOTION_TOKEN = 'ntn_integration_secret_do_not_leak_987654'

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    databaseUrl: 'pglite:memory',
    databaseUrlDirect: null,
    host: '127.0.0.1',
    port: 8100,
    authAdapter: 'trusted-header',
    authHeaderPreset: 'authelia',
    authHeaderUser: 'Remote-User',
    authHeaderGroups: 'Remote-Groups',
    authHeaderEmail: 'Remote-Email',
    authHeaderName: 'Remote-Name',
    authGroupSeparator: ',',
    authRoleMap: {
      admins: ['admin'],
      authors: ['author'],
      students: ['reader'],
    },
    logoutUrl: null,
    dbAutoMigrate: false,
    notionHealthUrl: null,
    notionToken: SECRET_NOTION_TOKEN,
    notionGraphFile: null,
    notionApiBase: 'https://api.notion.com',
    notionApiVersion: '2022-06-28',
    allowNonLoopback: false,
    logLevel: 'info',
    aiProvider: 'off',
    difyApiBase: 'https://api.dify.ai/v1',
    difyApiKey: null,
    openaiApiBase: 'https://api.openai.com/v1',
    openaiApiKey: null,
    openaiModel: 'gpt-4o-mini',
    aiUpstreamTimeoutMs: 60000,
    aiUploadMaxBytes: 52428800,
    aiAllowAnonymous: false,
    aiRatePerMinute: 20,
    aiMaxConcurrent: 2,
    aiDailyLimit: 300,
    writeRatePerMinute: 120,
    aiQueryMaxBytes: 8192,
    aiInputsMaxBytes: 32768,
    aiStreamMaxMs: 300000,
    aiAccessLog: false,
    aiPromptsFile: null,
    siteDistDir: join(tmpdir(), 'notion-sync-nonexistent-dist'),
    aiToolsFile: null,
    aiToolTimeoutMs: 8000,
    aiToolMaxResultBytes: 24000,
    aiToolMaxSteps: 5,
    aiMcpToken: null,
    aiMcpTicketSecret: null,
    authCookieName: 'lec_session',
    authCookieSecure: 'auto',
    sessionTtlHours: 12,
    rememberMeDays: 30,
    authMethodsEnabled: 'password,passkey,gateway',
    webauthnRpId: '',
    webauthnRpName: 'Interactive Lecture Engine',
    webauthnOrigin: '',
    authBootstrapToken: null,
    ...overrides,
  }
}

const ADMIN_HEADERS = {
  'Remote-User': 'admin-alice',
  'Remote-Groups': 'admins',
}

const AUTHOR_HEADERS = {
  'Remote-User': 'author-bob',
  'Remote-Groups': 'authors',
}

const READER_HEADERS = {
  'Remote-User': 'reader-carol',
  'Remote-Groups': 'students',
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'notion-sync-integ-'))
  tempDirs.push(dir)
  return dir
}

describe('Admin Notion Dynamic Sync Integration Tests', () => {
  let db: Db
  const prevContentDir = process.env.CONTENT_DIR

  beforeAll(async () => {
    process.env.CONTENT_DIR = ''
    db = createDb('pglite:memory')
    await runMigrations(db)
  })

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  afterAll(async () => {
    if (prevContentDir === undefined) {
      delete process.env.CONTENT_DIR
    } else {
      process.env.CONTENT_DIR = prevContentDir
    }
    await db.close()
  })

  it('enforces strict admin auth (401/403) and blocks generic settings access to reserved keys', async () => {
    const app = createApp(makeTestConfig(), db)

    const unauth = await app.request('/api/admin/notion-sync/config')
    expect(unauth.status).toBe(401)

    const reader = await app.request('/api/admin/notion-sync/config', {
      headers: READER_HEADERS,
    })
    expect(reader.status).toBe(403)

    const author = await app.request('/api/admin/notion-sync/config', {
      headers: AUTHOR_HEADERS,
    })
    expect(author.status).toBe(403)

    const reservedGet = await app.request('/api/admin/settings/notion_sync', {
      headers: ADMIN_HEADERS,
    })
    expect(reservedGet.status).toBe(400)
    expect((await reservedGet.json() as { error: string }).error).toBe('reserved_setting_key')

    const reservedLastRun = await app.request('/api/admin/settings/notion_sync_last_run', {
      headers: ADMIN_HEADERS,
    })
    expect(reservedLastRun.status).toBe(400)
    expect((await reservedLastRun.json() as { error: string }).error).toBe('reserved_setting_key')
  })

  it('supports GET/PUT config with validation and never leaks NOTION_TOKEN', async () => {
    const dir = makeTempDir()
    const graphPath = join(dir, 'notion_knowledge_graph.json')
    writeFileSync(graphPath, '[]', 'utf8')

    const app = createApp(makeTestConfig({ notionGraphFile: graphPath }), db)

    const getRes1 = await app.request('/api/admin/notion-sync/config', {
      headers: ADMIN_HEADERS,
    })
    expect(getRes1.status).toBe(200)
    expect(getRes1.headers.get('cache-control')).toContain('no-store')
    const text1 = await getRes1.text()
    expect(text1).not.toContain(SECRET_NOTION_TOKEN)
    const body1 = JSON.parse(text1) as {
      ok: boolean
      tokenConfigured: boolean
      graphFileResolved: string | null
      config: { databaseId: string; titleProperty: string }
      lastSync: unknown
    }
    expect(body1.ok).toBe(true)
    expect(body1.tokenConfigured).toBe(true)
    expect(body1.graphFileResolved).toBe(graphPath)
    expect(body1.config.titleProperty).toBe('Name')

    // Invalid regex rejected with 400
    const badPut = await app.request('/api/admin/notion-sync/config', {
      method: 'PUT',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          databaseId: 'db-uuid-123',
          lectureIdPattern: '(a+)+',
        },
      }),
    })
    expect(badPut.status).toBe(400)
    const badBody = (await badPut.json()) as { ok: boolean; error: string }
    expect(badBody.ok).toBe(false)
    expect(badBody.error).toBe('validation_failed')

    // Valid PUT saves config
    const goodPut = await app.request('/api/admin/notion-sync/config', {
      method: 'PUT',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          databaseId: '00000000-0000-4000-8000-000000000201',
          titleProperty: 'Name',
          idProperty: 'ID',
          statusProperty: 'Status',
          prereqProperty: 'Prerequisites',
          enableTitleFallback: true,
          titleFallbackThreshold: 0.6,
        },
      }),
    })
    expect(goodPut.status).toBe(200)
    expect(goodPut.headers.get('cache-control')).toContain('no-store')
    const goodText = await goodPut.text()
    expect(goodText).not.toContain(SECRET_NOTION_TOKEN)
    const goodBody = JSON.parse(goodText) as {
      ok: boolean
      config: { databaseId: string; titleFallbackThreshold: number }
    }
    expect(goodBody.ok).toBe(true)
    expect(goodBody.config.databaseId).toBe('00000000-0000-4000-8000-000000000201')
    expect(goodBody.config.titleFallbackThreshold).toBe(0.6)
  })

  it('guards missing token, missing databaseId, and upstream 502 errors cleanly', async () => {
    const noTokenApp = createApp(makeTestConfig({ notionToken: null }), db)
    const noTokenRes = await noTokenApp.request('/api/admin/notion-sync/preview', {
      method: 'POST',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { databaseId: 'db-1' } }),
    })
    expect(noTokenRes.status).toBe(400)
    expect((await noTokenRes.json() as { error: string }).error).toBe('notion_token_missing')

    const appWithToken = createApp(makeTestConfig(), db)
    const noDbRes = await appWithToken.request('/api/admin/notion-sync/preview', {
      method: 'POST',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { databaseId: '' } }),
    })
    expect(noDbRes.status).toBe(400)
    expect((await noDbRes.json() as { error: string }).error).toBe('database_id_missing')

    const upstreamFailApp = createApp(makeTestConfig(), db, {
      notionFetch: async () =>
        new Response(JSON.stringify({ message: `Auth error with ${SECRET_NOTION_TOKEN}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
    })
    const failRes = await upstreamFailApp.request('/api/admin/notion-sync/preview', {
      method: 'POST',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { databaseId: 'db-1' } }),
    })
    expect(failRes.status).toBe(502)
    const failBody = (await failRes.json()) as { error: string; message: string }
    expect(failBody.error).toBe('notion_upstream_error')
    expect(failBody.message).not.toContain(SECRET_NOTION_TOKEN)
  })

  it('runs preview strictly read-only, then apply mutates progress DB, graph JSON, and lastSync', async () => {
    const dir = makeTempDir()
    const graphPath = join(dir, 'notion_knowledge_graph.json')
    const initialGraph: GraphNodeRecord[] = [
      {
        notionPageId: 'page-g01-l01',
        nodeId: 'demo_topic_alpha',
        title: '第1讲 · 示例主题 Alpha',
        category: 'G01',
        groupId: 'G01',
        lectureId: 'G01-L01',
        lecturePath: '/g01/L01',
        status: '未开始',
        completedDate: null,
        prerequisites: [],
        subsequents: [],
      },
    ]
    writeFileSync(graphPath, JSON.stringify(initialGraph, null, 2), 'utf8')

    const notionPages = [
      {
        id: 'page-g01-l01',
        properties: {
          Name: { type: 'title', title: [{ plain_text: '第1讲 · 示例主题 Alpha' }] },
          Status: { type: 'status', status: { name: 'Done' } },
          Prerequisites: { type: 'multi_select', multi_select: [{ name: 'demo_prereq_base' }] },
        },
      },
      {
        id: 'page-g02-l03',
        properties: {
          Name: { type: 'title', title: [{ plain_text: 'G02-L03 示例主题 Gamma' }] },
          ID: { type: 'rich_text', rich_text: [{ plain_text: 'demo_topic_gamma' }] },
          Status: { type: 'status', status: { name: '学习中' } },
          Prerequisites: { type: 'relation', relation: [{ id: 'page-g01-l01' }] },
        },
      },
    ]

    const app = createApp(makeTestConfig({ notionGraphFile: graphPath }), db, {
      notionFetch: async () =>
        new Response(
          JSON.stringify({ results: notionPages, has_more: false, next_cursor: null }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })

    // 1. Preview (dry-run) must NOT mutate DB, graph file, or lastSync
    const previewRes = await app.request('/api/admin/notion-sync/preview', {
      method: 'POST',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUserId: 'sync-target-user',
        config: { databaseId: 'db-live-1' },
      }),
    })
    expect(previewRes.status).toBe(200)
    expect(previewRes.headers.get('cache-control')).toContain('no-store')
    const previewText = await previewRes.text()
    expect(previewText).not.toContain(SECRET_NOTION_TOKEN)
    const previewBody = JSON.parse(previewText) as NotionSyncRunResult

    expect(previewBody.ok).toBe(true)
    expect(previewBody.dryRun).toBe(true)
    expect(previewBody.targetUserId).toBe('sync-target-user')
    expect(previewBody.stats.matchedCount).toBe(2)
    expect(previewBody.stats.statusChangeCount).toBe(2)
    expect(previewBody.stats.newNodeCount).toBe(1)
    expect(previewBody.stats.prereqChangeCount).toBe(1)

    // Verify DB & graph untouched after preview
    expect(await getAllProgress(db, 'sync-target-user')).toEqual([])
    const graphAfterPreview = JSON.parse(readFileSync(graphPath, 'utf8')) as GraphNodeRecord[]
    expect(graphAfterPreview).toHaveLength(1)
    expect(graphAfterPreview[0]?.status).toBe('未开始')
    expect(await getSetting(db, 'notion_sync_last_run')).toBeNull()

    // 2. Apply mutates DB, atomic graph JSON, and saves notion_sync_last_run
    const applyRes = await app.request('/api/admin/notion-sync/apply', {
      method: 'POST',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetUserId: 'sync-target-user',
        config: { databaseId: 'db-live-1' },
      }),
    })
    expect(applyRes.status).toBe(200)
    expect(applyRes.headers.get('cache-control')).toContain('no-store')
    const applyText = await applyRes.text()
    expect(applyText).not.toContain(SECRET_NOTION_TOKEN)
    const applyBody = JSON.parse(applyText) as NotionSyncRunResult

    expect(applyBody.ok).toBe(true)
    expect(applyBody.dryRun).toBe(false)
    expect(applyBody.progressUpsertedCount).toBe(2)
    expect(applyBody.graphUpdated).toBe(true)
    expect(applyBody.graphFilePath).toBe(graphPath)

    // Progress DB reflects synced statuses
    const progressRows = await getAllProgress(db, 'sync-target-user')
    expect(progressRows).toHaveLength(2)
    const g01 = progressRows.find((r) => r.lecture_id === 'g01-l01')
    const g02 = progressRows.find((r) => r.lecture_id === 'g02-l03')
    expect(g01?.status).toBe('已完成')
    expect(g01?.notion_node_id).toBe('demo_topic_alpha')
    expect(g01?.notion_page_id).toBe('page-g01-l01')
    expect(g02?.status).toBe('学习中')
    expect(g02?.notion_node_id).toBe('demo_topic_gamma')

    // Graph JSON updated atomically
    const graphAfterApply = JSON.parse(readFileSync(graphPath, 'utf8')) as GraphNodeRecord[]
    expect(graphAfterApply).toHaveLength(2)
    expect(graphAfterApply[0]?.status).toBe('已完成')
    expect(graphAfterApply[0]?.completedDate).toBeTruthy()
    expect(graphAfterApply[0]?.prerequisites).toEqual(['demo_prereq_base'])
    expect(graphAfterApply[1]?.nodeId).toBe('demo_topic_gamma')
    expect(graphAfterApply[1]?.prerequisites).toEqual(['demo_topic_alpha'])

    // GET /config now includes lastSync
    const getRes2 = await app.request('/api/admin/notion-sync/config', {
      headers: ADMIN_HEADERS,
    })
    const body2 = (await getRes2.json()) as { lastSync: { progressUpsertedCount: number; targetUserId: string } | null }
    expect(body2.lastSync?.progressUpsertedCount).toBe(2)
    expect(body2.lastSync?.targetUserId).toBe('sync-target-user')

    // Ensure serverLogBuffer never leaked SECRET_NOTION_TOKEN
    const recentLogs = JSON.stringify(serverLogBuffer.getEntries({ limit: 50 }))
    expect(recentLogs).not.toContain(SECRET_NOTION_TOKEN)
  })

  it('handles unwritable graph file non-fatally during apply', async () => {
    const dir = makeTempDir()
    const blockingFile = join(dir, 'not-a-directory')
    writeFileSync(blockingFile, 'blocker', 'utf8')
    const unwritableGraphPath = join(blockingFile, 'notion_knowledge_graph.json')

    const app = createApp(makeTestConfig({ notionGraphFile: unwritableGraphPath }), db, {
      notionFetch: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                id: 'page-g04-l01',
                properties: {
                  Name: { type: 'title', title: [{ plain_text: 'G04-L01 驱动开发' }] },
                  Status: { type: 'checkbox', checkbox: true },
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })

    const applyRes = await app.request('/api/admin/notion-sync/apply', {
      method: 'POST',
      headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { databaseId: 'db-no-graph' },
      }),
    })
    expect(applyRes.status).toBe(200)
    const body = (await applyRes.json()) as NotionSyncRunResult
    expect(body.progressUpsertedCount).toBe(1)
    expect(body.graphUpdated).toBe(false)
    expect(body.graphWarning).toBeTruthy()
  })

  it('skips overwriting existing graph file when it contains malformed JSON or non-array data', async () => {
    for (const rawContent of ['{not valid json', JSON.stringify({ not: 'an array' })]) {
      const dir = makeTempDir()
      const graphPath = join(dir, 'notion_knowledge_graph.json')
      writeFileSync(graphPath, rawContent, 'utf8')
      const app = createApp(makeTestConfig({ notionGraphFile: graphPath }), db, {
        notionFetch: async () =>
          new Response(
            JSON.stringify({
              results: [
                {
                  id: 'page-corrupt-check',
                  properties: {
                    Name: { type: 'title', title: [{ plain_text: 'D01-L01 Sample' }] },
                    Status: { type: 'checkbox', checkbox: true },
                  },
                },
              ],
              has_more: false,
              next_cursor: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      })

      const applyRes = await app.request('/api/admin/notion-sync/apply', {
        method: 'POST',
        headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: { databaseId: 'db-corrupt-graph' } }),
      })
      expect(applyRes.status).toBe(200)
      const body = (await applyRes.json()) as NotionSyncRunResult
      expect(body.graphUpdated).toBe(false)
      expect(body.graphWarning).toContain('skipped overwriting')
      expect(readFileSync(graphPath, 'utf8')).toBe(rawContent)
    }
  })
})

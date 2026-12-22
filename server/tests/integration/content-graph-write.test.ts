import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/app.js'
import { loadConfig } from '../../src/config/load.js'
import { createDb } from '../../src/db/index.js'
import { runMigrations } from '../../src/db/migrate.js'
import type { Db } from '../../src/db/types.js'
import type { AppConfig } from '../../src/config/schema.js'

describe('graph disk updates use explicit owner destinations', () => {
  let db: Db
  const roots: string[] = []
  const fixture = () => { const dir = mkdtempSync(join(tmpdir(), 'graph-write-boundary-')); roots.push(dir); return dir }
  beforeAll(async () => { db = createDb('pglite:memory'); await runMigrations(db) })
  afterAll(async () => { await db.close(); for (const dir of roots) rmSync(dir, { recursive: true, force: true }) })
  async function apply(overrides: Partial<AppConfig>) {
    const cfg = loadConfig({ DATABASE_URL: 'pglite:memory', AUTH_ADAPTER: 'trusted-header', NOTION_TOKEN: 'synthetic-test-only', CONTENT_DIR: '' })
    const app = createApp({ ...cfg, authRoleMap: { admins: ['admin'] }, ...overrides }, db, {
      notionFetch: async () => new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    })
    const response = await app.request('/api/admin/notion-sync/apply', {
      method: 'POST',
      headers: { 'Remote-User': 'synthetic-admin', 'Remote-Groups': 'admins', 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUserId: 'synthetic-reader', config: { databaseId: '00000000-0000-4000-8000-000000000002' } }),
    })
    expect(response.status).toBe(200)
    return await response.json() as { graphUpdated: boolean; graphFilePath: string | null; graphWarning?: string }
  }
  it('does not overwrite a graph found in built output without an explicit disk target', async () => {
    const root = fixture(); const file = join(root, 'notion_knowledge_graph.json'); const original = '[\n]\n'
    writeFileSync(file, original)
    const result = await apply({ siteDistDir: root, contentDir: null, notionGraphFile: null })
    expect(result.graphUpdated).toBe(false); expect(result.graphWarning).toContain('CONTENT_DIR')
    expect(readFileSync(file, 'utf8')).toBe(original)
  })
  it('writes to the explicit content root while retaining its fallback graph source', async () => {
    const root = fixture(); const dist = join(root, 'dist'); const owner = join(root, 'owner')
    mkdirSync(dist); mkdirSync(owner)
    const source = join(dist, 'notion_knowledge_graph.json'); writeFileSync(source, '[\n]\n')
    const result = await apply({ siteDistDir: dist, contentDir: owner, notionGraphFile: null })
    expect(result.graphUpdated).toBe(true)
    expect(result.graphFilePath).toBe(join(realpathSync(owner), 'graph/notion_knowledge_graph.json'))
    expect(readFileSync(source, 'utf8')).toBe('[\n]\n')
    expect(JSON.parse(readFileSync(result.graphFilePath!, 'utf8'))).toEqual([])
  })
  it('blocks even an explicit graph file during forced demo mode', async () => {
    const root = fixture(); const file = join(root, 'owner.json'); writeFileSync(file, '[\n]\n')
    const result = await apply({ notionGraphFile: file, contentDemo: '1' })
    expect(result.graphUpdated).toBe(false); expect(readFileSync(file, 'utf8')).toBe('[\n]\n')
  })
})

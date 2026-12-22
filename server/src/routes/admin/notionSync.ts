import { Hono, type Context } from 'hono'
import type { AppEnv } from '../../app.js'
import type { AppConfig } from '../../config/schema.js'
import type { Db } from '../../db/types.js'
import { serverLogBuffer } from '../../http/logBuffer.js'
import { setSetting } from '../../repo/siteSettings.js'
import {
  DEFAULT_NOTION_SYNC_CONFIG,
  executeNotionSync,
  loadLastNotionSyncRun,
  loadSavedNotionSyncConfig,
  NOTION_SYNC_SETTING_KEY,
  NotionSyncConfigError,
  NotionUpstreamError,
  resolveNotionGraphFile,
  validateNotionSyncConfig,
} from '../../services/notionSync.js'

export interface AdminNotionSyncRouterOptions {
  fetchImpl?: typeof fetch
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

async function parseOptionalJsonBody(
  c: Context<AppEnv>,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const rawText = await c.req.text()
  if (!rawText.trim()) {
    return { ok: true, body: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return {
      ok: false,
      response: c.json({ ok: false, error: 'invalid_request', message: 'Invalid JSON body' }, 400),
    }
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      response: c.json(
        { ok: false, error: 'validation_failed', message: 'Request body must be a JSON object' },
        400,
      ),
    }
  }
  return { ok: true, body: parsed }
}

function buildMeta(config: AppConfig): {
  tokenConfigured: boolean
  graphFileResolved: string | null
} {
  return {
    tokenConfigured: Boolean(config.notionToken && config.notionToken.trim() !== ''),
    graphFileResolved: resolveNotionGraphFile(config),
  }
}

export function createAdminNotionSyncRouter(
  config: AppConfig,
  db: Db,
  options: AdminNotionSyncRouterOptions = {},
): Hono<AppEnv> {
  const router = new Hono<AppEnv>()

  router.use('*', async (c, next) => {
    await next()
    c.header('Cache-Control', 'no-store')
  })

  router.get('/config', async (c) => {
    c.header('Cache-Control', 'no-store')
    const [syncConfig, lastSync] = await Promise.all([
      loadSavedNotionSyncConfig(db),
      loadLastNotionSyncRun(db),
    ])
    const meta = buildMeta(config)
    return c.json(
      {
        ok: true,
        ...meta,
        config: syncConfig,
        lastSync,
      },
      200,
    )
  })

  router.put('/config', async (c) => {
    c.header('Cache-Control', 'no-store')
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: 'invalid_request', message: 'Invalid JSON body' }, 400)
    }

    if (!isPlainObject(body) || !('config' in body)) {
      return c.json(
        {
          ok: false,
          error: 'validation_failed',
          message: 'Request body must be a JSON object with a config property',
          details: ['Missing config property'],
        },
        400,
      )
    }

    const validation = validateNotionSyncConfig(body.config, DEFAULT_NOTION_SYNC_CONFIG)
    if (!validation.ok) {
      return c.json(
        {
          ok: false,
          error: 'validation_failed',
          message: validation.message,
          details: validation.details,
        },
        400,
      )
    }

    const userId = c.get('effectiveUserId') ?? c.get('userId') ?? 'admin'
    await setSetting(db, NOTION_SYNC_SETTING_KEY, validation.value, userId)

    serverLogBuffer.add({
      level: 'info',
      category: 'admin',
      message: `Notion sync configuration updated by ${userId}`,
      details: {
        databaseIdSet: validation.value.databaseId.length > 0,
        enableTitleFallback: validation.value.enableTitleFallback,
        syncPrerequisites: validation.value.syncPrerequisites,
        includeNewNodes: validation.value.includeNewNodes,
      },
    })

    const meta = buildMeta(config)
    return c.json(
      {
        ok: true,
        ...meta,
        config: validation.value,
      },
      200,
    )
  })

  const handleRun = async (c: Context<AppEnv>, dryRun: boolean): Promise<Response> => {
    c.header('Cache-Control', 'no-store')
    const parsedBody = await parseOptionalJsonBody(c)
    if (!parsedBody.ok) {
      return parsedBody.response
    }
    const body = parsedBody.body

    if (body.targetUserId !== undefined && typeof body.targetUserId !== 'string') {
      return c.json(
        {
          ok: false,
          error: 'validation_failed',
          message: 'targetUserId must be a string',
          details: ['targetUserId must be a string'],
        },
        400,
      )
    }
    if (!dryRun && body.updateGraphFile !== undefined && typeof body.updateGraphFile !== 'boolean') {
      return c.json(
        {
          ok: false,
          error: 'validation_failed',
          message: 'updateGraphFile must be a boolean',
          details: ['updateGraphFile must be a boolean'],
        },
        400,
      )
    }

    const actorUserId = c.get('effectiveUserId') ?? c.get('userId') ?? 'admin'
    try {
      const result = await executeNotionSync({
        appConfig: config,
        db,
        actorUserId,
        overrideConfig: body.config,
        ...(typeof body.targetUserId === 'string' ? { targetUserId: body.targetUserId } : {}),
        dryRun,
        ...(typeof body.updateGraphFile === 'boolean'
          ? { updateGraphFile: body.updateGraphFile }
          : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
      return c.json(result, 200)
    } catch (err) {
      if (err instanceof NotionSyncConfigError) {
        return c.json(
          {
            ok: false,
            error: err.code,
            message: err.message,
            details: err.details,
          },
          400,
        )
      }
      if (err instanceof NotionUpstreamError) {
        serverLogBuffer.add({
          level: 'warn',
          category: 'admin',
          message: `Notion sync upstream error: ${err.message}`,
          details: { dryRun, upstreamStatus: err.status ?? null },
        })
        return c.json(
          {
            ok: false,
            error: 'notion_upstream_error',
            message: err.message,
          },
          502,
        )
      }
      throw err
    }
  }

  router.post('/preview', (c) => handleRun(c, true))
  router.post('/apply', (c) => handleRun(c, false))

  return router
}

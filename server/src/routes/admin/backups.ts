import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { Hono } from 'hono'
import type { AppEnv } from '../../app.js'
import { resolveBackupDir } from '../../db/backupDir.js'
import type { Db } from '../../db/types.js'
import { serverLogBuffer } from '../../http/logBuffer.js'

function getBackupDir(): string {
  return resolveBackupDir()
}

function formatStamp(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}

const ARCHIVE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const zip = promisify(gzip)
const unzip = promisify(gunzip)

function isArchive(name: string): boolean {
  return name.endsWith('.json.gz') || name.endsWith('.tar.gz')
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function resolveSafeArchivePath(backupDir: string, candidate: string): string | null {
  const baseDir = resolve(backupDir)
  const resolved = resolve(baseDir, candidate.trim())
  if (!isArchive(resolved) || !inside(baseDir, resolved)) return null

  try {
    const entry = lstatSync(resolved, { throwIfNoEntry: false })
    if (!entry) return resolved
    if (!entry.isFile() || !inside(realpathSync(baseDir), realpathSync(resolved))) return null
    return resolved
  } catch {
    return null
  }
}

function readChecksum(path: string): { present: boolean; expected: string | null } {
  let fd: number | undefined
  try {
    fd = openSync(path, ARCHIVE_FLAGS)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 1024) return { present: true, expected: null }
    const content = Buffer.alloc(1024)
    const length = readSync(fd, content, 0, content.length, 0)
    const value = content.toString('utf8', 0, length).trim().split(/\s+/)[0] ?? ''
    return { present: true, expected: /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null }
  } catch (err) {
    return {
      present: (err as NodeJS.ErrnoException).code !== 'ENOENT',
      expected: null,
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function createAdminBackupsRouter(db: Db): Hono<AppEnv> {
  const router = new Hono<AppEnv>()

  router.get('/', (c) => {
    c.header('Cache-Control', 'no-store')
    const dir = getBackupDir()
    if (!existsSync(dir)) {
      return c.json({ ok: true, backupDir: dir, backups: [] }, 200)
    }

    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isFile() && isArchive(item.name))
      .map((item) => item.name)
      .sort()
      .reverse()
      .flatMap((filename) => {
        const fullPath = resolve(dir, filename)
        const st = lstatSync(fullPath, { throwIfNoEntry: false })
        if (!st?.isFile()) return []
        return [{
          filename,
          kind: filename.endsWith('.tar.gz') ? ('physical-tar' as const) : ('logical-json' as const),
          sizeBytes: st.size,
          sha256: readChecksum(`${fullPath}.sha256`).expected,
          createdAt: st.mtime.toISOString(),
        }]
      })

    return c.json({ ok: true, backupDir: dir, backups: entries }, 200)
  })

  router.post('/', async (c) => {
    c.header('Cache-Control', 'no-store')
    const dir = getBackupDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    const {
      dialect,
      settings,
      history,
      progress,
      aiSessions,
      aiMessages,
      aiReviewChecklists,
      users,
    } = await db.tx(async (tx) => {
      const txDialect = db.kind
      if (txDialect === 'pg') {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      }

      const settingsRows = (
        await tx.query('SELECT key, value, updated_by, updated_at FROM site_settings')
      ).rows
      const historyRows = (
        await tx.query(
          'SELECT id, setting_key, previous_value, new_value, updated_by, updated_at FROM site_settings_history ORDER BY id ASC',
        )
      ).rows
      const progressRows = (
        await tx.query(
          'SELECT user_id, lecture_id, group_id, status, completed_at, updated_at, notion_node_id, notion_page_id FROM progress',
        )
      ).rows
      const aiSessionsRows = (
        await tx.query(
          'SELECT id, user_id, lecture_id, group_id, title, is_archived, created_at, updated_at FROM ai_sessions',
        )
      ).rows
      const aiMessagesRows = (
        await tx.query(
          'SELECT id, user_id, session_id, role, content, selected_context, model, prompt_tokens, completion_tokens, created_at FROM ai_messages',
        )
      ).rows
      const aiReviewChecklistsRows = (
        await tx.query(
          'SELECT id, user_id, lecture_id, group_id, topic_title, section_anchor, is_completed, pptx_source, priority, created_at, updated_at FROM ai_review_checklists',
        )
      ).rows
      const usersRows = (
        await tx.query(
          'SELECT id, username, email, display_name, roles, disabled, last_login_at, created_at, updated_at FROM auth_users',
        )
      ).rows

      return {
        dialect: txDialect,
        settings: settingsRows,
        history: historyRows,
        progress: progressRows,
        aiSessions: aiSessionsRows,
        aiMessages: aiMessagesRows,
        aiReviewChecklists: aiReviewChecklistsRows,
        users: usersRows,
      }
    })

    const snapshotPayload = {
      format: 'lecture-api-logical-backup-v1',
      dialect,
      createdAt: new Date().toISOString(),
      tables: {
        site_settings: settings,
        site_settings_history: history,
        progress,
        ai_sessions: aiSessions,
        ai_messages: aiMessages,
        ai_review_checklists: aiReviewChecklists,
        auth_users_public: users,
      },
    }

    const payload = JSON.stringify(snapshotPayload)
    if (Buffer.byteLength(payload) > MAX_ARCHIVE_BYTES) {
      return c.json({ error: 'archive_too_large', message: 'Use the backup CLI for large databases' }, 413)
    }
    const gzBuf = await zip(payload)
    if (gzBuf.length > MAX_ARCHIVE_BYTES) {
      return c.json({ error: 'archive_too_large', message: 'Use the backup CLI for large databases' }, 413)
    }
    const sha256 = createHash('sha256').update(gzBuf).digest('hex')
    const filename = `lecture-api-backup-${formatStamp()}-${randomBytes(6).toString('hex')}.json.gz`
    const archivePath = resolve(dir, filename)
    const tmpPath = `${archivePath}.tmp`
    const checksumPath = `${archivePath}.sha256`
    const tmpChecksum = `${checksumPath}.tmp`
    try {
      writeFileSync(tmpPath, gzBuf, { mode: 0o600, flag: 'wx' })
      writeFileSync(tmpChecksum, `${sha256}  ${filename}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      renameSync(tmpChecksum, checksumPath)
      renameSync(tmpPath, archivePath)
    } catch (err) {
      rmSync(tmpPath, { force: true })
      rmSync(tmpChecksum, { force: true })
      rmSync(checksumPath, { force: true })
      throw err
    }

    serverLogBuffer.add({
      level: 'info',
      category: 'admin',
      message: `Logical backup archive created: ${filename} (${gzBuf.length} bytes)`,
    })

    return c.json(
      {
        ok: true,
        snapshot: {
          filename,
          checksumFilename: `${filename}.sha256`,
          sha256,
          sizeBytes: gzBuf.length,
          tableCounts: {
            site_settings: settings.length,
            site_settings_history: history.length,
            progress: progress.length,
            ai_sessions: aiSessions.length,
            ai_messages: aiMessages.length,
            ai_review_checklists: aiReviewChecklists.length,
            auth_users_public: users.length,
          },
          createdAt: snapshotPayload.createdAt,
        },
      },
      201,
    )
  })

  router.post('/restore', async (c) => {
    c.header('Cache-Control', 'no-store')
    let body: { filename?: string; archivePath?: string; dryRun?: boolean }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_request', message: 'Invalid JSON payload' }, 400)
    }

    const candidate = typeof body?.filename === 'string' && body.filename.trim()
      ? body.filename
      : typeof body?.archivePath === 'string' && body.archivePath.trim()
        ? body.archivePath
        : ''
    if (!candidate) {
      return c.json({ error: 'missing_archive_path', message: 'Archive filename or path is required' }, 400)
    }

    const dir = getBackupDir()
    const resolvedPath = resolveSafeArchivePath(dir, candidate)
    if (!resolvedPath) {
      return c.json({ error: 'forbidden_path', message: 'Archive must reside inside configured BACKUP_DIR' }, 400)
    }

    if (!existsSync(resolvedPath)) {
      return c.json({ error: 'not_found', message: 'Backup archive not found' }, 404)
    }

    const checksum = readChecksum(`${resolvedPath}.sha256`)
    const mismatch = () =>
      c.json({ error: 'checksum_mismatch', message: 'Backup archive checksum verification failed' }, 400)
    if (checksum.present && !checksum.expected) return mismatch()

    const parsedSummary: Record<string, number> = Object.create(null) as Record<string, number>
    const hash = createHash('sha256')
    try {
      const archive = await open(resolvedPath, ARCHIVE_FLAGS)
      try {
        const stat = await archive.stat()
        if (!stat.isFile()) {
          return c.json({ error: 'invalid_archive_format', message: 'Backup must be a regular archive file' }, 400)
        }
        if (stat.size > MAX_ARCHIVE_BYTES) {
          return c.json({ error: 'archive_too_large', message: 'Use the restore CLI for large backups' }, 413)
        }
        // Bound the descriptor read as well as the initial stat, including a file that grows.
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of archive.createReadStream({ autoClose: false })) {
          const data = chunk as Buffer
          bytes += data.length
          if (bytes > MAX_ARCHIVE_BYTES) {
            return c.json({ error: 'archive_too_large', message: 'Use the restore CLI for large backups' }, 413)
          }
          chunks.push(data)
        }
        const raw = Buffer.concat(chunks, bytes)
        hash.update(raw)
        if (checksum.expected && hash.digest('hex') !== checksum.expected) return mismatch()
        const plain = await unzip(raw, { maxOutputLength: MAX_ARCHIVE_BYTES })
        if (resolvedPath.endsWith('.json.gz')) {
          const parsed = JSON.parse(plain.toString('utf8')) as {
            format?: string
            tables?: Record<string, unknown[]>
          } | null
          if (parsed?.format !== 'lecture-api-logical-backup-v1' ||
            !parsed.tables || typeof parsed.tables !== 'object' || Array.isArray(parsed.tables)) {
            return c.json({ error: 'invalid_archive_format', message: 'Unsupported logical backup format' }, 400)
          }
          for (const [k, v] of Object.entries(parsed.tables)) {
            parsedSummary[k] = Array.isArray(v) ? v.length : 0
          }
        }
      } finally {
        await archive.close()
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        return c.json({ error: 'archive_too_large', message: 'Use the restore CLI for large backups' }, 413)
      }
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return c.json({ error: 'not_found', message: 'Backup archive not found' }, 404)
      }
      return c.json({ error: 'corrupt_archive', message: 'Backup archive failed decompression or parsing' }, 400)
    }

    const dryRun = body.dryRun !== false
    serverLogBuffer.add({
      level: 'info',
      category: 'admin',
      message: `Backup restore validation (${dryRun ? 'dry-run' : 'validated'}) for ${basename(resolvedPath)}`,
    })

    return c.json(
      {
        ok: true,
        dryRun,
        filename: basename(resolvedPath),
        verifiedChecksum: checksum.present,
        validationOnly: true,
        tableCounts: parsedSummary,
        message: 'Backup archive verified successfully',
      },
      200,
    )
  })

  return router
}

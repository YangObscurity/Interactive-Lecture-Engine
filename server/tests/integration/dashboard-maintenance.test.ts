import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { verifyPassword } from '../../src/auth/password.js'
import { createSessionRow } from '../../src/auth/sessions.js'
import { loadConfig } from '../../src/config/load.js'
import { createDb } from '../../src/db/index.js'
import { runMigrations } from '../../src/db/migrate.js'
import type { Db, DbClient, DbQueryResult } from '../../src/db/types.js'
import { createManagedUser, updateManagedUser } from '../../src/services/usersService.js'

const config = loadConfig({ DATABASE_URL: 'pglite:memory', AUTH_ADAPTER: 'local', AI_PROVIDER: 'off' })
const password = 'SyntheticFixturePassword123!'
const tempDirs: string[] = []
let db: Db
let sequence = 0

beforeAll(async () => {
  db = createDb('pglite:memory')
  await runMigrations(db)
})

afterAll(async () => {
  await db.close()
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

afterEach(() => vi.unstubAllEnvs())

function instrumentDb(options: {
  afterRead?: (sql: string) => Promise<void>
  failQuery?: RegExp
}): Db {
  async function query<T>(client: DbClient, sql: string, params?: unknown[]): Promise<DbQueryResult<T>> {
    if (options.failQuery?.test(sql)) throw new Error('Synthetic database write failure')
    const result = await client.query<T>(sql, params)
    if (sql.trimStart().startsWith('SELECT')) await options.afterRead?.(sql)
    return result
  }
  return {
    kind: db.kind,
    query: <T>(sql: string, params?: unknown[]) => query<T>(db, sql, params),
    exec: (sql) => db.exec(sql),
    tx: (fn) => db.tx((client) => fn({
      query: <T>(sql: string, params?: unknown[]) => query<T>(client, sql, params),
      exec: (sql) => client.exec(sql),
    })),
    close: async () => {},
  }
}

async function newUser(roles: string[] = ['reader'], initialPassword: string | null = password) {
  return createManagedUser(db, { username: `fixture_user_${++sequence}`, password: initialPassword, roles })
}

async function session(userId: string, authMethod = 'password') {
  return createSessionRow(db, {
    userId, authMethod, rememberMe: false,
    sessionTtlHours: config.sessionTtlHours, rememberMeDays: config.rememberMeDays,
  })
}

function cookie(rawToken: string): string {
  return `${config.authCookieName}=${rawToken}`
}

function login(app: ReturnType<typeof createApp>, username: string) {
  return app.request('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
}

describe('Dashboard credential changes commit consistently', () => {
  it.each(['reset', 'disable'] as const)('does not create a session from a stale credential read after %s', async (change) => {
    const user = await newUser()
    let changed = false
    const app = createApp(config, instrumentDb({
      afterRead: async (sql) => {
        if (!changed && sql.includes('WHERE username = $1 OR email = $1')) {
          changed = true
          await updateManagedUser(db, user.id, change === 'reset'
            ? { password: 'ReplacementFixturePassword123!' }
            : { disabled: true })
        }
      },
    }))
    const response = await login(app, user.username)
    expect(changed).toBe(true)
    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    const rows = await db.query('SELECT id FROM auth_sessions WHERE user_id = $1', [user.id])
    expect(rows.rowCount).toBe(0)
  })

  it('rolls back last-login metadata when session creation fails', async () => {
    const user = await newUser()
    const app = createApp(config, instrumentDb({ failQuery: /INSERT INTO auth_sessions/ }))
    expect((await login(app, user.username)).status).toBe(500)
    const row = await db.query<{ last_login_at: string | null }>('SELECT last_login_at FROM auth_users WHERE id = $1', [user.id])
    expect(row.rows[0]?.last_login_at).toBeNull()
  })

  it('accepts one concurrent password change and revokes the other sessions in the same transaction', async () => {
    const user = await newUser()
    const keep = await session(user.id)
    const other = await session(user.id)
    let reads = 0
    let release!: () => void
    const bothRead = new Promise<void>((resolve) => { release = resolve })
    const app = createApp(config, instrumentDb({
      afterRead: async (sql) => {
        if (sql.includes('SELECT id, password_hash FROM auth_users')) {
          if (++reads === 2) release()
          await bothRead
        }
      },
    }))
    const candidates = ['ReplacementOnePassword123!', 'ReplacementTwoPassword123!']
    const responses = await Promise.all(candidates.map((newPassword) => app.request('/api/me/password', {
      method: 'PUT', headers: { Cookie: cookie(keep.rawToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: password, newPassword }),
    })))
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
    const winner = candidates[responses.findIndex((response) => response.status === 200)]!
    const userRow = await db.query<{ password_hash: string }>('SELECT password_hash FROM auth_users WHERE id = $1', [user.id])
    expect(await verifyPassword(winner, userRow.rows[0]!.password_hash)).toBe(true)
    const active = await db.query<{ id: string }>('SELECT id FROM auth_sessions WHERE user_id = $1', [user.id])
    expect(active.rows.map((row) => row.id)).toEqual([keep.id])
    expect(active.rows.some((row) => row.id === other.id)).toBe(false)
  })

  it('rolls back the new password if session revocation cannot commit', async () => {
    const user = await newUser()
    const current = await session(user.id)
    const app = createApp(config, instrumentDb({ failQuery: /DELETE FROM auth_sessions/ }))
    const response = await app.request('/api/me/password', {
      method: 'PUT', headers: { Cookie: cookie(current.rawToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: password, newPassword: 'ReplacementPassword123!' }),
    })
    expect(response.status).toBe(500)
    const row = await db.query<{ password_hash: string }>('SELECT password_hash FROM auth_users WHERE id = $1', [user.id])
    expect(await verifyPassword(password, row.rows[0]!.password_hash)).toBe(true)
  })

  it('preserves password enrollment for an authenticated passwordless account', async () => {
    const user = await newUser(['reader'], null)
    const current = await session(user.id, 'passkey')
    const app = createApp(config, db)
    const response = await app.request('/api/me/password', {
      method: 'PUT', headers: { Cookie: cookie(current.rawToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword: password }),
    })
    expect(response.status).toBe(200)
    expect((await login(app, user.username)).status).toBe(200)
  })
})

describe('Dashboard backup creation and read-only validation', () => {
  let app: ReturnType<typeof createApp>
  let adminCookie: string
  let dir: string

  beforeAll(async () => {
    const admin = await newUser(['reader', 'admin'])
    adminCookie = cookie((await session(admin.id)).rawToken)
    app = createApp(config, db)
  })

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), 'dashboard-backup-fixture-'))
    tempDirs.push(root)
    dir = join(root, 'archives')
    vi.stubEnv('BACKUP_DIR', dir)
  })

  function request(path: string, body?: Record<string, unknown>) {
    return app.request(`/api/admin/backups${path}`, body === undefined
      ? { headers: { Cookie: adminCookie } }
      : { method: 'POST', headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  }

  function archive(filename = 'fixture.json.gz', payload: unknown = { format: 'lecture-api-logical-backup-v1', tables: { progress: [{ id: 'synthetic-row' }] } }) {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, filename)
    writeFileSync(file, gzipSync(JSON.stringify(payload)))
    return file
  }

  it('creates a private snapshot with a checksum and reports validation-only even when dryRun is false', async () => {
    const created = await request('', {})
    expect(created.status).toBe(201)
    const data = await created.json()
    const file = join(dir, data.snapshot.filename)
    const raw = readFileSync(file)
    expect(createHash('sha256').update(raw).digest('hex')).toBe(data.snapshot.sha256)
    const snapshot = JSON.parse(gunzipSync(raw).toString('utf8'))
    expect(snapshot.format).toBe('lecture-api-logical-backup-v1')
    expect(JSON.stringify(snapshot)).not.toContain('password_hash')
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(`${file}.sha256`).mode & 0o777).toBe(0o600)
    }
    const before = await db.query('SELECT id, password_hash FROM auth_users ORDER BY id')
    const checked = await request('/restore', { filename: data.snapshot.filename, dryRun: false })
    expect(checked.status).toBe(200)
    expect(await checked.json()).toMatchObject({ validationOnly: true, dryRun: false, verifiedChecksum: true })
    expect((await db.query('SELECT id, password_hash FROM auth_users ORDER BY id')).rows).toEqual(before.rows)
  })

  it('lists only regular archive files and ignores directories', async () => {
    archive()
    mkdirSync(join(dir, 'directory.json.gz'))
    const response = await request('')
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.backups.map((entry: { filename: string }) => entry.filename)).toEqual(['fixture.json.gz'])
  })

  it.skipIf(process.platform === 'win32')('ignores symlink archive entries when listing backups', async () => {
    const file = archive()
    symlinkSync(file, join(dir, 'alias.json.gz'))
    const response = await request('')
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.backups.map((entry: { filename: string }) => entry.filename)).toEqual(['fixture.json.gz'])
  })

  it('accepts an ordinary logical archive without a checksum and counts its rows', async () => {
    archive()
    const response = await request('/restore', { filename: 'fixture.json.gz' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ validationOnly: true, verifiedChecksum: false, tableCounts: { progress: 1 } })
  })

  it.each(['wrong-name.txt', 'directory.json.gz'])('rejects the unsupported archive entry %s', async (filename) => {
    const regular = archive()
    if (filename.startsWith('directory')) mkdirSync(join(dir, filename))
    else writeFileSync(join(dir, filename), readFileSync(regular))
    const response = await request('/restore', { filename })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'forbidden_path' })
  })

  it.skipIf(process.platform === 'win32')('rejects the unsupported archive entry alias.json.gz', async () => {
    const regular = archive()
    symlinkSync(regular, join(dir, 'alias.json.gz'))
    const response = await request('/restore', { filename: 'alias.json.gz' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'forbidden_path' })
  })

  it('retains explicit not-found and out-of-root errors', async () => {
    archive()
    expect((await request('/restore', { filename: 'missing.json.gz' })).status).toBe(404)
    const outside = await request('/restore', { filename: '../outside.json.gz' })
    expect(outside.status).toBe(400)
    expect(await outside.json()).toMatchObject({ error: 'forbidden_path' })
  })

  it.each(['malformed', 'mismatch'])('rejects a %s checksum sidecar', async (kind) => {
    archive()
    writeFileSync(`${join(dir, 'fixture.json.gz')}.sha256`, kind === 'malformed' ? 'not-a-checksum' : '0'.repeat(64))
    const response = await request('/restore', { filename: 'fixture.json.gz' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'checksum_mismatch' })
  })

  it.skipIf(process.platform === 'win32')('rejects a symlink checksum sidecar', async () => {
    const file = archive()
    const checksumFile = join(dir, 'ordinary-checksum.txt')
    writeFileSync(checksumFile, createHash('sha256').update(readFileSync(file)).digest('hex'))
    symlinkSync(checksumFile, `${file}.sha256`)
    const response = await request('/restore', { filename: 'fixture.json.gz' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'checksum_mismatch' })
  })

  it('rejects a logical snapshot with an array instead of a table map', async () => {
    archive('fixture.json.gz', { format: 'lecture-api-logical-backup-v1', tables: [] })
    const response = await request('/restore', { filename: 'fixture.json.gz' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_archive_format' })
  })

  it.each(['json.gz', 'tar.gz'])('bounds compressed %s archive size before reading or decompressing it', async (suffix) => {
    const filename = `fixture.${suffix}`
    const file = archive(filename)
    truncateSync(file, 64 * 1024 * 1024 + 1)
    const response = await request('/restore', { filename })
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ error: 'archive_too_large' })
  })

  it('checks physical gzip integrity without claiming a database restore', async () => {
    archive('fixture.tar.gz', 'synthetic physical transport fixture')
    const response = await request('/restore', { filename: 'fixture.tar.gz', dryRun: false })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ validationOnly: true, tableCounts: {}, dryRun: false })
  })

  it('reports corrupt gzip bytes as a validation failure', async () => {
    const file = archive()
    writeFileSync(file, 'not a gzip file')
    const response = await request('/restore', { filename: 'fixture.json.gz' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'corrupt_archive' })
  })
})

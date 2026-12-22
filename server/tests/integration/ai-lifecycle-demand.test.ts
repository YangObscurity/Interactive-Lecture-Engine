import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import type { AppConfig } from '../../src/config/schema.js'
import { createDb } from '../../src/db/index.js'
import { runMigrations } from '../../src/db/migrate.js'
import type { Db } from '../../src/db/types.js'
import { DifyFrameScanner } from '../../src/routes/ai/sse.js'

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    authRoleMap: { admins: ['admin'] },
    logoutUrl: null,
    dbAutoMigrate: false,
    notionHealthUrl: null,
    notionToken: null,
    notionGraphFile: null,
    notionApiBase: 'https://api.notion.com',
    notionApiVersion: '2022-06-28',
    allowNonLoopback: false,
    logLevel: 'info',
    aiProvider: 'dify',
    aiShareSiteContent: false,
    difyFinalMessageMode: 'delta',
    difyApiBase: 'http://127.0.0.1:1',
    difyApiKey: 'dify-key',
    openaiApiBase: 'http://127.0.0.1:1',
    openaiApiKey: 'openai-key',
    openaiModel: 'gpt-4o-mini',
    aiUpstreamTimeoutMs: 5000,
    aiUploadMaxBytes: 1024 * 1024,
    aiAllowAnonymous: false,
    aiRatePerMinute: 600,
    aiMaxConcurrent: 20,
    aiDailyLimit: 100000,
    writeRatePerMinute: 6000,
    aiQueryMaxBytes: 8192,
    aiInputsMaxBytes: 32768,
    aiStreamMaxMs: 300000,
    aiAccessLog: false,
    aiPromptsFile: fileURLToPath(new URL('../fixtures/companion-v1.json', import.meta.url)),
    siteDistDir: null,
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

const difyDelta = 'data: {"event":"agent_message","conversation_id":"c1","answer":"partial"}\r\n\r\n'
const difyDone = 'data: {"event":"message_end","conversation_id":"c1"}\r\n\r\n'
const openaiDelta = 'data: {"id":"cmpl","choices":[{"index":null,"delta":{"content":"partial"}}]}\n\n'
const openaiDone = 'data: {"id":"cmpl","choices":[{"index":"invalid","delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
const utf8 = new TextEncoder()

describe('Dify workflow evidence without workflow_started', () => {
  const message = { event: 'message', answer: 'synthetic answer' }
  const messageEnd = { event: 'message_end' }
  const workflowEnd = { event: 'workflow_finished', data: { status: 'succeeded' } }
  const wire = (...frames: object[]) => frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
  const nodeCases = [
    { label: 'started', event: 'node_started', status: 'running' },
    { label: 'succeeded', event: 'node_finished', status: 'succeeded' },
    { label: 'failed', event: 'node_finished', status: 'failed' },
  ].flatMap(node => [false, true].map(afterMessageEnd => ({ ...node, afterMessageEnd })))

  it.each(nodeCases)('keeps $label node evidence incomplete (after message_end: $afterMessageEnd)', ({ event, status, afterMessageEnd }) => {
    const scanner = new DifyFrameScanner('advanced-chat')
    const node = { event, workflow_run_id: 'synthetic-workflow', data: { status } }
    const frames = afterMessageEnd ? [message, messageEnd, node] : [message, node, messageEnd]
    const input = wire(...frames)
    expect(new TextDecoder().decode(Buffer.concat(scanner.feed(utf8.encode(input))))).toBe(input)
    expect(scanner.finish()).toBe(false)
    expect(scanner.sawErrorEvent).toBe(false)
  })

  it.each(['message-first', 'workflow-first'])('allows a handled node failure with both successful terminals (%s)', order => {
    const scanner = new DifyFrameScanner('advanced-chat')
    const node = { event: 'node_finished', workflow_run_id: 'synthetic-workflow', data: { status: 'failed' } }
    const frames = order === 'message-first'
      ? [message, messageEnd, node, workflowEnd]
      : [message, node, workflowEnd, messageEnd]
    scanner.feed(utf8.encode(wire(...frames)))
    expect(scanner.completed).toBe(true)
    expect(scanner.finish()).toBe(true)
    expect(scanner.sawErrorEvent).toBe(false)
  })

  it.each(['message', 'message_end', 'custom_answer'])('observes workflow identity on %s without dropping the frame', event => {
    const scanner = new DifyFrameScanner('advanced-chat')
    const evidence = { event, workflow_run_id: 'synthetic-workflow', answer: 'synthetic answer' }
    const input = wire(evidence, ...(event === 'message_end' ? [] : [messageEnd]))
    expect(new TextDecoder().decode(Buffer.concat(scanner.feed(utf8.encode(input))))).toBe(input)
    expect(scanner.finish()).toBe(false)
    scanner.feed(utf8.encode(wire(workflowEnd)))
    expect(scanner.completed).toBe(true)
  })

  it.each(['node_started', 'node_finished'])('recognizes the explicit %s event even if its run ID is absent', event => {
    const scanner = new DifyFrameScanner('advanced-chat')
    scanner.feed(utf8.encode(wire(message, messageEnd, { event, data: { status: 'succeeded' } })))
    expect(scanner.finish()).toBe(false)
  })

  it.each([undefined, '', '  '])('keeps a direct reply valid without a nonempty workflow identity (%j)', workflowRunId => {
    const scanner = new DifyFrameScanner('advanced-chat')
    scanner.feed(utf8.encode(wire({ ...message, workflow_run_id: workflowRunId }, messageEnd)))
    expect(scanner.completed).toBe(false)
    expect(scanner.finish()).toBe(true)
  })
})

describe('independent AI lifecycle under downstream demand', () => {
  let db: Db
  beforeAll(async () => {
    db = createDb('pglite:memory')
    await runMigrations(db)
  })
  afterAll(async () => db.close())
  afterEach(() => vi.restoreAllMocks())

  const post = (app: ReturnType<typeof createApp>, signal?: AbortSignal) =>
    app.request('/api/ai/chat', {
      method: 'POST',
      headers: { 'Remote-User': 'reviewer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'test' }),
      signal,
    })

  function upstream(chunks: string[], options: { hold?: boolean; count?: () => void; cancelled?: () => void } = {}) {
    let pos = 0
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        options.count?.()
        const chunk = chunks[pos++]
        if (chunk === undefined) {
          if (options.hold) return new Promise<void>(() => {})
          controller.close()
        } else {
          controller.enqueue(utf8.encode(chunk))
        }
      },
      cancel() {
        options.cancelled?.()
      },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
  }

  it.each(['dify', 'openai'] as const)('bounds provider pulls for slow downstream and handles body.cancel for %s', async aiProvider => {
    const [delta, done] = aiProvider === 'dify' ? [difyDelta, difyDone] : [openaiDelta, openaiDone]
    let pulls = 0
    let cancels = 0
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(upstream(Array.from({ length: 256 }, () => delta), { count: () => pulls++, cancelled: () => cancels++ }))
      .mockResolvedValueOnce(upstream([delta, done]))
    const app = createApp(makeConfig({ aiProvider, aiMaxConcurrent: 1 }), db)
    const response = await post(app)
    expect(response.status).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(pulls).toBeLessThan(30)
    await response.body?.cancel()
    const next = await post(app)
    expect(next.status).toBe(200)
    expect(await next.text()).toContain('message_end')
    expect(cancels).toBe(1)
  })

  it.each(['dify', 'openai'] as const)('blocks an upstream redirect without following it for %s', async aiProvider => {
    const provider = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('redirect blocked'))
    const app = createApp(makeConfig({ aiProvider }), db)
    expect((await post(app)).status).toBe(502)
    expect(provider).toHaveBeenCalledTimes(1)
    expect(provider.mock.calls[0]?.[1]?.redirect).toBe('error')
  })

  it('does not accept an SSE message_end whose blank frame separator was cut off', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream([difyDelta, difyDone.slice(0, -2)]))
    const app = createApp(makeConfig(), db)
    const response = await post(app)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('event: error')
    const health = await app.request('/api/health')
    expect(await health.json()).toMatchObject({ checks: { ai: 'degraded' } })
  })

  it('does not append a timeout after a complete Dify Agent terminal while the transport stays open', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(upstream([difyDelta, difyDone], { hold: true }))
    const app = createApp(makeConfig({ aiStreamMaxMs: 60, aiUpstreamTimeoutMs: 40 }), db)
    const response = await post(app)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('message_end')
    expect(text).not.toContain('event: error')
  })

  it('releases a known Chatbot terminal without waiting for transport EOF', async () => {
    let cancels = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => String(input).endsWith('/info')
      ? Response.json({ mode: 'chat' })
      : upstream([difyDelta.replace('agent_message', 'message'), difyDone], { hold: true, cancelled: () => cancels++ }))
    const app = createApp(makeConfig({ difyFinalMessageMode: 'auto', aiStreamMaxMs: 100 }), db)
    const response = await post(app)
    const text = await response.text()
    expect(text).toContain('message_end')
    expect(text).not.toContain('event: error')
    expect(cancels).toBe(1)
  })

  it('releases a Dify slot when the request is cancelled before the first upstream byte', async () => {
    let cancelCount = 0
    const provider = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(upstream([], { hold: true, cancelled: () => cancelCount++ }))
      .mockResolvedValueOnce(upstream([difyDelta, difyDone]))
    const app = createApp(makeConfig({ aiMaxConcurrent: 1 }), db)
    const ctrl = new AbortController()
    const first = post(app, ctrl.signal)
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1))
    ctrl.abort()
    expect((await first).status).toBe(499)
    expect(cancelCount).toBe(1)
    const next = await post(app)
    expect(next.status).toBe(200)
    expect(await next.text()).toContain('message_end')
  })

  it.each(['dify', 'openai'] as const)('expires a slow unconsumed %s response and releases its slot', async aiProvider => {
    const [delta, done] = aiProvider === 'dify' ? [difyDelta, difyDone] : [openaiDelta, openaiDone]
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(upstream([delta], { hold: true }))
      .mockResolvedValueOnce(upstream([delta, done]))
    const app = createApp(makeConfig({ aiProvider, aiMaxConcurrent: 1, aiStreamMaxMs: 70 }), db)
    const first = await post(app)
    await new Promise(resolve => setTimeout(resolve, 100))
    const next = await post(app)
    expect(next.status).toBe(200)
    expect(await next.text()).toContain('message_end')
    const text = await first.text()
    expect(text.match(/event: error/g)).toHaveLength(1)
    expect(text).not.toContain('message_end')
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSseParser } from '../../docs/.vitepress/theme/components/ai/sseParser'
import { createSessionStore, type SessionRepoLike } from '../../docs/.vitepress/theme/components/ai/sessionStore'
import { useDifyChat, type SendMessageOutcome } from '../../docs/.vitepress/theme/components/ai/useDifyChat'

const encoder = new TextEncoder()
const message = { event: 'message', answer: 'synthetic draft' }
const messageEnd = { event: 'message_end', metadata: { usage: { prompt_tokens: 8, completion_tokens: 13, total_tokens: 21 } } }
const workflowStart = { event: 'workflow_started', workflow_run_id: 'synthetic-workflow' }
const workflowEnd = (status: string) => ({ event: 'workflow_finished', workflow_run_id: 'synthetic-workflow', data: { status } })
const wire = (...frames: Array<object | string>) => frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('')
const stopAfterTest: Array<() => void> = []

afterEach(() => {
  for (const stop of stopAfterTest.splice(0)) stop()
  vi.restoreAllMocks()
})

function chatFor(body: ReadableStream<Uint8Array>) {
  const onFinish = vi.fn()
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
  const chat = useDifyChat({ adapter: 'proxy', canShareSiteContent: () => false, fallbackToMock: false, fetchFn, onFinish })
  stopAfterTest.push(chat.stopStreaming)
  return { chat, onFinish }
}

async function assertNotPersisted(outcome: SendMessageOutcome | null) {
  expect(outcome).not.toBeNull()
  const repo: SessionRepoLike = {
    getSessions: vi.fn(async () => []),
    createSession: vi.fn<SessionRepoLike['createSession']>().mockRejectedValue(new Error('must not create a failed turn')),
    updateSessionTitle: vi.fn(async () => true),
    getMessages: vi.fn(async () => []),
    appendMessage: vi.fn<SessionRepoLike['appendMessage']>().mockRejectedValue(new Error('must not append a failed turn')),
    clearSessions: vi.fn(async () => true),
  }
  const store = createSessionStore(repo, { purgeOnFirstLoad: false, registerPool: false, subscribeSession: () => () => {} })
  await store.loadForLecture('synthetic-lecture')
  const snapshot = store.beginTurn('synthetic-lecture', 'synthetic-group', 'Synthetic title')
  const result = await store.commitTurn({ snapshot, sessionTitle: 'Synthetic title',
    userMessage: outcome!.userMessage, assistantMessage: outcome!.assistantMessage })
  expect(result).toEqual({ saved: false, reason: 'incomplete' })
  expect(repo.createSession).not.toHaveBeenCalled()
  expect(repo.appendMessage).not.toHaveBeenCalled()
}

describe('AI turn lifecycle and persistence', () => {
  it.each([
    { label: 'partial message', frames: [message] },
    { label: 'complete message_end', frames: [message, messageEnd] },
    { label: 'pending workflow', frames: [workflowStart, message, messageEnd] },
    { label: 'complete workflow frames before transport EOF', frames: [workflowStart, message, messageEnd, workflowEnd('succeeded')] },
  ])('cancels a held reader after $label without completing or persisting', async ({ frames }) => {
    const cancelled = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(wire(...frames))) },
      cancel: cancelled,
    })
    const { chat, onFinish } = chatFor(body)
    const pending = chat.sendMessage('synthetic question')
    await vi.waitFor(() => expect(chat.messages.value[1]?.content).toBe('synthetic draft'))
    chat.stopStreaming()
    const outcome = await pending
    expect(outcome).toMatchObject({ ok: false, isError: true, isIncomplete: true,
      assistantMessage: { isStreaming: false, isError: true, isIncomplete: true } })
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(onFinish).not.toHaveBeenCalled()
    expect(chat.isStreaming.value).toBe(false)
    await assertNotPersisted(outcome)
  }, 2500)

  it.each(['failed', 'stopped'])('never completes or persists a later workflow %s without workflow_started', async status => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(wire(message, messageEnd, workflowEnd(status))))
        controller.close()
      },
    })
    const { chat, onFinish } = chatFor(body)
    const outcome = await chat.sendMessage('synthetic question')
    expect(outcome).toMatchObject({ ok: false, isIncomplete: true })
    expect(onFinish).not.toHaveBeenCalled()
    await assertNotPersisted(outcome)
  })

  it('does not finalize before a read error that follows message_end', async () => {
    let reads = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (reads++ === 0) controller.enqueue(encoder.encode(wire(message, messageEnd)))
        else controller.error(new Error('synthetic transport interruption'))
      },
    }, { highWaterMark: 0 })
    const { chat, onFinish } = chatFor(body)
    const outcome = await chat.sendMessage('synthetic question')
    expect(outcome).toMatchObject({ ok: false, isIncomplete: true })
    expect(onFinish).not.toHaveBeenCalled()
    await assertNotPersisted(outcome)
  })

  it('keeps a replacement request active while the cancelled earlier request unwinds', async () => {
    let secondController: ReadableStreamDefaultController<Uint8Array> | undefined
    const cancelled = vi.fn()
    const firstBody = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(wire({ event: 'message', answer: 'first draft' }))) },
      cancel: cancelled,
    })
    const secondBody = new ReadableStream<Uint8Array>({
      start(controller) {
        secondController = controller
        controller.enqueue(encoder.encode(wire({ event: 'message', answer: 'second draft' })))
      },
    })
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(firstBody))
      .mockResolvedValueOnce(new Response(secondBody))
    const onFinish = vi.fn()
    const chat = useDifyChat({ adapter: 'proxy', canShareSiteContent: () => false, fallbackToMock: false, fetchFn, onFinish })
    stopAfterTest.push(chat.stopStreaming)
    const first = chat.sendMessage('first question')
    await vi.waitFor(() => expect(chat.messages.value[1]?.content).toBe('first draft'))
    const second = chat.sendMessage('second question')
    await vi.waitFor(() => expect(chat.messages.value[3]?.content).toBe('second draft'))
    expect(await first).toMatchObject({ ok: false, isIncomplete: true })
    expect(chat.isStreaming.value).toBe(true)
    secondController!.enqueue(encoder.encode(wire(messageEnd)))
    secondController!.close()
    expect(await second).toMatchObject({ ok: true, assistantMessage: { content: 'second draft' } })
    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(cancelled).toHaveBeenCalledTimes(1)
  }, 2500)
})

describe('SSE complete frame and workflow contract', () => {
  const nodeCases = [
    { label: 'started', event: 'node_started', status: 'running' },
    { label: 'succeeded', event: 'node_finished', status: 'succeeded' },
    { label: 'failed', event: 'node_finished', status: 'failed' },
  ].flatMap(node => [false, true].map(afterMessageEnd => ({ ...node, afterMessageEnd })))

  it.each(nodeCases)('keeps raw $label node evidence incomplete (after message_end: $afterMessageEnd)', ({ event, status, afterMessageEnd }) => {
    const parser = createSseParser()
    const node = { event, workflow_run_id: 'synthetic-workflow', data: { status } }
    const frames = afterMessageEnd ? [message, messageEnd, node] : [message, node, messageEnd]
    const events = parser.feed(wire(...frames))
    parser.flush()
    expect(events.filter(event => event.type === 'delta')).toEqual([expect.objectContaining({ text: 'synthetic draft' })])
    expect(parser.sawDone()).toBe(false)
    expect(parser.sawError()).toBe(false)
  })

  it.each(['message-first', 'workflow-first'])('allows raw handled node failure with both successful terminals (%s)', order => {
    const parser = createSseParser()
    const node = { event: 'node_finished', workflow_run_id: 'synthetic-workflow', data: { status: 'failed' } }
    const frames = order === 'message-first'
      ? [message, messageEnd, node, workflowEnd('succeeded')]
      : [message, node, workflowEnd('succeeded'), messageEnd]
    const events = parser.feed(wire(...frames))
    parser.flush()
    expect(events.at(-1)?.type).toBe('done')
    expect(parser.sawDone()).toBe(true)
    expect(parser.sawError()).toBe(false)
  })

  it.each(['message', 'message_end', 'custom_answer'])('observes a run ID on raw %s without consuming its answer or message terminal', event => {
    const parser = createSseParser()
    const evidence = { event, workflow_run_id: 'synthetic-workflow', answer: 'synthetic answer' }
    const events = parser.feed(wire(evidence, ...(event === 'message_end' ? [] : [messageEnd])))
    expect(events.filter(event => event.type === 'delta' || event.type === 'replace')).toEqual([
      expect.objectContaining({ text: 'synthetic answer', type: event === 'message_end' ? 'replace' : 'delta' }),
    ])
    expect(parser.sawDone()).toBe(false)
    expect(parser.feed(wire(workflowEnd('succeeded')))).toEqual([expect.objectContaining({ type: 'done' })])
    parser.flush()
    expect(parser.sawDone()).toBe(true)
  })

  it.each(['node_started', 'node_finished'])('recognizes raw %s even without a workflow ID', event => {
    const parser = createSseParser()
    parser.feed(wire(message, messageEnd, { event, data: { status: 'succeeded' } }))
    parser.flush()
    expect(parser.sawDone()).toBe(false)
  })

  it.each([undefined, '', '  '])('keeps a raw direct reply valid without a nonempty run ID (%j)', workflowRunId => {
    const parser = createSseParser()
    parser.feed(wire({ ...message, workflow_run_id: workflowRunId }, messageEnd))
    parser.flush()
    expect(parser.sawDone()).toBe(true)
  })

  it.each(['\n', '\r\n', '\r'])('accepts a complete stream with %j separators across single-character chunks', separator => {
    const parser = createSseParser()
    const events = []
    for (const char of wire(workflowStart, message, messageEnd, workflowEnd('succeeded')).replace(/\n/g, separator)) {
      events.push(...parser.feed(char))
    }
    expect(parser.flush()).toEqual([])
    expect(events.filter(event => event.type === 'done')).toHaveLength(1)
    expect(parser.sawDone()).toBe(true)
  })

  it.each([messageEnd, '[DONE]'])('rejects a valid JSON/sentinel terminal without its blank delimiter (%j)', terminal => {
    const parser = createSseParser()
    parser.feed(wire(message))
    parser.feed(`data: ${typeof terminal === 'string' ? terminal : JSON.stringify(terminal)}\n`)
    expect(parser.flush()).toEqual([])
    expect(parser.sawDone()).toBe(false)
  })

  it('invalidates a message-level completion if the following workflow frame is cut off', () => {
    const parser = createSseParser()
    parser.feed(wire(message, messageEnd))
    parser.feed(`data: ${JSON.stringify(workflowEnd('failed'))}\n`)
    parser.flush()
    expect(parser.sawDone()).toBe(false)
  })

  it('keeps a paused workflow incomplete even without workflow_started', () => {
    const parser = createSseParser()
    parser.feed(wire(message, messageEnd, { event: 'workflow_paused' }))
    parser.flush()
    expect(parser.sawDone()).toBe(false)
  })

  it('requires a successful workflow terminal and a message terminal in either order', () => {
    for (const terminals of [[messageEnd, workflowEnd('succeeded')], [workflowEnd('succeeded'), messageEnd]]) {
      const parser = createSseParser()
      parser.feed(wire(workflowStart, message, terminals[0]!))
      expect(parser.sawDone()).toBe(false)
      expect(parser.feed(wire(terminals[1]!)).filter(event => event.type === 'done')).toHaveLength(1)
      expect(parser.sawDone()).toBe(true)
      expect(parser.feed(wire(messageEnd)).filter(event => event.type === 'done')).toHaveLength(0)
    }
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { useDifyChat } from '../../docs/.vitepress/theme/components/ai/useDifyChat'

const heading = '### 直觉层面：把“不被清零的记忆块”想象成“保鲜盒”\n\n'
const ending = '祝你在调试保留变量时顺利！'
const answer = heading + ending
const ids = { conversation_id: 'conversation-1', message_id: 'message-1' }
const done = {
  event: 'message_end',
  ...ids,
  metadata: { usage: { prompt_tokens: 11, completion_tokens: 24, total_tokens: 35 } },
}

function sse(...frames: Array<string | object>): string {
  return frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\r\n\r\n`).join('')
}

function proxyChat(wire: string, finalMessageIsSnapshot = false) {
  const bytes = new TextEncoder().encode(wire)
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
    new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 7) {
          controller.enqueue(bytes.subarray(offset, offset + 7))
        }
        controller.close()
      },
    }),
    {
      headers: {
        'Content-Type': 'text/event-stream',
        ...(finalMessageIsSnapshot ? { 'X-Lecture-Dify-Final-Message': 'snapshot' } : {}),
      },
    },
  ))
  const liveContent: string[] = []
  const onFinish = vi.fn()
  const chat = useDifyChat({
    adapter: 'proxy',
    canShareSiteContent: () => false, // The test proxy explicitly supports query-only requests.
    fallbackToMock: false,
    fetchFn,
    onMessage: message => liveContent.push(message.content),
    onFinish,
  })
  return { chat, fetchFn, liveContent, onFinish }
}

describe('AI companion proxy chat streams', () => {
  it('keeps one assistant answer when a Dify Agent closes with a full message', async () => {
    const { chat, fetchFn, liveContent, onFinish } = proxyChat(sse(
      { event: 'agent_message', ...ids, answer: heading },
      { event: 'agent_message', ...ids, answer: ending },
      { event: 'agent_thought', ...ids, thought: 'checking' },
      { event: 'message', ...ids, answer: `${answer}\n` },
      done,
    ), true)

    const result = await chat.sendMessage('__NOINIT_ATTR？')

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(chat.messages.value.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(liveContent).toEqual([heading, answer, `${answer}\n`])
    expect(result).toMatchObject({
      ok: true,
      conversationId: ids.conversation_id,
      assistantMessage: { content: `${answer}\n`, isStreaming: false },
    })
    expect(onFinish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: `${answer}\n` }),
      { promptTokens: 11, completionTokens: 24, totalTokens: 35 },
    )
  })

  it('uses the documented Agent final answer even if it differs from the streamed draft', async () => {
    const { chat } = proxyChat(sse(
      { event: 'agent_message', ...ids, answer: 'draft' },
      { event: 'message', ...ids, answer: 'rewritten answer' },
      done,
    ), true)

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: 'rewritten answer' },
    })
  })

  it('preserves even identical mixed deltas on an untagged stream', async () => {
    const { chat } = proxyChat(sse(
      { event: 'agent_message', ...ids, answer: 'repeat' },
      { event: 'message', ...ids, answer: 'repeat' },
      done,
    ))

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: 'repeatrepeat' },
    })
  })

  it('preserves ordinary fallback deltas when a tagged Agent answers without agent deltas', async () => {
    const { chat } = proxyChat(sse(
      { event: 'message', ...ids, answer: 'first' },
      { event: 'message', ...ids, answer: ' second' },
      done,
    ), true)

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: 'first second' },
    })
  })

  it('requires the closing message and message_end to identify the same reply', async () => {
    const { chat } = proxyChat(sse(
      { event: 'agent_message', ...ids, answer: 'first ' },
      { event: 'message', ...ids, answer: 'second' },
      { ...done, message_id: 'another-message' },
    ), true)

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: 'first second' },
    })
  })

  it('keeps the streamed draft incomplete if an Agent final candidate never receives message_end', async () => {
    const { chat, onFinish } = proxyChat(sse(
      { event: 'agent_message', ...ids, answer: 'draft' },
      { event: 'message', ...ids, answer: 'unconfirmed' },
    ), true)

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: false,
      isIncomplete: true,
      assistantMessage: { content: 'draft' },
    })
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('requires the SSE blank separator to confirm an Agent final candidate', async () => {
    const wire = sse(
      { event: 'agent_message', ...ids, answer: 'streamed draft' },
      { event: 'message', ...ids, answer: 'unconfirmed' },
    ) + `data: ${JSON.stringify(done)}\r\n`
    const { chat, onFinish } = proxyChat(wire, true)

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: false,
      isIncomplete: true,
      assistantMessage: { content: 'streamed draft' },
    })
    expect(onFinish).not.toHaveBeenCalled()
  })

  it.each(['message_replace', 'message_end'])('uses a %s answer as a replacement', async (event) => {
    const replacement = '替换后的答复'
    const { chat } = proxyChat(sse(
      { event: 'message', ...ids, answer },
      ...(event === 'message_end'
        ? [{ ...done, answer: replacement }]
        : [{ event, ...ids, answer: replacement }, done]),
    ))

    const result = await chat.sendMessage('test')

    expect(result).toMatchObject({ ok: true, assistantMessage: { content: replacement } })
  })

  it('accepts the full answer even when it only arrives with message_end', async () => {
    const { chat } = proxyChat(sse({ ...done, answer }))

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: answer },
    })
  })

  it.each(['message', 'agent_message', 'openai'])('keeps repeated %s deltas verbatim', async (event) => {
    const chunk = event === 'openai'
      ? { choices: [{ delta: { content: ending } }] }
      : { event, ...ids, answer: ending }
    const { chat } = proxyChat(sse(chunk, chunk, event === 'openai' ? '[DONE]' : done))

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: ending + ending },
    })
  })

  it('keeps repeated mixed deltas after an ordinary message has started the answer', async () => {
    const { chat } = proxyChat(sse(
      { event: 'message', ...ids, answer: 'intro' },
      { event: 'agent_message', ...ids, answer: 'chunk' },
      { event: 'message', ...ids, answer: 'chunk' },
      done,
    ))

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: 'introchunkchunk' },
    })
  })

  it('keeps the ordinary short message at the end of the existing mixed Dify fixture', async () => {
    const fixture = readFileSync(new URL('../fixtures/api/ai/chat.sse', import.meta.url), 'utf8')
      .replaceAll('{{conversation_id}}', ids.conversation_id)
      .replaceAll('{{message_id}}', ids.message_id)
      .replaceAll('{{query}}', 'test')
    const { chat } = proxyChat(fixture)

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: true,
      assistantMessage: { content: expect.stringContaining('```\n\n回答结束。') },
    })
  })

  it('keeps partial content incomplete when the connection ends without a terminal event', async () => {
    const { chat, onFinish } = proxyChat(sse({ event: 'message', ...ids, answer: heading }))

    expect(await chat.sendMessage('test')).toMatchObject({
      ok: false,
      isIncomplete: true,
      assistantMessage: { content: heading, isStreaming: false },
    })
    expect(onFinish).not.toHaveBeenCalled()
  })
})

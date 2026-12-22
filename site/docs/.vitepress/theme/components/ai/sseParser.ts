/**
 * sseParser.ts — Streaming Server-Sent Events parser for both Dify proxy and OpenAI-compatible streams.
 * Pure, chunk-boundary safe (handles CRLF/LF and arbitrary splits), SSR safe.
 */

export interface SseUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export type ParsedSseEvent =
  | {
      type: 'thought'
      thought: string
      tool?: string
      toolInput?: string
      observation?: string
      conversationId?: string
      messageId?: string
    }
  | {
      type: 'tool_call'
      name: string
      state: 'start' | 'end'
      ok?: boolean
      ms?: number
    }
  | {
      type: 'tool_call_delta'
      index: number
      id?: string
      callType?: string
      name?: string
      argumentsChunk?: string
    }
  | {
      type: 'finish_reason'
      reason: string
    }
  | {
      type: 'delta' | 'replace'
      text: string
      conversationId?: string
      messageId?: string
    }
  | {
      type: 'done'
      conversationId?: string
      messageId?: string
      usage?: SseUsage
    }
  | {
      type: 'error'
      message: string
      code?: string
      status?: number
    }

interface RawSseToolCallDelta {
  index?: number
  id?: string
  type?: string
  function?: {
    name?: string
    arguments?: string
  }
}

interface RawSsePayload {
  event?: string
  name?: string
  state?: string
  ok?: boolean
  ms?: number
  conversation_id?: string
  message_id?: string
  task_id?: string
  workflow_run_id?: string
  answer?: string
  thought?: string
  tool?: string
  tool_input?: string
  observation?: string
  message?: string
  code?: string
  status?: number
  metadata?: {
    usage?: SseUsage
  }
  data?: {
    status?: string
  }
  choices?: Array<{
    delta?: {
      content?: string
      reasoning_content?: string
      tool_calls?: RawSseToolCallDelta[]
    }
    finish_reason?: string | null
  }>
  usage?: SseUsage
  error?:
    | string
    | {
        message?: string
        code?: string
        status?: number
      }
}

export interface SseParser {
  feed(chunk: string): ParsedSseEvent[]
  flush(): ParsedSseEvent[]
  sawDone(): boolean
  sawError(): boolean
}

function isSameDifyMessage(before: RawSsePayload, after: RawSsePayload): boolean {
  return (['task_id', 'conversation_id', 'message_id'] as const).every((field) => {
    const first = before[field]
    const second = after[field]
    return !first || !second || first === second
  })
}

function difyText(payload: RawSsePayload, type: 'delta' | 'replace', text: string): ParsedSseEvent {
  return { type, text, conversationId: payload.conversation_id, messageId: payload.message_id }
}

export function createSseParser(agentFinalMessageIsSnapshot = false): SseParser {
  let lineBuffer = ''
  let skipLeadingLf = false
  let eventName = ''
  let dataLines: string[] = []
  let lastAgentDelta: RawSsePayload | undefined
  let pendingAgentFinal: (RawSsePayload & { answer: string }) | undefined
  let openAiUsage: SseUsage | undefined
  let doneEmitted = false
  let errorSeen = false
  let workflowSeen = false
  let workflowSucceeded = false
  let messageEnd: RawSsePayload | undefined

  function completeDifyMessage(): ParsedSseEvent[] {
    if (!messageEnd || errorSeen || doneEmitted || (workflowSeen && !workflowSucceeded)) return []
    doneEmitted = true
    return [{
      type: 'done',
      conversationId: messageEnd.conversation_id,
      messageId: messageEnd.message_id,
      usage: messageEnd.metadata?.usage ?? openAiUsage,
    }]
  }

  function resetFrame(): void {
    eventName = ''
    dataLines = []
  }

  function dispatchFrame(): ParsedSseEvent[] {
    if (dataLines.length === 0 && !eventName) {
      return []
    }

    const payloadRaw = dataLines.join('\n').trim()
    const currentEvent = eventName.trim()
    resetFrame()

    if (!payloadRaw) {
      if (currentEvent === 'ping') return []
      return []
    }

    if (payloadRaw === '[DONE]') {
      if (workflowSeen || doneEmitted || errorSeen) return []
      doneEmitted = true
      return [{ type: 'done', usage: openAiUsage }]
    }

    let parsed: RawSsePayload
    try {
      parsed = JSON.parse(payloadRaw) as RawSsePayload
    } catch {
      return []
    }

    if (!parsed || typeof parsed !== 'object') {
      return []
    }

    const ev = (typeof parsed.event === 'string' ? parsed.event : currentEvent).trim()

    if (parsed.usage && typeof parsed.usage === 'object') {
      openAiUsage = parsed.usage
    }

    // Upstream error (Dify event: error or OpenAI {"error": ...})
    if (ev === 'error' || parsed.error) {
      errorSeen = true
      doneEmitted = false
      const errObj = typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : null
      const msg =
        (errObj?.message) ||
        (typeof parsed.error === 'string' ? parsed.error : undefined) ||
        parsed.message ||
        'SSE stream error'
      return [{
        type: 'error',
        message: msg,
        code: errObj?.code || parsed.code,
        status: errObj?.status || parsed.status,
      }]
    }

    // Chatflow may finish its message before the workflow fails or stops. Neither order of
    // successful workflow_finished/message_end is privileged; both complete frames are needed.
    // Missing workflow_started is not evidence of a direct reply. Observe identity without
    // consuming the frame: message, message_end and custom answers still need normal dispatch.
    if (ev === 'node_started' || ev === 'node_finished' ||
        (typeof parsed.workflow_run_id === 'string' && parsed.workflow_run_id.trim() !== '')) {
      workflowSeen = true
      if (!workflowSucceeded) doneEmitted = false
    }
    if (ev === 'workflow_started' || ev === 'workflow_paused') {
      workflowSeen = true
      doneEmitted = false
      return []
    }
    if (ev === 'workflow_finished') {
      workflowSeen = true
      if (parsed.data?.status !== 'succeeded') {
        errorSeen = true
        doneEmitted = false
        return [{ type: 'error', code: 'upstream_error', message: 'The AI workflow did not finish successfully.' }]
      }
      workflowSucceeded = true
      return completeDifyMessage()
    }

    // Native tool_call progress event emitted by lecture-api (WP-K2)
    if (ev === 'tool_call' && typeof parsed.name === 'string' && parsed.name.trim()) {
      return [{
        type: 'tool_call',
        name: parsed.name.trim(),
        state: parsed.state === 'end' ? 'end' : 'start',
        ...(typeof parsed.ok === 'boolean' ? { ok: parsed.ok } : {}),
        ...(typeof parsed.ms === 'number' ? { ms: parsed.ms } : {}),
      }]
    }

    // Dify thought frame
    if (ev === 'agent_thought' || typeof parsed.thought === 'string') {
      return [{
        type: 'thought',
        thought: parsed.thought || '',
        tool: parsed.tool,
        toolInput: parsed.tool_input,
        observation: parsed.observation,
        conversationId: parsed.conversation_id,
        messageId: parsed.message_id,
      }]
    }

    if (ev === 'message_end' || typeof parsed.answer === 'string') {
      const out: ParsedSseEvent[] = []
      const answer = parsed.answer
      const hasExplicitSnapshot = ev === 'message_replace' ||
        (ev === 'message_end' && typeof answer === 'string' && answer.length > 0)
      // The proxy tags Dify Agent streams, whose closing message is a snapshot.
      // Wait for message_end so an ordinary message elsewhere retains delta semantics.
      if (pendingAgentFinal && !hasExplicitSnapshot) {
        const matchesEnd = ev === 'message_end' && isSameDifyMessage(pendingAgentFinal, parsed)
        out.push(difyText(pendingAgentFinal, matchesEnd ? 'replace' : 'delta', pendingAgentFinal.answer))
      }
      pendingAgentFinal = undefined
      if (typeof answer === 'string' && (ev !== 'message_end' || hasExplicitSnapshot)) {
        if (agentFinalMessageIsSnapshot && lastAgentDelta && !doneEmitted &&
            ev === 'message' && isSameDifyMessage(lastAgentDelta, parsed)) {
          pendingAgentFinal = { ...parsed, answer }
        } else out.push(difyText(parsed, hasExplicitSnapshot ? 'replace' : 'delta', answer))
        lastAgentDelta = ev === 'agent_message' ? parsed : undefined
      }
      if (ev === 'message_end') {
        messageEnd = parsed
        out.push(...completeDifyMessage())
      }
      return out
    }

    // OpenAI Chat Completions SSE delta frame
    if (Array.isArray(parsed.choices)) {
      const events: ParsedSseEvent[] = []
      const choice = parsed.choices[0]
      const reasoning = choice?.delta?.reasoning_content
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        events.push({ type: 'thought', thought: reasoning })
      }
      const deltaText = choice?.delta?.content
      if (typeof deltaText === 'string' && deltaText.length > 0) {
        events.push({ type: 'delta', text: deltaText })
      }
      if (Array.isArray(choice?.delta?.tool_calls)) {
        for (const tc of choice.delta.tool_calls) {
          events.push({
            type: 'tool_call_delta',
            index: typeof tc.index === 'number' ? tc.index : 0,
            ...(typeof tc.id === 'string' && tc.id ? { id: tc.id } : {}),
            ...(typeof tc.type === 'string' && tc.type ? { callType: tc.type } : {}),
            ...(typeof tc.function?.name === 'string' && tc.function.name ? { name: tc.function.name } : {}),
            ...(typeof tc.function?.arguments === 'string' ? { argumentsChunk: tc.function.arguments } : {}),
          })
        }
      }
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0) {
        events.push({ type: 'finish_reason', reason: choice.finish_reason })
      }
      return events
    }

    return []
  }

  function processCompleteLine(line: string, out: ParsedSseEvent[]): void {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (clean === '') {
      out.push(...dispatchFrame())
      return
    }
    if (clean.startsWith(':')) {
      return
    }
    if (clean.startsWith('event:')) {
      eventName = clean.slice(6).trim()
      return
    }
    if (clean.startsWith('data:')) {
      const val = clean.slice(5)
      dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
    }
  }

  return {
    feed(chunk: string): ParsedSseEvent[] {
      if (!chunk) return []
      if (skipLeadingLf && chunk.startsWith('\n')) chunk = chunk.slice(1)
      skipLeadingLf = chunk.endsWith('\r')
      const lines = (lineBuffer + chunk).split(/\r\n|\r|\n/)
      lineBuffer = lines.pop() ?? ''
      const out: ParsedSseEvent[] = []
      for (const line of lines) processCompleteLine(line, out)
      return out
    },
    flush(): ParsedSseEvent[] {
      // A valid JSON data line is not a complete SSE event without its blank separator.
      // A cut-off trailing event may contain a workflow failure, even after message_end.
      if (lineBuffer || dataLines.length > 0 || eventName) doneEmitted = false
      lineBuffer = ''
      resetFrame()
      pendingAgentFinal = undefined
      return []
    },
    sawDone(): boolean {
      return doneEmitted && !errorSeen
    },
    sawError(): boolean {
      return errorSeen
    },
  }
}

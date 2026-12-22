import { randomUUID } from 'node:crypto'
import { createOpenAI } from '@ai-sdk/openai'
import {
  isStepCount,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from 'ai'
import type { Context } from 'hono'
import type { AppEnv } from '../../app.js'
import type { AppConfig } from '../../config/schema.js'
import { HttpError, badRequest, payloadTooLarge, rateLimited } from '../../http/errors.js'
import { trimTrailingSlashes } from '../../http/url.js'
import { mintToolTicket } from '../../tools/ticket.js'
import { type AiCallRecord, type AiRuntime, getRequestUserId, hashUserId, writeAiAccessLog } from './runtime.js'
import { dataFrame, DifyFrameScanner, errorFrame, type SseErrorCode } from './sse.js'
import { proxyStream, type StreamAdapter } from './stream.js'
import { createDifyProtocolResolver, DIFY_FINAL_MESSAGE_HEADER } from './difyMode.js'
import {
  PromptAssemblyError,
  assembleDifyChatPayload,
  assembleOpenAiMessages,
  normalizePromptLang,
  PROMPT_LANGUAGES,
  type PromptLang,
} from '../../prompts/companion.js'

/** The only `inputs` keys the front end sends (see `useDifyChat.ts`). Anything else is dropped. */
export const ALLOWED_INPUT_KEYS = ['current_lecture', 'group', 'outline', 'selection'] as const
const MAX_FILES = 5
const MAX_CONVERSATION_ID_LENGTH = 128
const MAX_ACTION_ID_LENGTH = 64
/** The reader's selected passage is capped well below the total `inputs` budget. */
export const MAX_SELECTION_BYTES = 16384
const FILE_TYPES = new Set(['document', 'image', 'audio', 'video', 'custom'])

const STREAM_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
}

type AllowedInputs = Partial<Record<(typeof ALLOWED_INPUT_KEYS)[number], string>>

interface DifyFileRef {
  type: string
  transfer_method: 'local_file'
  upload_file_id: string
}

export interface ChatRequest {
  query: string
  actionId: string | null
  lang: PromptLang
  inputs: AllowedInputs
  files: DifyFileRef[]
  conversationId: string
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Validate and normalise the client body. Only whitelisted fields survive:
 *  - `query`: non-empty string, at most `aiQueryMaxBytes` UTF-8 bytes (else 413);
 *  - `inputs`: only `current_lecture|group|outline|selection`, each a string, total at most
 *    `aiInputsMaxBytes` (else 413); unknown keys (including any client `tool_ticket`) are dropped;
 *  - `files`: only `{ type, transfer_method: 'local_file', upload_file_id }` where the id was
 *    returned to this same user by `/api/ai/upload` (no `remote_url`);
 *  - `conversation_id`: kept only when this server issued/saw it for this user, else a new
 *    conversation is started (the stream carries the new id).
 */
export function parseChatRequest(
  body: unknown,
  config: AppConfig,
  rt: AiRuntime,
  userId: string,
): ChatRequest {
  if (!isPlainObject(body)) throw badRequest('invalid_request')
  const shareSiteContent = config.aiShareSiteContent === true

  const rawAction = body['action']
  let actionId: string | null = null
  if (rawAction !== undefined && rawAction !== null) {
    if (typeof rawAction !== 'string') throw badRequest('invalid_request', { message: 'action_must_be_string' })
    const trimmedAction = rawAction.trim()
    if (trimmedAction !== '') {
      if (trimmedAction.length > MAX_ACTION_ID_LENGTH) {
        throw badRequest('invalid_request', { message: 'unknown_action' })
      }
      actionId = trimmedAction
    }
  }

  if (actionId && !shareSiteContent) throw new HttpError(403, 'ai_content_sharing_disabled')

  const rawLang = body['lang']
  let lang: PromptLang = 'zh'
  if (rawLang !== undefined && rawLang !== null) {
    if (typeof rawLang !== 'string' || !(PROMPT_LANGUAGES as readonly string[]).includes(rawLang)) {
      throw badRequest('invalid_request', { message: 'invalid_lang' })
    }
    lang = normalizePromptLang(rawLang)
  }

  const rawQuery = body['query']
  let query = ''
  if (rawQuery !== undefined && rawQuery !== null) {
    if (typeof rawQuery !== 'string') throw badRequest('invalid_request')
    query = rawQuery.trim()
  }
  if (!actionId && query === '') {
    throw badRequest('invalid_request')
  }
  if (Buffer.byteLength(query, 'utf8') > config.aiQueryMaxBytes) {
    throw payloadTooLarge('query_too_long')
  }

  const inputs: AllowedInputs = {}
  const rawInputs = body['inputs']
  if (rawInputs !== undefined && rawInputs !== null) {
    if (!isPlainObject(rawInputs)) throw badRequest('invalid_request', { message: 'inputs_must_be_object' })
    let total = 0
    for (const key of ALLOWED_INPUT_KEYS) {
      const value = rawInputs[key]
      if (value === undefined) continue
      if (typeof value !== 'string') throw badRequest('invalid_request', { message: `inputs_${key}_must_be_string` })
      const bytes = Buffer.byteLength(value, 'utf8')
      if (key === 'selection' && bytes > MAX_SELECTION_BYTES) throw payloadTooLarge('selection_too_long')
      total += bytes
      if (key === 'selection' && value.trim() && !shareSiteContent) throw new HttpError(403, 'ai_content_sharing_disabled')
      if (shareSiteContent) inputs[key] = value
    }
    if (total > config.aiInputsMaxBytes) throw payloadTooLarge('inputs_too_long')
  }

  const files: DifyFileRef[] = []
  const rawFiles = body['files']
  if (rawFiles !== undefined && rawFiles !== null) {
    if (!Array.isArray(rawFiles) || rawFiles.length > MAX_FILES) {
      throw badRequest('invalid_request', { message: 'files_invalid' })
    }
    if (rawFiles.length > 0 && !shareSiteContent) throw new HttpError(403, 'ai_content_sharing_disabled')
    for (const f of rawFiles as unknown[]) {
      if (
        !isPlainObject(f) ||
        typeof f['type'] !== 'string' ||
        !FILE_TYPES.has(f['type']) ||
        f['transfer_method'] !== 'local_file' ||
        typeof f['upload_file_id'] !== 'string' ||
        f['upload_file_id'] === ''
      ) {
        throw badRequest('invalid_request', { message: 'files_invalid' })
      }
      if (!rt.files.has(userId, f['upload_file_id'])) {
        throw badRequest('invalid_request', { message: 'unknown_file' })
      }
      files.push({ type: f['type'], transfer_method: 'local_file', upload_file_id: f['upload_file_id'] })
    }
  }

  let conversationId = ''
  const rawConv = body['conversation_id']
  if (typeof rawConv === 'string') {
    const cid = rawConv.trim()
    if (shareSiteContent && cid !== '' && cid.length <= MAX_CONVERSATION_ID_LENGTH && rt.conversations.has(userId, cid)) {
      conversationId = cid
    }
  }

  return { query, actionId, lang, inputs, files, conversationId }
}

function createDifyAdapter(appMode: string | null, onConversationId: (id: string) => void): StreamAdapter {
  const scanner = new DifyFrameScanner(appMode)
  let reported = false
  return {
    transform(chunk) {
      const frames = scanner.feed(chunk)
      if (!reported && scanner.conversationId !== null) {
        reported = true
        onConversationId(scanner.conversationId)
      }
      return frames
    },
    sawUpstreamError: () => scanner.sawErrorEvent,
    completed: () => scanner.completed,
    finish: () => scanner.finish(),
  }
}

function fallbackRecord(rt: AiRuntime): AiCallRecord {
  return {
    route: 'chat',
    startedAt: rt.now(),
    bytesIn: 0,
    bytesOut: 0,
    status: 0,
    outcome: 'unknown',
    limit: null,
    deferred: true,
    logged: false,
  }
}

type NativeAbortCause = 'first_byte_timeout' | 'stream_timeout' | 'client_abort' | null

function createObservedFetch(onFirstByte: () => void): typeof fetch {
  return async (input, init) => {
    const res = await fetch(input, { ...init, redirect: 'error' })
    if (!res.ok || !res.body) {
      return res
    }

    let seenFirstChunk = false
    const isSse = (res.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let lineBuffer = ''

    const normalizeSseLine = (line: string): string => {
      if (!line.startsWith('data:')) return line
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]' || payload[0] !== '{') return line
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>
        if (Array.isArray(parsed['choices'])) {
          let changed = false
          const fixedChoices = parsed['choices'].map((item, idx) => {
            if (isPlainObject(item) && typeof item['index'] !== 'number') {
              changed = true
              return { ...item, index: idx }
            }
            return item
          })
          if (changed) {
            return `data: ${JSON.stringify({ ...parsed, choices: fixedChoices })}`
          }
        }
      } catch {
        // leave malformed JSON untouched so downstream error handling behaves naturally
      }
      return line
    }

    const observedBody = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!seenFirstChunk && chunk.byteLength > 0) {
            seenFirstChunk = true
            onFirstByte()
          }
          if (!isSse) {
            controller.enqueue(chunk)
            return
          }
          lineBuffer += decoder.decode(chunk, { stream: true })
          const lines = lineBuffer.split('\n')
          lineBuffer = lines.pop() ?? ''
          if (lines.length > 0) {
            const out = lines.map(normalizeSseLine).join('\n') + '\n'
            controller.enqueue(encoder.encode(out))
          }
        },
        flush(controller) {
          if (!isSse) return
          const tail = lineBuffer + decoder.decode()
          if (tail.length > 0) {
            controller.enqueue(encoder.encode(normalizeSseLine(tail)))
          }
        },
      }),
    )

    return new Response(observedBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}

async function runNativeOpenAiStream(params: {
  config: AppConfig
  rt: AiRuntime
  userId: string
  record: AiCallRecord
  clientSignal: AbortSignal
  instructions: string
  messages: ModelMessage[]
  tools: ToolSet
  conversationId: string
  messageId: string
  release: () => void
}): Promise<Response> {
  const { config, rt, userId, record, clientSignal, instructions, messages, tools, conversationId, messageId, release } = params
  record.deferred = true

  const ctrl = new AbortController()
  let cause: NativeAbortCause = null
  let finished = false
  let upstreamOpened = false
  let onStreamAbort: (() => void) | undefined

  const abort = (why: Exclude<NativeAbortCause, null>): void => {
    if (cause === null) cause = why
    ctrl.abort()
    onStreamAbort?.()
  }

  const onClientAbort = (): void => abort('client_abort')
  const firstTimer = setTimeout(() => abort('first_byte_timeout'), config.aiUpstreamTimeoutMs)
  const capTimer = setTimeout(() => abort('stream_timeout'), config.aiStreamMaxMs)
  if (clientSignal.aborted) onClientAbort()
  else clientSignal.addEventListener('abort', onClientAbort, { once: true })

  const finish = (outcome: string, ok: boolean | null, status: number): void => {
    if (finished) return
    finished = true
    clearTimeout(firstTimer)
    clearTimeout(capTimer)
    onStreamAbort = undefined
    clientSignal.removeEventListener('abort', onClientAbort)
    release()
    if (ok !== null) rt.recorder.record(ok, ok ? undefined : status)
    record.outcome = outcome
    record.status = status
    writeAiAccessLog(config, rt, userId, record)
  }

  const codeFor = (): SseErrorCode =>
    cause === 'stream_timeout'
      ? 'stream_timeout'
      : cause === 'first_byte_timeout'
        ? 'upstream_timeout'
        : 'upstream_error'

  const failBeforeStream = (): Response => {
    ctrl.abort()
    if (cause === 'client_abort') {
      finish('client_abort', null, 499)
      return new Response(null, { status: 499 })
    }
    finish(codeFor(), false, 502)
    throw new HttpError(502, 'ai_upstream_error')
  }

  if (ctrl.signal.aborted) return failBeforeStream()

  const toolExecutionMsById = new Map<string, number>()
  const toolStartById = new Map<string, number>()
  let reader: ReadableStreamDefaultReader<TextStreamPart<ToolSet>> | undefined
  let first: Awaited<ReturnType<NonNullable<typeof reader>['read']>>

  try {
    const model: LanguageModel = rt.modelFactory
      ? rt.modelFactory(config)
      : createOpenAI({
          baseURL: trimTrailingSlashes(config.openaiApiBase),
          apiKey: config.openaiApiKey ?? '',
          fetch: createObservedFetch(() => {
            upstreamOpened = true
            clearTimeout(firstTimer)
          }),
        }).chat(config.openaiModel)

    const result = streamText({
      model,
      ...(instructions ? { instructions } : {}),
      messages,
      ...(Object.keys(tools).length > 0 ? { tools } : {}),
      stopWhen: isStepCount(config.aiToolMaxSteps),
      maxRetries: 0,
      abortSignal: ctrl.signal,
      timeout: {
        totalMs: config.aiStreamMaxMs,
        firstChunkMs: config.aiUpstreamTimeoutMs,
        toolMs: config.aiToolTimeoutMs,
      },
      onToolExecutionEnd: (event) => {
        toolExecutionMsById.set(event.toolCall.toolCallId, Math.max(0, Math.round(event.toolExecutionMs)))
      },
      onError: () => {
        // Errors are converted to a 502 or an SSE error by the reader below.
      },
    })

    reader = result.stream.getReader()
    do {
      first = await reader.read()
    } while (!first.done && (first.value.type === 'start' || first.value.type === 'start-step'))
  } catch {
    first = { done: true, value: undefined }
  }

  const stopReading = (): void => {
    ctrl.abort()
    void reader?.cancel().catch(() => {})
  }
  if (cause === 'client_abort' || (!upstreamOpened && (
    first.done || first.value.type === 'error' || first.value.type === 'abort'
  ))) {
    stopReading()
    return failBeforeStream()
  }

  clearTimeout(firstTimer)

  const enqueue = (ctl: ReadableStreamDefaultController<Uint8Array>, frame: Uint8Array): void => {
    ctl.enqueue(frame)
    record.bytesOut += frame.byteLength
  }

  const closeWithError = (ctl: ReadableStreamDefaultController<Uint8Array>): void => {
    const code = codeFor()
    enqueue(ctl, errorFrame(code, true))
    ctl.close()
    finish(code, false, 200)
    stopReading()
  }

  const handlePart = (ctl: ReadableStreamDefaultController<Uint8Array>, part: TextStreamPart<ToolSet>): boolean => {
    switch (part.type) {
      case 'text-delta': {
        if (part.text.length === 0) return false
        enqueue(ctl, dataFrame({
          event: 'agent_message',
          conversation_id: conversationId,
          message_id: messageId,
          answer: part.text,
        }))
        return true
      }
      case 'tool-call': {
        toolStartById.set(part.toolCallId, rt.now())
        enqueue(ctl, dataFrame({ event: 'tool_call', name: part.toolName, state: 'start' }))
        return true
      }
      case 'tool-result':
      case 'tool-error': {
        const startedAt = toolStartById.get(part.toolCallId) ?? rt.now()
        const measured = toolExecutionMsById.get(part.toolCallId) ?? Math.max(0, Math.round(rt.now() - startedAt))
        toolStartById.delete(part.toolCallId)
        toolExecutionMsById.delete(part.toolCallId)
        enqueue(ctl, dataFrame({
          event: 'tool_call',
          name: part.toolName,
          state: 'end',
          ok: part.type === 'tool-result',
          ms: measured,
        }))
        return true
      }
      case 'finish': {
        if (part.finishReason === 'error' || part.finishReason === 'interrupted') {
          closeWithError(ctl)
          return true
        }
        const promptTokens = part.totalUsage.inputTokens ?? 0
        const completionTokens = part.totalUsage.outputTokens ?? 0
        const totalTokens = part.totalUsage.totalTokens ?? promptTokens + completionTokens
        enqueue(ctl, dataFrame({
          event: 'message_end',
          conversation_id: conversationId,
          message_id: messageId,
          metadata: {
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: totalTokens,
            },
          },
        }))
        ctl.close()
        finish('ok', true, 200)
        stopReading()
        return true
      }
      case 'error':
      case 'abort':
        closeWithError(ctl)
        return true
      default:
        return false
    }
  }

  let initial: typeof first | undefined = first
  const body = new ReadableStream<Uint8Array>({
    start(ctl) {
      onStreamAbort = () => {
        if (finished) return
        if (cause === 'client_abort') {
          ctl.close()
          finish('client_abort', null, 499)
          stopReading()
        } else {
          closeWithError(ctl)
        }
      }
      if (ctrl.signal.aborted) onStreamAbort()
    },
    async pull(ctl) {
      try {
        while (!finished) {
          const next = initial ?? await reader!.read()
          initial = undefined
          if (finished) return
          if (next.done) {
            closeWithError(ctl)
            return
          }
          if (handlePart(ctl, next.value)) return
        }
      } catch {
        if (!finished) closeWithError(ctl)
      }
    },
    cancel() {
      finish('client_abort', null, 499)
      stopReading()
    },
  })

  return new Response(body, { status: 200, headers: STREAM_HEADERS })
}

export function createChatHandler(config: AppConfig, rt: AiRuntime) {
  const resolveDifyProtocol = createDifyProtocolResolver(config, rt.now)

  return async (c: Context<AppEnv>): Promise<Response> => {
    c.header('Date', new Date().toUTCString())

    if (config.aiProvider === 'off') {
      return c.json({ error: 'ai_not_configured' }, 503)
    }

    const userId = getRequestUserId(c)
    if (!userId) {
      return c.json({ error: 'unauthenticated' }, 401)
    }

    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ error: 'invalid_request' }, 400)
    }

    const req = parseChatRequest(rawBody, config, rt, userId)
    const shareSiteContent = config.aiShareSiteContent === true
    const prompts = shareSiteContent ? ((await rt.prompts.load()) ?? rt.prompts.require()) : null

    const record = c.get('aiCall') ?? fallbackRecord(rt)
    if (prompts) record.promptVersion = prompts.version

    if (config.aiProvider === 'dify') {
      let assembled
      try {
        assembled = prompts ? assembleDifyChatPayload({
          prompts,
          lang: req.lang,
          query: req.query,
          actionId: req.actionId ?? undefined,
          inputs: req.inputs,
        }) : { query: req.query, inputs: {} }
      } catch (err) {
        if (err instanceof PromptAssemblyError) {
          if (err.code === 'unknown_action') throw badRequest('invalid_request', { message: 'unknown_action' })
          if (err.code === 'selection_required') throw badRequest('invalid_request', { message: 'selection_required' })
          throw badRequest('invalid_request')
        }
        throw err
      }

      const difyInputs: Record<string, string> = { ...assembled.inputs }
      if (shareSiteContent && config.aiMcpTicketSecret && config.aiMcpTicketSecret.trim() !== '') {
        const readableTiers = rt.toolEngine.resolveTiersForCaller(c.get('session'))
        difyInputs['tool_ticket'] = mintToolTicket(
          config.aiMcpTicketSecret,
          { tiers: readableTiers, uh: hashUserId(userId) },
          rt.now,
        )
      }

      const release = rt.chatGate.acquire(userId)
      if (!release) {
        record.limit = 'concurrency'
        throw rateLimited('concurrency', 5)
      }

      const payload = {
        inputs: difyInputs,
        query: assembled.query,
        response_mode: 'streaming',
        conversation_id: req.conversationId,
        // A new provider identity also avoids implicit context carried across turns.
        user: shareSiteContent ? userId : `lecture_${randomUUID()}`,
        ...(req.files.length > 0 ? { files: req.files } : {}),
      }
      // Read only app metadata, alongside the already authorized chat. The request carries no user data.
      const protocol = c.req.raw.signal.aborted
        ? { snapshot: false, appMode: null }
        : await resolveDifyProtocol()
      const response = await proxyStream({
        config,
        rt,
        userId,
        record,
        clientSignal: c.req.raw.signal,
        url: `${trimTrailingSlashes(config.difyApiBase)}/chat-messages`,
        headers: {
          Authorization: `Bearer ${config.difyApiKey ?? ''}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(payload),
        adapter: createDifyAdapter(protocol.appMode, (id) => { if (shareSiteContent) rt.conversations.add(userId, id) }),
        release,
      })
      if (response.ok && protocol.snapshot) response.headers.set(DIFY_FINAL_MESSAGE_HEADER, 'snapshot')
      return response
    }

    // Native AI SDK v7 channel (`AI_PROVIDER=openai`)
    let assembledOpenAi
    try {
      assembledOpenAi = prompts ? assembleOpenAiMessages({
        prompts,
        lang: req.lang,
        query: req.query,
        actionId: req.actionId ?? undefined,
        inputs: req.inputs,
      }) : { messages: [{ role: 'system' as const, content: '' }, { role: 'user' as const, content: req.query }] }
    } catch (err) {
      if (err instanceof PromptAssemblyError) {
        if (err.code === 'unknown_action') throw badRequest('invalid_request', { message: 'unknown_action' })
        if (err.code === 'selection_required') throw badRequest('invalid_request', { message: 'selection_required' })
        throw badRequest('invalid_request')
      }
      throw err
    }

    let combinedTools: ToolSet = {}
    if (shareSiteContent) {
      const aiToolsCfg = await rt.mcpManager.loadConfig()
      const readableTiers = rt.toolEngine.resolveTiersForCaller(c.get('session'))
      const engineTools = rt.toolEngine.toAiSdkTools(
        { readableTiers, channel: 'native', userId },
        aiToolsCfg.engineTools,
      )
      const externalTools = await rt.mcpManager.getEnabledSdkTools(
        userId,
        'native',
        new Set(Object.keys(engineTools)),
      )
      combinedTools = { ...engineTools, ...externalTools }
    }

    const release = rt.chatGate.acquire(userId)
    if (!release) {
      record.limit = 'concurrency'
      throw rateLimited('concurrency', 5)
    }

    const conversationId = req.conversationId !== '' ? req.conversationId : `conv_${randomUUID()}`
    rt.conversations.add(userId, conversationId)
    const messageId = `msg_${randomUUID()}`

    const [systemMsg, ...userMsgs] = assembledOpenAi.messages
    const instructions = systemMsg?.content ?? ''
    const modelMessages: ModelMessage[] = userMsgs.map((m) => ({
      role: m.role === 'system' ? 'user' : m.role,
      content: m.content,
    }))

    return runNativeOpenAiStream({
      config,
      rt,
      userId,
      record,
      clientSignal: c.req.raw.signal,
      instructions,
      messages: modelMessages,
      tools: combinedTools,
      conversationId,
      messageId,
      release,
    })
  }
}

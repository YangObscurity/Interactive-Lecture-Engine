import type { AppConfig } from '../../config/schema.js'
import { HttpError } from '../../http/errors.js'
import { type AiCallRecord, type AiRuntime, writeAiAccessLog } from './runtime.js'
import { errorFrame, type SseErrorCode } from './sse.js'

/** Converts upstream bytes into the frames forwarded to the browser. */
export interface StreamAdapter {
  transform(chunk: Uint8Array): Uint8Array[]
  /** The upstream reported an error event or object inside an otherwise healthy stream. */
  sawUpstreamError(): boolean
  /** The upstream reported protocol-level completion. */
  completed(): boolean
  /** Confirm a pending message-level end only after a clean transport EOF. */
  finish(): boolean
}

export interface ProxyStreamArgs {
  config: AppConfig
  rt: AiRuntime
  userId: string
  record: AiCallRecord
  clientSignal: AbortSignal
  url: string
  headers: Record<string, string>
  body: string
  adapter: StreamAdapter
  /** Releases the per-user concurrency slot; called exactly once when the call ends. */
  release: () => void
}

type Cause = 'first_byte_timeout' | 'stream_timeout' | 'client_abort'

const STREAM_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
}

/**
 * Open the upstream request and relay it as an SSE response.
 *
 * Timeouts (D-07):
 *   - `AI_UPSTREAM_TIMEOUT_MS` is a connect + first-byte timeout, cleared as soon as the first
 *     body chunk arrives. Failing it (or any other failure before the first byte) is a plain
 *     `502 ai_upstream_error`, because nothing has been sent to the client yet.
 *   - `AI_STREAM_MAX_MS` caps the whole stream.
 * Once the stream has started, any upstream failure, timeout or abort writes exactly one
 * `event: error` frame and closes. A client disconnect writes nothing.
 */
export async function proxyStream(a: ProxyStreamArgs): Promise<Response> {
  const { config, rt, record, adapter } = a
  record.deferred = true

  const ctrl = new AbortController()
  let cause: Cause | null = null
  let finished = false
  let streamCtl: ReadableStreamDefaultController<Uint8Array> | null = null
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const finish = (outcome: string, ok: boolean | null, status: number): void => {
    if (finished) return
    finished = true
    clearTimeout(firstTimer)
    clearTimeout(capTimer)
    a.clientSignal.removeEventListener('abort', onClientAbort)
    a.release()
    if (ok !== null) rt.recorder.record(ok, ok ? undefined : status)
    record.outcome = outcome
    record.status = status
    writeAiAccessLog(config, rt, a.userId, record)
  }

  const codeFor = (): SseErrorCode =>
    cause === 'stream_timeout' ? 'stream_timeout' : cause === 'first_byte_timeout' ? 'upstream_timeout' : 'upstream_error'

  const failStream = (code: SseErrorCode): void => {
    if (finished) return
    const ctl = streamCtl
    if (ctl) {
      try {
        const frame = errorFrame(code, true)
        ctl.enqueue(frame)
        record.bytesOut += frame.byteLength
        ctl.close()
      } catch {
        // stream already closed or cancelled
      }
    }
    finish(code, false, 200)
    ctrl.abort()
    void reader?.cancel().catch(() => {})
  }

  const abort = (why: Cause): void => {
    if (cause === null) cause = why
    ctrl.abort()
    if (!streamCtl) void reader?.cancel().catch(() => {})
  }
  const onClientAbort = (): void => {
    abort('client_abort')
    void reader?.cancel().catch(() => {})
    if (streamCtl && !finished) {
      streamCtl.close()
      finish('client_abort', null, 499)
    }
  }

  const firstTimer = setTimeout(() => abort('first_byte_timeout'), config.aiUpstreamTimeoutMs)
  const capTimer = setTimeout(() => {
    abort('stream_timeout')
    if (streamCtl) failStream('stream_timeout')
  }, config.aiStreamMaxMs)
  if (a.clientSignal.aborted) abort('client_abort')
  else a.clientSignal.addEventListener('abort', onClientAbort, { once: true })

  function failBeforeStream(): Response {
    ctrl.abort()
    void reader?.cancel().catch(() => {})
    if (cause === 'client_abort') {
      finish('client_abort', null, 499)
      return new Response(null, { status: 499 })
    }
    finish(codeFor(), false, 502)
    throw new HttpError(502, 'ai_upstream_error')
  }

  let res: Response
  if (ctrl.signal.aborted) return failBeforeStream()
  try {
    res = await fetch(a.url, { method: 'POST', headers: a.headers, body: a.body, signal: ctrl.signal, redirect: 'error' })
  } catch {
    return failBeforeStream()
  }
  if (!res.ok || !res.body || !res.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
    void res.body?.cancel().catch(() => {})
    return failBeforeStream()
  }

  const upstream = res.body.getReader()
  reader = upstream
  let first: Awaited<ReturnType<typeof reader.read>>
  try {
    first = await upstream.read()
  } catch {
    return failBeforeStream()
  }
  if (first.done || ctrl.signal.aborted) {
    void upstream.cancel().catch(() => {})
    return failBeforeStream()
  }
  // The first body chunk arrived: the connect/first-byte timeout no longer applies.
  clearTimeout(firstTimer)

  const emit = (ctl: ReadableStreamDefaultController<Uint8Array>, chunks: Uint8Array[]): boolean => {
    for (const ch of chunks) {
      ctl.enqueue(ch)
      record.bytesOut += ch.byteLength
    }
    return chunks.length > 0
  }

  const relay = (ctl: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array): boolean => {
    const emitted = emit(ctl, adapter.transform(chunk))
    if (adapter.completed() || adapter.sawUpstreamError()) {
      ctl.close()
      if (adapter.sawUpstreamError()) finish('upstream_error_event', false, 200)
      else finish('ok', true, 200)
      void upstream.cancel().catch(() => {})
    }
    return emitted
  }

  const body = new ReadableStream<Uint8Array>({
    start(ctl) {
      streamCtl = ctl
      try {
        relay(ctl, first.value)
      } catch {
        failStream(codeFor())
      }
    },
    async pull(ctl) {
      try {
        while (!finished) {
          const r = await upstream.read()
          if (finished) return
          if (r.done) {
            if (adapter.finish()) {
              ctl.close()
              finish('ok', true, 200)
            } else failStream('upstream_error')
            return
          }
          if (relay(ctl, r.value)) return
        }
      } catch {
        if (!finished) failStream(codeFor())
      }
    },
    cancel() {
      abort('client_abort')
      void upstream.cancel().catch(() => {})
      finish('client_abort', null, 499)
    },
  })

  return new Response(body, { status: 200, headers: { ...STREAM_HEADERS, Date: new Date().toUTCString() } })
}

const encoder = new TextEncoder()

export type SseErrorCode = 'upstream_timeout' | 'stream_timeout' | 'upstream_error'

const ERROR_MESSAGES: Record<SseErrorCode, string> = {
  upstream_timeout: 'The AI service did not answer in time.',
  stream_timeout: 'The answer took too long and was cut off.',
  upstream_error: 'The AI service stopped unexpectedly.',
}

/**
 * The single terminal error frame written when the upstream fails after the stream has started:
 *
 *   event: error
 *   data: {"event":"error","code":"upstream_error","message":"..."}
 *
 * A leading blank line is added when the last forwarded bytes did not end on a frame boundary,
 * so a half-written frame cannot swallow the error frame.
 */
export function errorFrame(code: SseErrorCode, lastBytesEndedFrame: boolean): Uint8Array {
  const body = `event: error\ndata: ${JSON.stringify({ event: 'error', code, message: ERROR_MESSAGES[code] })}\n\n`
  return encoder.encode(lastBytesEndedFrame ? body : `\n\n${body}`)
}

export function dataFrame(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
}

// A complete Dify Agent answer may arrive again in one closing frame.
const MAX_DIFY_FRAME_CHARS = 2 * 1024 * 1024

/** Buffer each frame so an interrupted JSON line cannot become a terminal event on the wire. */
export class DifyFrameScanner {
  private readonly decoder = new TextDecoder()
  private buffer = ''
  private skipLeadingLf = false
  private lines: string[] = []
  private frameChars = 0
  private messageEnded = false
  private workflowSeen = false
  private workflowSucceeded = false
  private agentMessageSeen = false

  constructor(private readonly appMode: string | null = null) {}

  conversationId: string | null = null
  sawErrorEvent = false
  completed = false

  /** A direct/moderated Chatflow reply has no workflow events; its message_end needs clean EOF. */
  finish(): boolean {
    const hasPendingData = (this.buffer.length > 0 && !this.buffer.startsWith(':')) ||
      this.lines.some((line) => !line.startsWith(':'))
    if (!this.sawErrorEvent && this.messageEnded && !this.workflowSeen &&
      !hasPendingData) this.completed = true
    return this.completed
  }

  feed(chunk: Uint8Array): Uint8Array[] {
    const frames: Uint8Array[] = []
    let text = this.decoder.decode(chunk, { stream: true })
    if (text.length === 0) return frames
    if (this.skipLeadingLf && text.startsWith('\n')) text = text.slice(1)
    this.skipLeadingLf = text.endsWith('\r')

    const lines = (this.buffer + text).split(/\r\n|\r|\n/)
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line !== '') {
        this.frameChars += line.length + 1
        if (this.frameChars > MAX_DIFY_FRAME_CHARS) throw new Error('Dify event is too large')
        this.lines.push(line)
      } else if (this.lines.length > 0) {
        this.inspectFrame(this.lines)
        frames.push(encoder.encode(this.lines.join('\n') + '\n\n'))
        this.lines = []
        this.frameChars = 0
        if (this.sawErrorEvent || this.completed) return frames
      }
    }
    if (this.buffer.length + this.frameChars > MAX_DIFY_FRAME_CHARS) throw new Error('Dify event is too large')
    return frames
  }

  private inspectFrame(lines: string[]): void {
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart())
    if (data.length === 0) return
    try {
      const frame = JSON.parse(data.join('\n')) as {
        event?: unknown
        conversation_id?: unknown
        workflow_run_id?: unknown
        data?: { status?: unknown }
      } | null
      if (!frame) return
      if (this.conversationId === null && typeof frame.conversation_id === 'string' && frame.conversation_id !== '') {
        this.conversationId = frame.conversation_id.slice(0, 128)
      }
      const eventLine = lines.find((line) => line.startsWith('event:'))
      const event = typeof frame.event === 'string' ? frame.event : eventLine?.slice(6).trim()
      // A start frame may be missing. Any explicit run ID still makes this workflow-backed.
      if (typeof frame.workflow_run_id === 'string' && frame.workflow_run_id.trim() !== '') {
        this.workflowSeen = true
      }
      switch (event) {
        case 'error':
          this.sawErrorEvent = true
          break
        case 'agent_message':
          this.agentMessageSeen = true
          break
        case 'workflow_started':
        case 'workflow_paused':
        case 'node_started':
        case 'node_finished':
          // A node outcome can be handled by the workflow; only its final status decides success.
          this.workflowSeen = true
          break
        case 'message_end':
          this.messageEnded = true
          break
        case 'workflow_finished':
          this.workflowSeen = true
          if (frame.data?.status === 'succeeded') this.workflowSucceeded = true
          else this.sawErrorEvent = true
          break
      }
      // Agent/Chatbot protocols end at message_end. An unclassified message-only stream may
      // still carry workflow_finished afterwards, even when workflow_started was omitted.
      const messageEndIsTerminal = ['agent', 'agent-chat', 'chat'].includes(this.appMode ?? '') ||
        (this.appMode === null && this.agentMessageSeen)
      this.completed = !this.sawErrorEvent && this.messageEnded &&
        (this.workflowSeen ? this.workflowSucceeded : messageEndIsTerminal)
    } catch {
      // An unrecognized event can still be forwarded, but cannot terminate the stream.
    }
  }
}

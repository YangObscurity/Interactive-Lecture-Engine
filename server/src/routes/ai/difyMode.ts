import type { AppConfig } from '../../config/schema.js'
import { trimTrailingSlashes } from '../../http/url.js'

export const DIFY_FINAL_MESSAGE_HEADER = 'X-Lecture-Dify-Final-Message'

const INFO_MAX_BYTES = 16 * 1024
const INFO_TIMEOUT_MS = 750
const DETECTION_TTL_MS = 5 * 60 * 1000
const FAILURE_TTL_MS = 30 * 1000

async function fetchAppMode(config: AppConfig): Promise<string | null> {
  try {
    const response = await fetch(`${trimTrailingSlashes(config.difyApiBase)}/info`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.difyApiKey ?? ''}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(INFO_TIMEOUT_MS, config.aiUpstreamTimeoutMs)),
    })
    if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('application/json')) {
      void response.body?.cancel().catch(() => {})
      return null
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let bytes = 0
    let json = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > INFO_MAX_BYTES) return null
        json += decoder.decode(value, { stream: true })
      }
      const info = JSON.parse(json + decoder.decode()) as { mode?: unknown } | null
      return typeof info?.mode === 'string' ? info.mode : null
    } finally {
      void reader.cancel().catch(() => {})
    }
  } catch {
    return null
  }
}

/**
 * Only the current Agent mode guarantees its closing message repeats the complete answer.
 * Compatible servers and legacy Agents keep the existing delta behavior unless configured explicitly.
 */
export interface DifyProtocol {
  snapshot: boolean
  /** Null for an explicit final-message override or an unknown compatible provider. */
  appMode: string | null
}

export function createDifyProtocolResolver(config: AppConfig, now: () => number) {
  let cached: { protocol: DifyProtocol; expiresAt: number } | null = null
  let pending: Promise<DifyProtocol> | null = null

  return async (): Promise<DifyProtocol> => {
    if (config.difyFinalMessageMode === 'snapshot') return { snapshot: true, appMode: null }
    if (config.difyFinalMessageMode === 'delta') return { snapshot: false, appMode: null }
    if (cached && now() < cached.expiresAt) return cached.protocol

    pending ??= fetchAppMode(config).then((mode) => {
      const protocol = { snapshot: mode === 'agent', appMode: mode }
      cached = { protocol, expiresAt: now() + (mode ? DETECTION_TTL_MS : FAILURE_TTL_MS) }
      return protocol
    }).finally(() => { pending = null })
    return pending
  }
}

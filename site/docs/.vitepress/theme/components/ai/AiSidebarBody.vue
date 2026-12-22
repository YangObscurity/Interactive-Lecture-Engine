<script setup lang="ts">
/**
 * AiSidebarBody.vue — Lazy-loaded body of the AI Companion sidebar.
 *
 * Deferred until the sidebar is opened for the first time (`hasEverOpened || aiState.isOpen`),
 * preventing cold-load `/api/db/sessions`, `/api/db/messages`, `/api/health`, and
 * `MarkdownRenderer` / `shiki` / `katex` / `marked` fetches while the sidebar is closed.
 */

import { ref, computed, watch, nextTick, onMounted, onUnmounted, defineAsyncComponent } from 'vue'
import { API_ENDPOINTS } from '../../../site.config.mts'
import { useT } from '../../../i18n/useT.ts'
import { normalizePromptLang } from '../../../prompts/companion.ts'
import { getQuickActions } from '../../../prompts/store.ts'
import { isEnabled } from '../../debug/flags'
import { aiState } from './aiState'
import {
  BYOK_CHANGED_EVENT,
  BYOK_STATUS_EVENT,
  extractEndpointHost,
  getByokVerifyState,
  isByokActive,
  readByokConfig,
  type ByokConfig,
  type ByokVerifyStatus,
} from './byokClient'
import { companionRuntime } from './companionRuntime'
import { useLectureContext } from './useLectureContext'
import { useDifyChat, type DifyChatInputs, type DifyFileRef } from './useDifyChat'
import { companionSessionStore, dbMessagesToChatMessages } from './sessionStore'
import { getAllSessions, type AiSession } from './neonRepository'
import { uploadLectureFile } from './pptxUploader'
import { hasByokContentSharing, proxyContentSharing, proxyFileUpload, setByokContentSharing, setProxyContentCapabilities } from './contentSharing'
import type { SendPayload } from './types'

import ChatContainer from './ChatContainer.vue'
import SessionHistoryDrawer from './SessionHistoryDrawer.vue'

// Local author mode only: never part of the production bundle
const ConceptAuthorPanel = import.meta.env.DEV ? defineAsyncComponent(() => import('./ConceptAuthorPanel.vue')) : null

defineOptions({
  name: 'AiSidebarBody',
})

const emit = defineEmits<{
  (e: 'streaming-change', streaming: boolean): void
}>()

export type CompanionConnectionState =
  | 'checking'
  | 'ok'
  | 'unconfigured'
  | 'unavailable'
  | 'rate-limited'
  | 'byok-unverified'
  | 'byok-ok'
  | 'byok-failed'
  | 'mock'

const { t, lang } = useT()
const { lectureInfo, currentSection } = useLectureContext()
const companionCaps = companionRuntime()

const isHistoryOpen = ref(false)
const activeUploadCount = ref(0)
const isUploading = computed(() => activeUploadCount.value > 0)
const activeSessionId = companionSessionStore.activeSessionId
const byokConfig = ref<ByokConfig>(readByokConfig())
const byokVerifyStatus = ref<ByokVerifyStatus>(getByokVerifyState().status)
const proxyHealthState = ref<'checking' | 'ok' | 'unconfigured' | 'unavailable'>('checking')
const healthPending = ref(true)
const rateLimitSec = ref<number>(0)
let rateLimitTimer: ReturnType<typeof setInterval> | null = null
let pendingReload: Promise<void> | null = null
let activeTurnEpoch = 0
let reloadSeq = 0
let isUnmounted = false
let healthSequence = 0
let uploadController: AbortController | null = null
let pendingActionController: AbortController | null = null

function cancelPendingAction(): void {
  pendingActionController?.abort()
  pendingActionController = null
  aiState.consumePendingAction()
}

function clearRateLimitTimer(): void {
  if (rateLimitTimer !== null) {
    clearInterval(rateLimitTimer)
    rateLimitTimer = null
  }
  rateLimitSec.value = 0
}

function startRateLimitCountdown(seconds: number): void {
  clearRateLimitTimer()
  const clean = Math.max(1, Math.ceil(seconds))
  rateLimitSec.value = clean
  if (typeof window === 'undefined') return
  rateLimitTimer = setInterval(() => {
    if (rateLimitSec.value <= 1) {
      clearRateLimitTimer()
    } else {
      rateLimitSec.value -= 1
    }
  }, 1000)
}

function isDebugMockActive(): boolean {
  try {
    return isEnabled('aiMock')
  } catch {
    return false
  }
}

async function probeHealth(): Promise<void> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  if (!companionCaps.allowProxy) return
  if (isByokActive(byokConfig.value)) return
  if (isDebugMockActive()) return
  if (rateLimitSec.value > 0) return

  const sequence = ++healthSequence
  healthPending.value = true
  setProxyContentCapabilities(null)
  proxyHealthState.value = 'checking'
  try {
    const res = await fetch(API_ENDPOINTS.health, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'manual',
    })
    if (sequence !== healthSequence || isUnmounted) return
    if (!res.ok) {
      proxyHealthState.value = 'unavailable'
      return
    }
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean
      checks?: { ai?: string }
      aiLastCall?: { ok?: boolean }
      aiContentSharing?: boolean
      aiFileUpload?: boolean
      aiUploadMaxBytes?: number
    } | null
    if (sequence !== healthSequence || isUnmounted) return
    setProxyContentCapabilities(json)
    const aiCheck = json?.checks?.ai
    if (aiCheck === 'off') {
      proxyHealthState.value = 'unconfigured'
    } else if (aiCheck === 'degraded' || json?.aiLastCall?.ok === false) {
      proxyHealthState.value = 'unavailable'
    } else if (aiCheck === 'ok') {
      proxyHealthState.value = 'ok'
    } else {
      proxyHealthState.value = 'unavailable'
    }
  } catch {
    if (sequence !== healthSequence || isUnmounted) return
    setProxyContentCapabilities(null)
    proxyHealthState.value = 'unavailable'
  } finally {
    if (sequence === healthSequence && !isUnmounted) healthPending.value = false
  }
}

const useByokTransport = computed<boolean>(() => {
  if (!companionCaps.allowProxy) return true
  return isByokActive(byokConfig.value)
})

const contentSharing = computed(() => useByokTransport.value
  ? hasByokContentSharing(byokConfig.value) : proxyContentSharing.value)
const canUpload = computed(() => companionCaps.allowProxy && !useByokTransport.value && proxyFileUpload.value)
const changeContentSharing = (allow: boolean) => setByokContentSharing(allow && isByokActive(byokConfig.value), byokConfig.value)

const companionStatus = computed<CompanionConnectionState>(() => {
  if (useByokTransport.value) {
    if (!isByokActive(byokConfig.value)) return 'byok-failed'
    if (byokVerifyStatus.value === 'ok') return 'byok-ok'
    if (byokVerifyStatus.value === 'failed') return 'byok-failed'
    return 'byok-unverified'
  }
  if (isDebugMockActive()) return 'mock'
  if (rateLimitSec.value > 0) return 'rate-limited'
  return proxyHealthState.value
})

const sourceLabel = computed<string>(() => {
  const st = companionStatus.value
  const host = extractEndpointHost(byokConfig.value.baseUrl) || '-'
  if (st === 'byok-ok') return t('ai.sourceByokOk', { host })
  if (st === 'byok-failed') return t('ai.sourceByokFailed', { host })
  if (st === 'byok-unverified') return t('ai.sourceByokUnverified', { host })
  if (st === 'mock') return t('ai.sourceMock')
  if (st === 'rate-limited') return t('ai.sourceRateLimited', { seconds: rateLimitSec.value })
  if (st === 'unconfigured') return t('ai.sourceUnconfigured')
  if (st === 'unavailable') return t('ai.sourceUnavailable')
  if (st === 'ok') return t('ai.sourceProxy')
  return t('ai.sourceChecking')
})

const refreshByok = () => {
  cancelPendingAction()
  ++healthSequence
  healthPending.value = false
  setProxyContentCapabilities(null)
  byokConfig.value = readByokConfig()
  byokVerifyStatus.value = getByokVerifyState().status
  if (!useByokTransport.value && aiState.isOpen) {
    void probeHealth()
  }
}

const refreshByokStatus = () => {
  byokVerifyStatus.value = getByokVerifyState().status
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener(BYOK_CHANGED_EVENT, refreshByok)
    window.addEventListener(BYOK_STATUS_EVENT, refreshByokStatus)
  }
  if (aiState.isOpen) {
    void probeHealth()
    if (!aiState.conceptAction && typeof document !== 'undefined') {
      void nextTick(() => {
        document.querySelector<HTMLElement>('.ai-sidebar-shell .chat-textarea')?.focus()
      })
    }
  }
})

onUnmounted(() => {
  isUnmounted = true
  ++healthSequence
  cancelPendingAction()
  uploadController?.abort()
  setProxyContentCapabilities(null)
  emit('streaming-change', false)
  if (typeof window !== 'undefined') {
    window.removeEventListener(BYOK_CHANGED_EVENT, refreshByok)
    window.removeEventListener(BYOK_STATUS_EVENT, refreshByokStatus)
  }
  clearRateLimitTimer()
  companionSessionStore.registerAbort(null)
})

watch(
  () => aiState.isOpen,
  (open) => {
    if (open) {
      byokConfig.value = readByokConfig()
      byokVerifyStatus.value = getByokVerifyState().status
      void probeHealth()
    } else {
      cancelPendingAction()
      ++healthSequence
      healthPending.value = false
      isHistoryOpen.value = false
    }
  },
  { flush: 'sync' }
)

const {
  messages: difyMessages,
  isStreaming,
  sendMessage: difySend,
  retryLastMessage: difyRetry,
  stopStreaming,
  clearMessages: difyClear,
  setConversationId,
} = useDifyChat({
  apiEndpoint: API_ENDPOINTS.aiChat,
  adapter: companionCaps.adapter,
  onRateLimited: (sec) => startRateLimitCountdown(sec),
  onUnconfigured: () => {
    clearRateLimitTimer()
    proxyHealthState.value = 'unconfigured'
  },
  onUnavailable: () => {
    if (rateLimitSec.value <= 0) proxyHealthState.value = 'unavailable'
  },
  onProxyOk: () => {
    clearRateLimitTimer()
    proxyHealthState.value = 'ok'
  },
})

companionSessionStore.registerAbort(() => { uploadController?.abort(); stopStreaming() })

watch(
  [isStreaming, isUploading],
  ([streaming, uploading]) => {
    emit('streaming-change', streaming || uploading)
  },
  { immediate: true }
)

const reloadLectureSessions = (): Promise<void> => {
  const lecId = lectureInfo.value.lectureId || 'global'
  const startEpoch = activeTurnEpoch
  const seq = ++reloadSeq
  const task = (async () => {
    try {
      const { sessionId, messages: dbMsgs } = await companionSessionStore.loadForLecture(lecId)
      if (isUnmounted || seq !== reloadSeq || activeTurnEpoch !== startEpoch || isStreaming.value) return
      difyClear()
      if (sessionId) {
        setConversationId(companionSessionStore.getConversationId(sessionId))
        difyMessages.value = dbMessagesToChatMessages(dbMsgs, t('ai.noSelection'))
      }
    } catch {
      if (isUnmounted || seq !== reloadSeq || activeTurnEpoch !== startEpoch || isStreaming.value) return
      difyClear()
    }
  })().finally(() => {
    if (pendingReload === task) pendingReload = null
  })
  pendingReload = task
  return task
}

watch(
  [() => lectureInfo.value.lectureId, () => companionSessionStore.ownerSwitchVersion.value],
  () => {
    void reloadLectureSessions()
  },
  { immediate: true }
)

function buildSessionTitle(query: string, isHome: boolean): string {
  const cleanSnippet = query.replace(/[\r\n]+/g, ' ').trim().slice(0, 20)
  if (isHome) {
    return t('ai.sessionTitleExplore', { snippet: cleanSnippet || t('ai.globalOutlineName') })
  }
  return t('ai.sessionTitleLecture', {
    title: lectureInfo.value.title || lectureInfo.value.lectureId,
    snippet: cleanSnippet || t('ai.userSessionDefault'),
  })
}

async function resolveDraftCount(): Promise<number> {
  const all = await getAllSessions()
  return all.length
}

const handleSend = async (payload: SendPayload, files?: DifyFileRef[], signal?: AbortSignal) => {
  if (pendingReload) {
    await pendingReload
  }
  if (isUnmounted || signal?.aborted) return
  activeTurnEpoch += 1

  const rawSel = (payload.selectedText || aiState.quotedText || '').trim()
  const noSel = t('ai.noSelection')
  const effectiveSelection = rawSel && rawSel !== noSel ? rawSel : ''
  const isHome = !lectureInfo.value.lectureId
  const lecName = isHome
    ? t('ai.globalContextName')
    : `${lectureInfo.value.lectureId}: ${lectureInfo.value.title}`
  const grpName = isHome
    ? t('ai.globalGroupName')
    : `${lectureInfo.value.groupId}: ${lectureInfo.value.groupTitle}`
  const secName =
    currentSection.value || (isHome ? t('ai.globalOutlineName') : t('ai.lectureOutlineName'))

  const dynamicInputs: DifyChatInputs = {
    current_lecture: lecName,
    group: grpName,
    selection: effectiveSelection,
    outline: secName,
  }

  const pLang = normalizePromptLang(lang.value)
  const actionObj = payload.actionId
    ? getQuickActions().find((a) => a.id === payload.actionId)
    : undefined
  const displayLabel = actionObj ? actionObj.label[pLang] : undefined
  const titleText = payload.query.trim() || displayLabel || ''

  const lecId = lectureInfo.value.lectureId || 'global'
  const grpId = lectureInfo.value.groupDir || 'general'
  const sessionTitle = buildSessionTitle(titleText, isHome)
  const snapshot = companionSessionStore.beginTurn(lecId, grpId, sessionTitle)
  setConversationId(companionSessionStore.getConversationId(snapshot.sessionId))

  const outcome = await difySend(payload.query, dynamicInputs, {
    actionId: payload.actionId,
    displayLabel,
    lang: lang.value,
    files,
  })
  if (!outcome) return

  if (outcome.isError || outcome.isIncomplete) {
    return
  }

  await companionSessionStore.commitTurn({
    snapshot,
    sessionTitle,
    userMessage: outcome.userMessage,
    assistantMessage: outcome.assistantMessage,
    selectedContext: effectiveSelection || undefined,
    conversationId: outcome.conversationId,
  })

  if (aiState.quotedText) {
    aiState.clearQuotedText()
  }
}

watch(
  [() => aiState.pendingAction, () => aiState.isOpen, isStreaming, healthPending],
  ([pending, open, streaming, checkingHealth]) => {
    // Wait for the current probe to settle; the consumer still rejects denied/unknown policy.
    if (!open || !pending || streaming) return
    if (!useByokTransport.value && !isDebugMockActive() && checkingHealth) return
    const nextAction = aiState.consumePendingAction()
    if (!nextAction) return
    pendingActionController?.abort()
    const controller = new AbortController()
    pendingActionController = controller
    void handleSend({
      query: '',
      scope: nextAction.selectedText ? 'selection' : aiState.activeScope,
      selectedText: nextAction.selectedText,
      actionId: nextAction.actionId,
    }, undefined, controller.signal).finally(() => {
      if (pendingActionController === controller) pendingActionController = null
    })
  },
  { immediate: true }
)

const handleRetry = async () => {
  activeTurnEpoch += 1
  const lecId = lectureInfo.value.lectureId || 'global'
  const grpId = lectureInfo.value.groupDir || 'general'
  const isHome = !lectureInfo.value.lectureId
  const snapshot = companionSessionStore.beginTurn(lecId, grpId, t('ai.userSessionDefault'))
  const outcome = await difyRetry()
  if (!outcome) return

  if (outcome.isError || outcome.isIncomplete) {
    return
  }

  const title = buildSessionTitle(outcome.userMessage.content, isHome)
  await companionSessionStore.commitTurn({
    snapshot,
    sessionTitle: title,
    userMessage: outcome.userMessage,
    assistantMessage: outcome.assistantMessage,
    selectedContext: outcome.userMessage.selectedText,
    conversationId: outcome.conversationId,
  })
}

const handleStop = () => {
  uploadController?.abort()
  stopStreaming()
}

const handleUploadPptx = async (file: File) => {
  if (isUploading.value || isStreaming.value) return
  activeUploadCount.value += 1
  const controller = new AbortController()
  uploadController = controller
  try {
    if (!canUpload.value) throw new Error(t('ai.errContentSharingDisabled'))
    const result = await uploadLectureFile(file, { signal: controller.signal })
    if (isUnmounted || controller.signal.aborted) return
    if (!result.success || !result.file) throw new Error(result.error || t('ai.uploadFailed'))
    // An upload id alone is not an analysis. Attach it to a real model request.
    await handleSend({ query: t('ai.uploadAnalyzeQuery'), scope: aiState.activeScope }, [{
      type: 'document', transfer_method: 'local_file', upload_file_id: result.file.id,
    }], controller.signal)
  } catch (err: unknown) {
    if (isUnmounted || controller.signal.aborted) return
    const detail = err instanceof Error ? err.message : String(err)
    difyMessages.value.push({
      id: `upload_error_${Date.now()}`, role: 'assistant', content: '',
      createdAt: Date.now(), isError: true, error: detail, errorDetail: detail,
    })
  } finally {
    if (uploadController === controller) uploadController = null
    activeUploadCount.value = Math.max(0, activeUploadCount.value - 1)
  }
}

const handleSelectSession = async (sessId: string) => {
  isHistoryOpen.value = false
  activeTurnEpoch += 1
  const dbMsgs = await companionSessionStore.selectSession(sessId)
  difyClear()
  setConversationId(companionSessionStore.getConversationId(sessId))
  difyMessages.value = dbMessagesToChatMessages(dbMsgs, t('ai.noSelection'))
}

const handleSessionCreated = async (newSession: AiSession) => {
  isHistoryOpen.value = false
  activeTurnEpoch += 1
  if (!newSession.id) {
    const count = await resolveDraftCount()
    companionSessionStore.startNewDraft(
      lectureInfo.value.lectureId || 'global',
      lectureInfo.value.groupDir || 'general',
      `${t('ai.userSessionDefault')} ${count + 1}`
    )
  } else {
    companionSessionStore.activeSessionId.value = newSession.id
  }
  difyClear()
  setConversationId('')
}

const handleClearSessions = async () => {
  const lecId = lectureInfo.value.lectureId || 'global'
  activeTurnEpoch += 1
  try {
    await companionSessionStore.clearLecture(lecId)
    difyClear()
  } catch {
    // Error toast emitted by sessionStore; preserve current local messages
  }
}
</script>

<template>
  <SessionHistoryDrawer
    :is-open="isHistoryOpen"
    :lecture-id="lectureInfo.lectureId"
    :group-id="lectureInfo.groupDir"
    :current-session-id="activeSessionId"
    @update:is-open="isHistoryOpen = $event"
    @select-session="handleSelectSession"
    @create-session="handleSessionCreated"
    @clear-sessions="handleClearSessions"
  />

  <component
    :is="ConceptAuthorPanel"
    v-if="ConceptAuthorPanel && aiState.conceptAction"
    :task="aiState.conceptAction"
    @close="aiState.clearConceptTask()"
  />

  <ChatContainer
    v-else
    :lecture-id="lectureInfo.lectureId"
    :lecture-title="lectureInfo.title"
    :group-id="lectureInfo.groupId"
    :current-section="currentSection"
    :selected-text="aiState.quotedText"
    :messages="difyMessages"
    :is-streaming="isStreaming || isUploading"
    :status-state="companionStatus"
    :source-label="sourceLabel"
    :can-upload="canUpload"
    :content-sharing="contentSharing"
    :direct-sharing="useByokTransport"
    @content-sharing-change="changeContentSharing"
    @close="aiState.closeSidebar()"
    @toggle-history="isHistoryOpen = !isHistoryOpen"
    @send="handleSend"
    @stop="handleStop"
    @retry="handleRetry"
    @upload-pptx="handleUploadPptx"
    @clear-selection="aiState.clearQuotedText()"
  />
</template>

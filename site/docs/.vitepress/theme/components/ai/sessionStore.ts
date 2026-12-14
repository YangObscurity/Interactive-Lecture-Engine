/**
 * sessionStore.ts — Single source of truth for AI companion sessions (P6).
 *
 * Fixes:
 *   - FE-004: Mock or failed turns are never persisted to neonRepository.
 *   - FE-006: Each session owns an isolated Dify conversation_id; creating/switching resets it.
 *   - FE-007: Turns capture { turnId, lectureId, sessionId } upfront and append messages incrementally;
 *             switching sessions or lectures aborts the in-flight stream and prevents cross-write.
 *   - FE-008: Explicit cross-lecture selection is preserved instead of overwritten by sessions[0].
 *   - FE-009: Visiting a lecture or clicking "New session" creates no premature DB row.
 *   - FE-012: Unifies activeSessionId across AiSidebar and SessionHistoryDrawer.
 */

import { ref, type Ref } from 'vue'
import { BRANDING } from '../../../site.config.mts'
import { currentLang, translate } from '../../../i18n/index.ts'
import { accessVersion } from '../../access/store'
import { subscribeSession, currentSession, type SessionState } from '../../auth/session'
import { ReclaimablePool, reclamationManager, type ReclaimableAdapter, type TrimMode } from '../../core/reclamation'
import { aiState } from './aiState'
import { showMessageToast } from './toast'
import {
  neonRepository,
  purgeEmptySessions,
  type AiMessage,
  type AiSession,
  type AppendMessageParams,
  type CreateSessionParams,
} from './neonRepository'
import type { ChatMessage } from './useDifyChat'

export interface SessionRepoLike {
  getSessions(lectureId: string, options?: { skipCache?: boolean }): Promise<AiSession[]>
  createSession(params: CreateSessionParams): Promise<AiSession>
  updateSessionTitle(sessionId: string, title: string, lectureIdHint?: string): Promise<boolean>
  getMessages(sessionId: string, options?: { skipCache?: boolean }): Promise<AiMessage[]>
  appendMessage(params: AppendMessageParams): Promise<AiMessage>
  clearSessions(lectureId: string): Promise<boolean>
  memoryStats?(): { entries: number; approxBytes: number }
  clearMemoryFallback?(): number
  trimMemoryFallback?(maxKeep?: number): number
  clearLocalCache?(): number
}

export interface TurnSnapshot {
  turnId: number
  lectureId: string
  groupId: string
  sessionId: string
  isDraft: boolean
}

export interface CommitTurnInput {
  snapshot: TurnSnapshot
  sessionTitle: string
  userMessage: ChatMessage
  assistantMessage: ChatMessage
  selectedContext?: string
  conversationId?: string
}

export interface CommitTurnResult {
  saved: boolean
  reason?: 'stale_turn' | 'error' | 'incomplete' | 'mock' | 'persist_failed'
  sessionId?: string
  errorDetail?: string
}

const GENERIC_TITLE_RE = /^(\u4f1a\u8bdd\s*\d*|\u65b0\u4f1a\u8bdd|\u65b0\u63a2\u8ba8|\u5168\u7ad9\u63a2\u8ba8\s*\d*|New session|Session\s*\d*)$/i

export function dbMessagesToChatMessages(
  dbMsgs: readonly AiMessage[],
  noSelectionLiteral: string = BRANDING.noSelectionName
): ChatMessage[] {
  return dbMsgs.map((m) => {
    const rawCtx = (m.selected_context || '').trim()
    const validCtx = rawCtx && rawCtx !== noSelectionLiteral && rawCtx !== 'None' ? rawCtx : undefined
    return {
      id: m.id,
      role: m.role,
      content: m.content,
      selectedText: validCtx,
      createdAt: new Date(m.created_at).getTime(),
    }
  })
}

export interface CompanionSessionStore {
  activeSessionId: Ref<string>
  activeLectureId: Ref<string>
  sessions: Ref<AiSession[]>
  draftSession: Ref<AiSession | null>
  ownerSwitchVersion: Ref<number>
  getConversationId(sessionId: string): string
  setConversationId(sessionId: string, conversationId: string): void
  registerAbort(abortFn: (() => void) | null): void
  abortActiveStream(): void
  markExplicitSelection(session: AiSession): void
  loadForLecture(lectureId: string): Promise<{ sessionId: string; messages: AiMessage[] }>
  selectSession(sessionId: string): Promise<AiMessage[]>
  startNewDraft(lectureId: string, groupId: string, title: string): AiSession
  beginTurn(lectureId: string, groupId: string, fallbackTitle: string): TurnSnapshot
  isTurnCurrent(snapshot: TurnSnapshot): boolean
  commitTurn(input: CommitTurnInput): Promise<CommitTurnResult>
  clearLecture(lectureId: string): Promise<void>
}

export interface SessionStoreOptions {
  purgeOnFirstLoad?: boolean
  maxEntries?: number
  registerPool?: boolean
  subscribeSession?: (listener: (s: SessionState) => void) => () => void
  getInitialSession?: () => SessionState
  now?: () => number
}

interface SessionPoolEntry {
  persisted: boolean
  conversationId?: string
}

const DEFAULT_SESSION_POOL_CAP = 50

export function createSessionStore(
  repo: SessionRepoLike = neonRepository,
  options: SessionStoreOptions = {}
): CompanionSessionStore {
  const activeSessionId = ref<string>('')
  const activeLectureId = ref<string>('')
  const sessions = ref<AiSession[]>([])
  const draftSession = ref<AiSession | null>(null)

  const maxEntries = options.maxEntries ?? DEFAULT_SESSION_POOL_CAP
  const sessionPool = new ReclaimablePool<string, SessionPoolEntry>({
    id: 'ai.sessions',
    maxEntries,
    sizeOf: (v, k) => (k.length + (v.conversationId?.length ?? 0)) * 2,
    now: options.now,
  })
  sessionPool.setAccessEpoch(accessVersion())

  const shouldRegisterPool = options.registerPool ?? repo === neonRepository
  const subSession = options.subscribeSession ?? (shouldRegisterPool ? subscribeSession : undefined)
  const initialSessionReader =
    options.getInitialSession ?? (shouldRegisterPool && !options.subscribeSession ? currentSession : undefined)

  const persistedSessionIds = new Set<string>()
  const ownerSwitchVersion = ref(0)
  let pendingExplicitSession: AiSession | null = null
  let currentTurnId = 0
  let abortedTurnId = 0
  let loadSeq = 0
  let abortStreamCallback: (() => void) | null = null
  let initialPurgeDone = options.purgeOnFirstLoad === false
  let lastOwnerKey: string | null = initialSessionReader ? ownerKeyOf(initialSessionReader()) : null
  let forceSkipCacheNextLoad = false
  let hasPreAuthActivity = false

  function notePreAuthActivity(): void {
    if (lastOwnerKey === null) {
      hasPreAuthActivity = true
    }
  }

  function isPersistedSession(sessionId: string): boolean {
    if (!sessionId) return false
    return persistedSessionIds.has(sessionId) || sessions.value.some((s) => s.id === sessionId)
  }

  function markPersistedSession(sessionId: string): void {
    if (!sessionId) return
    persistedSessionIds.add(sessionId)
    const prev = sessionPool.peek(sessionId)
    sessionPool.set(sessionId, { persisted: true, conversationId: prev?.conversationId })
  }

  function syncGlobalSessionId(id: string): void {
    activeSessionId.value = id
    aiState.currentSessionId = id
  }

  function registerAbort(abortFn: (() => void) | null): void {
    abortStreamCallback = abortFn
  }

  function abortActiveStream(): void {
    abortedTurnId = currentTurnId
    if (abortStreamCallback) {
      abortStreamCallback()
    }
  }

  function ownerKeyOf(s: SessionState): string | null {
    if (s.status === 'authenticated') return `user:${s.user.id}`
    if (s.status === 'anonymous' && s.source === 'server') return 'anon'
    return null
  }

  function clearForOwnerSwitch(): void {
    loadSeq += 1
    abortActiveStream()
    persistedSessionIds.clear()
    sessionPool.clear('access')
    sessions.value = []
    draftSession.value = null
    pendingExplicitSession = null
    syncGlobalSessionId('')
    if (repo.clearLocalCache) {
      repo.clearLocalCache()
    } else {
      repo.clearMemoryFallback?.()
    }
    forceSkipCacheNextLoad = true
    ownerSwitchVersion.value += 1
  }

  if (subSession) {
    subSession((s) => {
      const nextOwner = ownerKeyOf(s)
      if (nextOwner === null) return
      if (lastOwnerKey === null) {
        if (hasPreAuthActivity) {
          clearForOwnerSwitch()
        }
        lastOwnerKey = nextOwner
        hasPreAuthActivity = false
        return
      }
      if (nextOwner !== lastOwnerKey) {
        clearForOwnerSwitch()
        lastOwnerKey = nextOwner
      }
    })
  }

  if (shouldRegisterPool) {
    const adapter: ReclaimableAdapter = {
      id: 'ai.sessions',
      stats: () => {
        const base = sessionPool.stats()
        const fb = repo.memoryStats?.() ?? { entries: 0, approxBytes: 0 }
        return {
          ...base,
          approxBytes: base.approxBytes + fb.approxBytes,
          memoryFallbackEntries: fb.entries,
          memoryFallbackBytes: fb.approxBytes,
        }
      },
      trim(mode: TrimMode): number {
        if (mode === 'all' || mode === 'access') {
          const cleared = sessionPool.clear(mode === 'access' ? 'access' : 'trim')
          const fbCleared = repo.clearMemoryFallback?.() ?? 0
          return cleared + fbCleared
        }
        if (mode === 'idle') {
          return (
            sessionPool.pruneExpired() +
            sessionPool.trimTo(Math.min(10, maxEntries), 'trim') +
            (repo.trimMemoryFallback?.(16) ?? 0)
          )
        }
        return sessionPool.pruneExpired()
      },
      onAccessChange(nextEpoch: number): void {
        sessionPool.setAccessEpoch(nextEpoch)
      },
    }
    reclamationManager.register(adapter)
  }

  function getConversationId(sessionId: string): string {
    return sessionPool.get(sessionId)?.conversationId || ''
  }

  function setConversationId(sessionId: string, convId: string): void {
    notePreAuthActivity()
    if (!sessionId) return
    const prev = sessionPool.peek(sessionId)
    if (convId) {
      sessionPool.set(sessionId, { persisted: prev?.persisted ?? false, conversationId: convId })
    } else if (prev?.persisted) {
      sessionPool.set(sessionId, { persisted: true })
    } else {
      sessionPool.delete(sessionId)
    }
  }

  function markExplicitSelection(sess: AiSession): void {
    notePreAuthActivity()
    pendingExplicitSession = sess
    syncGlobalSessionId(sess.id)
  }

  async function loadForLecture(lectureId: string): Promise<{ sessionId: string; messages: AiMessage[] }> {
    notePreAuthActivity()
    const seq = ++loadSeq
    const normalized = lectureId || 'global'
    const skipCache = forceSkipCacheNextLoad
    forceSkipCacheNextLoad = false
    const readOpts = skipCache ? { skipCache: true } : undefined
    if (activeLectureId.value && activeLectureId.value.toLowerCase() !== normalized.toLowerCase()) {
      abortActiveStream()
    }
    activeLectureId.value = normalized
    draftSession.value = null

    if (!initialPurgeDone) {
      initialPurgeDone = true
      try {
        purgeEmptySessions(activeSessionId.value || undefined)
      } catch {
        // ignore purge error
      }
    }

    const list = await repo.getSessions(normalized, readOpts)
    if (seq !== loadSeq) {
      return { sessionId: '', messages: [] }
    }
    sessions.value = list
    for (const s of list) {
      markPersistedSession(s.id)
    }

    // Preserve explicit cross-lecture selection (FE-008)
    const explicit = pendingExplicitSession
    if (explicit && explicit.lecture_id.toLowerCase() === normalized.toLowerCase()) {
      pendingExplicitSession = null
      markPersistedSession(explicit.id)
      syncGlobalSessionId(explicit.id)
      const msgs = await repo.getMessages(explicit.id, readOpts)
      if (seq !== loadSeq) {
        return { sessionId: '', messages: [] }
      }
      return { sessionId: explicit.id, messages: msgs }
    }
    if (!explicit && sessions.value.length > 0) {
      const target = sessions.value[0]!
      // Re-promote selected active session so lists > maxEntries never evict target before beginTurn
      markPersistedSession(target.id)
      syncGlobalSessionId(target.id)
      const msgs = await repo.getMessages(target.id, readOpts)
      if (seq !== loadSeq) {
        return { sessionId: '', messages: [] }
      }
      return { sessionId: target.id, messages: msgs }
    }

    // Lazy session guarantee (FE-009): never pre-create an empty DB session on visit
    if (!explicit) {
      syncGlobalSessionId('')
    }
    return { sessionId: activeSessionId.value, messages: [] }
  }

  async function selectSession(sessionId: string): Promise<AiMessage[]> {
    notePreAuthActivity()
    const readOpts = forceSkipCacheNextLoad ? { skipCache: true } : undefined
    if (activeSessionId.value && activeSessionId.value !== sessionId) {
      abortActiveStream()
    }
    draftSession.value = null
    syncGlobalSessionId(sessionId)
    markPersistedSession(sessionId)
    return repo.getMessages(sessionId, readOpts)
  }

  function startNewDraft(lectureId: string, groupId: string, title: string): AiSession {
    notePreAuthActivity()
    abortActiveStream()
    const id = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const now = new Date().toISOString()
    const draft: AiSession = {
      id,
      lecture_id: lectureId || 'global',
      group_id: groupId || 'general',
      title,
      is_archived: false,
      created_at: now,
      updated_at: now,
    }
    draftSession.value = draft
    setConversationId(id, '')
    syncGlobalSessionId(id)
    return draft
  }

  function beginTurn(lectureId: string, groupId: string, fallbackTitle: string): TurnSnapshot {
    notePreAuthActivity()
    currentTurnId += 1
    const lec = lectureId || 'global'
    let sessId = activeSessionId.value
    let isDraft = false

    if (!sessId) {
      const id = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      const now = new Date().toISOString()
      draftSession.value = {
        id,
        lecture_id: lec,
        group_id: groupId || 'general',
        title: fallbackTitle,
        is_archived: false,
        created_at: now,
        updated_at: now,
      }
      sessId = id
      syncGlobalSessionId(id)
      isDraft = true
    } else if (!isPersistedSession(sessId)) {
      isDraft = true
    }

    return {
      turnId: currentTurnId,
      lectureId: lec,
      groupId: groupId || 'general',
      sessionId: sessId,
      isDraft,
    }
  }

  function isTurnCurrent(snapshot: TurnSnapshot): boolean {
    if (abortedTurnId >= snapshot.turnId) return false
    if (currentTurnId !== snapshot.turnId) return false
    if (activeLectureId.value.toLowerCase() !== snapshot.lectureId.toLowerCase()) return false
    if (activeSessionId.value !== snapshot.sessionId) return false
    return true
  }

  async function commitTurn(input: CommitTurnInput): Promise<CommitTurnResult> {
    const { snapshot, sessionTitle, userMessage, assistantMessage, selectedContext, conversationId } = input
    if (!isTurnCurrent(snapshot)) {
      return { saved: false, reason: 'stale_turn' }
    }
    if (assistantMessage.isMock) {
      return { saved: false, reason: 'mock' }
    }
    if (assistantMessage.isIncomplete) {
      return { saved: false, reason: 'incomplete' }
    }
    if (assistantMessage.isError) {
      return { saved: false, reason: 'error' }
    }

    const sessId = snapshot.sessionId
    try {
      if (!isPersistedSession(sessId)) {
        const created = await repo.createSession({
          id: sessId,
          lecture_id: snapshot.lectureId,
          group_id: snapshot.groupId,
          title: sessionTitle,
        })
        markPersistedSession(created.id)
        sessions.value = [created, ...sessions.value.filter((s) => s.id !== created.id)]
        draftSession.value = null
      } else {
        const existing = sessions.value.find((s) => s.id === sessId)
        if (existing && (!existing.title || GENERIC_TITLE_RE.test(existing.title.trim())) && sessionTitle) {
          existing.title = sessionTitle
          void repo.updateSessionTitle(sessId, sessionTitle, snapshot.lectureId).catch(() => {})
        }
      }

      if (conversationId) {
        setConversationId(sessId, conversationId)
      }

      // Incremental save: persist only the completed turn's user + assistant messages (FE-007)
      await repo.appendMessage({
        id: userMessage.id,
        session_id: sessId,
        role: 'user',
        content: userMessage.content,
        selected_context: selectedContext || null,
      })
      await repo.appendMessage({
        id: assistantMessage.id,
        session_id: sessId,
        role: 'assistant',
        content: assistantMessage.content,
      })

      return { saved: true, sessionId: sessId }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err || 'unknown')
      showMessageToast(translate(currentLang(), 'ai.errPersistFailed', { detail }))
      return { saved: false, reason: 'persist_failed', errorDetail: detail }
    }
  }

  async function clearLecture(lectureId: string): Promise<void> {
    abortActiveStream()
    const normalized = lectureId || 'global'
    try {
      await repo.clearSessions(normalized)
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err || 'unknown')
      showMessageToast(translate(currentLang(), 'ai.errPersistFailed', { detail }))
      throw err
    }
    for (const s of sessions.value) {
      persistedSessionIds.delete(s.id)
      sessionPool.delete(s.id)
    }
    sessions.value = []
    draftSession.value = null
    syncGlobalSessionId('')
  }

  return {
    activeSessionId,
    activeLectureId,
    sessions,
    draftSession,
    ownerSwitchVersion,
    getConversationId,
    setConversationId,
    registerAbort,
    abortActiveStream,
    markExplicitSelection,
    loadForLecture,
    selectSession,
    startNewDraft,
    beginTurn,
    isTurnCurrent,
    commitTurn,
    clearLecture,
  }
}

export const companionSessionStore = createSessionStore()

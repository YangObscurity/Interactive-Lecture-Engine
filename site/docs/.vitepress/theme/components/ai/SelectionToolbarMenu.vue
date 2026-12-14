<script setup lang="ts">
/**
 * SelectionToolbarMenu.vue — Lazy-loaded floating popover for SelectionToolbar.
 * Loaded only on first non-collapsed text selection inside `.vp-doc` (or when made visible).
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useT } from '../../../i18n/useT.ts'
import { actionsForSurface, normalizePromptLang } from '../../../prompts/companion.ts'
import { companionPromptsRef } from '../../../prompts/store.ts'
import { ICONS } from './icons'
import { aiState } from './aiState'
import type { ConceptListItem } from './conceptAuthorClient'

export interface SelectionRectSnapshot {
  top: number
  left: number
  bottom: number
  width: number
}

export interface SelectionContextMeta {
  sectionHeading: string
  beforeContext: string
  afterContext: string
  lecturePath: string
  conceptSlug: string
}

const props = defineProps<{
  visible: boolean
  selectedText: string
  rect: SelectionRectSnapshot
  meta: SelectionContextMeta
}>()

const emit = defineEmits<{
  (e: 'hide'): void
  (e: 'ask-ai', selectedText: string): void
  (e: 'quick-action', payload: { actionId: string; selectedText: string }): void
}>()

const { t, lang } = useT()

const isMounted = ref(false)
const toolbarRef = ref<HTMLElement | null>(null)
const coords = ref<{ top: number; left: number }>({ top: 0, left: 0 })

const isLocalAuthor = ref(false)
const devConcepts = ref<ConceptListItem[]>([])
let normalizeConceptFn: ((value: string) => string) | null = null

const quickActionButtons = computed(() => {
  const pLang = normalizePromptLang(lang.value)
  return actionsForSurface(companionPromptsRef.value, 'menu').map((action) => ({
    id: action.id,
    label: action.label[pLang],
  }))
})

const matchingExistingConcepts = computed<ConceptListItem[]>(() => {
  if (!isLocalAuthor.value || props.meta.conceptSlug || !normalizeConceptFn) return []
  const needle = normalizeConceptFn(props.selectedText)
  if (!needle) return []
  const matched: ConceptListItem[] = []
  const seenSlugs = new Set<string>()
  for (const c of devConcepts.value) {
    if (c.status && c.status !== 'published') continue
    if (seenSlugs.has(c.slug)) continue
    const names = [c.term, c.english, ...(c.aliases ?? [])]
    if (names.some((n) => normalizeConceptFn!(n) === needle)) {
      seenSlugs.add(c.slug)
      matched.push(c)
    }
  }
  return matched
})

const matchingExistingConcept = computed<ConceptListItem | null>(() => matchingExistingConcepts.value[0] ?? null)

const toolbarStyle = computed(() => ({
  top: `${coords.value.top}px`,
  left: `${coords.value.left}px`,
}))

function computeCoordsFromRect(r: SelectionRectSnapshot): void {
  if (typeof window === 'undefined') return
  const tbWidth = toolbarRef.value?.offsetWidth || 340
  const tbHeight = toolbarRef.value?.offsetHeight || 36
  let top = r.top - tbHeight - 8
  if (top < 8) {
    top = r.bottom + 8
  }
  const padding = 12
  let left = r.left + r.width / 2 - tbWidth / 2
  const maxLeft = window.innerWidth - tbWidth - padding
  left = Math.max(padding, Math.min(maxLeft, left))
  coords.value = {
    top: Math.round(top),
    left: Math.round(left),
  }
}

watch(
  [() => props.visible, () => props.rect],
  ([vis, rect]) => {
    if (!vis) return
    computeCoordsFromRect(rect)
    void nextTick(() => {
      if (toolbarRef.value && props.visible) {
        computeCoordsFromRect(props.rect)
      }
    })
  },
  { immediate: true },
)

const onPointerDown = (event: PointerEvent) => {
  if (!props.visible) return
  const target = event.target as Node | null
  if (target && toolbarRef.value && toolbarRef.value.contains(target)) {
    return
  }
  emit('hide')
}

watch(
  () => props.visible,
  (vis) => {
    if (typeof document === 'undefined') return
    if (vis) {
      document.addEventListener('pointerdown', onPointerDown)
    } else {
      document.removeEventListener('pointerdown', onPointerDown)
    }
  },
  { immediate: true },
)

const onAskAi = () => {
  const text = props.selectedText
  if (!text) return
  emit('ask-ai', text)
  aiState.openSidebar(text)
  emit('hide')
}

const onQuickAction = (actionId: string) => {
  const text = props.selectedText
  if (!text) return
  emit('quick-action', { actionId, selectedText: text })
  aiState.dispatchAction(actionId, text)
  emit('hide')
}

const onConceptAction = (mode: 'create' | 'attach' | 'edit' | 'supplement' | 'delete') => {
  const text = props.selectedText
  if (!text || !isLocalAuthor.value) return
  const targetSlug =
    mode === 'edit' || mode === 'delete'
      ? props.meta.conceptSlug
      : mode === 'attach'
        ? matchingExistingConcept.value?.slug
        : mode === 'supplement' && matchingExistingConcepts.value.length === 1
          ? matchingExistingConcept.value?.slug
          : undefined
  aiState.openConceptTask({
    mode,
    selectedText: text,
    ...(targetSlug ? { targetSlug } : {}),
    lecturePath: props.meta.lecturePath,
    sectionHeading: props.meta.sectionHeading,
    beforeContext: props.meta.beforeContext,
    afterContext: props.meta.afterContext,
  })
  emit('hide')
}

const onToolbarKeyDown = (event: KeyboardEvent) => {
  if (event.key === 'Escape') {
    emit('hide')
  }
}

const refreshDevConceptCatalog = async () => {
  if (!import.meta.env.DEV) return
  const [{ probeLocalAuthorSession, fetchDevConceptsList }, { normalizeConceptName }] = await Promise.all([
    import('./conceptAuthorClient'),
    import('../../../concepts/names.ts'),
  ])
  normalizeConceptFn = normalizeConceptName
  const session = await probeLocalAuthorSession()
  isLocalAuthor.value = session.isLocalAuthor
  if (session.isLocalAuthor) {
    devConcepts.value = await fetchDevConceptsList()
  }
}

onMounted(() => {
  isMounted.value = true
  if (import.meta.env.DEV) {
    void refreshDevConceptCatalog()
  }
  if (props.visible) {
    void nextTick(() => computeCoordsFromRect(props.rect))
  }
})

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('pointerdown', onPointerDown)
  }
})
</script>

<template>
  <Teleport to="body" v-if="isMounted">
    <Transition name="ai-pill-fade">
      <div
        v-if="visible"
        ref="toolbarRef"
        class="ai-selection-toolbar"
        :style="toolbarStyle"
        role="toolbar"
        :aria-label="t('ai.askAiToolbarAria')"
        @keydown="onToolbarKeyDown"
      >
        <button
          type="button"
          class="ai-toolbar-btn is-primary-trigger"
          data-ai-toolbar-ask
          @mousedown.prevent
          @click="onAskAi"
          :title="t('ai.askAiTitle')"
        >
          <span class="ai-toolbar-icon" aria-hidden="true" v-html="ICONS.pulseTrigger"></span>
          <span class="ai-toolbar-label">{{ t('ai.askAi') }}</span>
        </button>
        <span v-if="quickActionButtons.length > 0" class="ai-toolbar-sep" aria-hidden="true"></span>
        <button
          v-for="action in quickActionButtons"
          :key="action.id"
          type="button"
          class="ai-toolbar-btn"
          :data-ai-toolbar-action="action.id"
          @mousedown.prevent
          @click="onQuickAction(action.id)"
          :title="action.label"
        >
          <span class="ai-toolbar-label">{{ action.label }}</span>
        </button>
        <template v-if="isLocalAuthor">
          <span class="ai-toolbar-sep" aria-hidden="true"></span>
          <template v-if="meta.conceptSlug">
            <button
              type="button"
              class="ai-toolbar-btn"
              data-ai-toolbar-concept="edit"
              @mousedown.prevent
              @click="onConceptAction('edit')"
            >
              <span class="ai-toolbar-label">{{ t('ai.conceptEditBtn') }}</span>
            </button>
            <button
              type="button"
              class="ai-toolbar-btn"
              data-ai-toolbar-concept="delete"
              @mousedown.prevent
              @click="onConceptAction('delete')"
            >
              <span class="ai-toolbar-label">{{ t('ai.conceptDeleteBtn') }}</span>
            </button>
          </template>
          <template v-else>
            <button
              v-if="matchingExistingConcept"
              type="button"
              class="ai-toolbar-btn"
              data-ai-toolbar-concept="attach"
              @mousedown.prevent
              @click="onConceptAction('attach')"
            >
              <span class="ai-toolbar-label">{{ t('ai.conceptAttachBtn', { term: matchingExistingConcept.term }) }}</span>
            </button>
            <button
              v-if="matchingExistingConcept"
              type="button"
              class="ai-toolbar-btn"
              data-ai-toolbar-concept="supplement"
              @mousedown.prevent
              @click="onConceptAction('supplement')"
            >
              <span class="ai-toolbar-label">{{ t('ai.conceptSupplementBtn') }}</span>
            </button>
            <button
              type="button"
              class="ai-toolbar-btn"
              data-ai-toolbar-concept="create"
              @mousedown.prevent
              @click="onConceptAction('create')"
            >
              <span class="ai-toolbar-label">{{ t('ai.conceptCreateBtn') }}</span>
            </button>
          </template>
        </template>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ai-selection-toolbar {
  position: fixed;
  z-index: 1000;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  max-width: calc(100vw - 24px);
  gap: 4px;
  padding: 4px 6px;
  border-radius: var(--lec-radius-2);
  background: var(--lec-surface);
  border: var(--lec-line-hair) solid var(--lec-border);
  user-select: none;
  pointer-events: auto;
  transform: translate3d(0, 0, 0);
}

.ai-toolbar-sep {
  width: 1px;
  height: 16px;
  background: var(--lec-border);
  flex-shrink: 0;
}

.ai-toolbar-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: var(--lec-radius-1);
  font-family: var(--lec-font-heading);
  font-size: 12px;
  font-weight: 500;
  color: var(--lec-text);
  background: transparent;
  border: var(--lec-line-hair) solid transparent;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color var(--lec-dur-fast) var(--lec-ease-out),
    color var(--lec-dur-fast) var(--lec-ease-out),
    border-color var(--lec-dur-fast) var(--lec-ease-out),
    transform var(--lec-dur-instant) var(--lec-ease-out);
  line-height: 1.2;
}

.ai-toolbar-btn:hover {
  color: var(--lec-accent);
  background: var(--lec-accent-tint);
  border-color: var(--lec-accent);
}

.ai-toolbar-btn:focus-visible {
  outline: 2px solid var(--lec-accent);
  outline-offset: 2px;
}

[data-lec-theme='datasheet'] .ai-selection-toolbar {
  border-radius: var(--lec-radius-1);
  border-top: var(--lec-line-heavy) solid var(--lec-text);
}

[data-lec-theme='datasheet'] .ai-toolbar-btn {
  font-family: var(--lec-font-mono);
  font-size: 11.5px;
}

.ai-toolbar-btn:active {
  transform: scale(0.96);
}

.ai-toolbar-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--lec-accent);
  flex-shrink: 0;
}

.ai-toolbar-icon :deep(svg) {
  display: block;
}

.ai-toolbar-label {
  display: inline-block;
  line-height: 1;
}

/* 动效过渡 */
.ai-pill-fade-enter-active {
  transition:
    opacity var(--lec-dur-fast) var(--lec-ease-out),
    transform var(--lec-dur-fast) var(--lec-ease-out);
}

.ai-pill-fade-leave-active {
  transition:
    opacity var(--lec-dur-instant) var(--lec-ease-snap),
    transform var(--lec-dur-instant) var(--lec-ease-snap);
  pointer-events: none;
}

.ai-pill-fade-enter-from,
.ai-pill-fade-leave-to {
  opacity: 0;
  transform: translateY(var(--lec-dist-sm)) scale(0.96);
}
</style>

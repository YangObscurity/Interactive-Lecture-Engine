<script setup lang="ts">
/**
 * SelectionToolbar.vue — Lightweight selection listener shell for `.vp-doc`.
 * Defers loading `SelectionToolbarMenu.vue` (and dev-only `conceptAuthorClient`) until
 * the first non-collapsed text selection inside `.vp-doc`.
 */
import { defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import type { SelectionContextMeta, SelectionRectSnapshot } from './SelectionToolbarMenu.vue'

const SelectionToolbarMenu = defineAsyncComponent(() => import('./SelectionToolbarMenu.vue'))

interface Props {
  /** 限定触发选区的容器选择器，默认 .vp-doc */
  targetSelector?: string
}

const props = withDefaults(defineProps<Props>(), {
  targetSelector: '.vp-doc',
})

const emit = defineEmits<{
  (e: 'ask-ai', selectedText: string): void
  (e: 'quick-action', payload: { actionId: string; selectedText: string }): void
}>()

const visible = ref(false)
const selectedText = ref('')
const selectionRect = ref<SelectionRectSnapshot>({ top: 0, left: 0, bottom: 0, width: 0 })
const selectionMeta = ref<SelectionContextMeta>({
  sectionHeading: '',
  beforeContext: '',
  afterContext: '',
  lecturePath: '',
  conceptSlug: '',
})

defineExpose({ visible })

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let rafId: number | null = null

const hide = () => {
  if (visible.value) {
    visible.value = false
  }
}

function extractDevSelectionContext(range: Range, docContainer: Element): void {
  if (!import.meta.env.DEV) return
  const startNode = range.startContainer
  const startEl = startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as Element)
      : range.endContainer.parentElement
  const linkEl = startEl?.closest('a.lec-term') ?? endEl?.closest('a.lec-term') ?? null
  let foundSlug = linkEl?.getAttribute('data-concept') ?? ''
  if (!foundSlug) {
    const insideLink = Array.from(docContainer.querySelectorAll('a.lec-term')).find((a) => range.intersectsNode(a))
    if (insideLink) foundSlug = insideLink.getAttribute('data-concept') ?? ''
  }

  let sectionHeading = ''
  const blockEl = startEl?.closest('p, li, td, th, blockquote') ?? startEl
  const headings = Array.from(docContainer.querySelectorAll('h2, h3, h4'))
  for (const h of headings) {
    if (blockEl && (h.compareDocumentPosition(blockEl) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      sectionHeading = (h.textContent ?? '').replace(/\u200b/g, '').trim()
    }
  }

  let beforeContext = ''
  let afterContext = ''
  if (blockEl && typeof document !== 'undefined') {
    try {
      const preRange = document.createRange()
      preRange.selectNodeContents(blockEl)
      preRange.setEnd(range.startContainer, range.startOffset)
      beforeContext = preRange.toString().slice(-40)

      const postRange = document.createRange()
      postRange.selectNodeContents(blockEl)
      postRange.setStart(range.endContainer, range.endOffset)
      afterContext = postRange.toString().slice(0, 40)
    } catch {
      // ignore cross-container range extraction edge cases
    }
  }

  selectionMeta.value = {
    conceptSlug: foundSlug,
    sectionHeading,
    beforeContext,
    afterContext,
    lecturePath: typeof window !== 'undefined' ? window.location.pathname : '',
  }
}

const updatePosition = () => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hide()
    return
  }

  const range = sel.getRangeAt(0)
  const commonNode = range.commonAncestorContainer
  const containerEl =
    commonNode.nodeType === Node.ELEMENT_NODE ? (commonNode as Element) : commonNode.parentElement

  if (!containerEl) {
    hide()
    return
  }

  const docContainer = containerEl.closest(props.targetSelector)
  if (!docContainer) {
    hide()
    return
  }

  if (
    containerEl.closest('.ai-selection-toolbar') ||
    containerEl.closest('.ai-sidebar') ||
    containerEl.closest('input, textarea, [contenteditable="true"]')
  ) {
    hide()
    return
  }

  const text = sel.toString().trim()
  if (!text) {
    hide()
    return
  }

  if (import.meta.env.DEV) {
    extractDevSelectionContext(range, docContainer)
  }

  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    hide()
    return
  }

  if (rect.bottom < 0 || rect.top > window.innerHeight) {
    hide()
    return
  }

  selectionRect.value = {
    top: rect.top,
    left: rect.left,
    bottom: rect.bottom,
    width: rect.width,
  }
  selectedText.value = text
  visible.value = true
}

const onSelectionChange = () => {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
  }
  debounceTimer = setTimeout(() => {
    updatePosition()
  }, 150)
}

const onScrollOrResize = () => {
  if (!visible.value || rafId !== null) return
  rafId = requestAnimationFrame(() => {
    rafId = null
    if (visible.value) {
      updatePosition()
    }
  })
}

watch(visible, (vis) => {
  if (typeof window === 'undefined') return
  if (vis) {
    window.addEventListener('scroll', onScrollOrResize, { passive: true })
    window.addEventListener('resize', onScrollOrResize, { passive: true })
  } else {
    window.removeEventListener('scroll', onScrollOrResize)
    window.removeEventListener('resize', onScrollOrResize)
  }
})

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('selectionchange', onSelectionChange)
  }
})

onUnmounted(() => {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('selectionchange', onSelectionChange)
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', onScrollOrResize)
    window.removeEventListener('resize', onScrollOrResize)
  }
})
</script>

<template>
  <SelectionToolbarMenu
    v-if="visible"
    :visible="visible"
    :selected-text="selectedText"
    :rect="selectionRect"
    :meta="selectionMeta"
    @hide="hide"
    @ask-ai="emit('ask-ai', $event)"
    @quick-action="emit('quick-action', $event)"
  />
</template>

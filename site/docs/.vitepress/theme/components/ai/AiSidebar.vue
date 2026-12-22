<script setup lang="ts">
/**
 * AiSidebar.vue — Lightweight synchronous shell for the AI companion sidebar.
 * Keeps `.ai-trigger-tab` + `<AiSidebarShell>` synchronous while deferring
 * `AiSidebarBody.vue` (sessions, chat container, MarkdownRenderer/Shiki/KaTeX) until opened.
 */
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { aiState } from './aiState'
import { BYOK_CHANGED_EVENT } from './byokClient'
import AiSidebarShell from './AiSidebarShell.vue'

const AiSidebarBody = defineAsyncComponent(() => import('./AiSidebarBody.vue'))

defineOptions({
  name: 'AiSidebar',
})

const isBodyStreaming = ref(false)
const shouldMountBody = computed(() => aiState.isOpen || isBodyStreaming.value)

// The synchronous shell owns queued actions even before the lazy body exists.
const cancelPendingAction = () => { aiState.consumePendingAction() }
watch(() => aiState.isOpen, (open) => {
  if (!open) cancelPendingAction()
}, { flush: 'sync' })
onMounted(() => {
  window.addEventListener(BYOK_CHANGED_EVENT, cancelPendingAction)
})
onUnmounted(() => {
  window.removeEventListener(BYOK_CHANGED_EVENT, cancelPendingAction)
  cancelPendingAction()
})
</script>

<template>
  <div class="ai-assistant-root">
    <AiSidebarShell>
      <template v-if="shouldMountBody" #default>
        <AiSidebarBody @streaming-change="isBodyStreaming = $event" />
      </template>
    </AiSidebarShell>
  </div>
</template>

<style scoped>
.ai-assistant-root {
  position: relative;
  z-index: 65; /* 桌面端高于正文与局部导航、仍严格低于 VPNav (z-index: 100) */
}
@media (max-width: 1199px) {
  .ai-assistant-root {
    z-index: 200; /* 移动端全屏抽屉与唤出条置顶（FE-020） */
  }
}
</style>

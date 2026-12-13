<script setup lang="ts">
/**
 * LectureExportButton.vue — Lightweight synchronous trigger shell for LectureExportMenu.
 * Renders only `v-if="isLecture"` trigger button synchronously; defers `@page` print CSS
 * generator & `html-to-image` fallback (`LectureExportMenu.vue`) until first menu open.
 */
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { useRoute } from 'vitepress'
import { useT } from '../../i18n/useT.ts'
import { splitLocale } from '../core/route'
import { getLocaleKeys } from '../core/locales'

const LectureExportMenu = defineAsyncComponent(() => import('./LectureExportMenu.vue'))

const route = useRoute()
const { t } = useT()

// 讲义页面路由判定（结构判据，解耦具体课程组代号）。
// 非根语言页（/en/...）不显示导出：静态产物按根语言路径预生成，译文导出以后再做（P2d）。
const isLecture = computed(() => {
  const p = route.path || ''
  if (splitLocale(p, getLocaleKeys()).locale !== null) return false
  return /\/[^/]+\/L\d+(?:\.html)?\/?$/i.test(p)
})

const isOpen = ref(false)
const isExporting = ref(false)
const hasToast = ref(false)
const exportProgressText = ref('')
const exportBtnRef = ref<HTMLButtonElement | null>(null)
const dropdownRef = ref<HTMLElement | null>(null)

function toggleMenu(): void {
  if (isExporting.value) return
  isOpen.value = !isOpen.value
}

function handleClose(restoreFocus = false): void {
  isOpen.value = false
  if (restoreFocus) {
    exportBtnRef.value?.focus()
  }
}

watch(
  () => route.path,
  () => {
    isOpen.value = false
    isExporting.value = false
    hasToast.value = false
    exportProgressText.value = ''
  }
)
</script>

<template>
  <div v-if="isLecture" ref="dropdownRef" class="lecture-export-wrapper">
    <button
      ref="exportBtnRef"
      type="button"
      class="lecture-export-btn"
      :class="{
        'is-loading': isExporting,
        'is-active': isOpen,
      }"
      :title="isExporting ? exportProgressText : t('export.button.title')"
      :aria-expanded="isOpen"
      :disabled="isExporting"
      aria-haspopup="menu"
      aria-controls="lecture-export-menu"
      :aria-label="t('export.button.aria')"
      @click="toggleMenu"
    >
      <span class="export-icon">
        <svg
          v-if="isExporting"
          class="spin-icon"
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <circle cx="12" cy="12" r="10" stroke-opacity="0.25" />
          <path d="M12 2a10 10 0 0 1 10 10" stroke-linecap="round" />
        </svg>
        <svg
          v-else
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </span>
      <span class="export-text">
        {{ isExporting ? t('export.button.busy') : t('export.button.label') }}
      </span>
      <span class="export-chevron">
        <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </span>
    </button>

    <LectureExportMenu
      v-if="isOpen || isExporting || hasToast"
      :is-open="isOpen"
      :wrapper-el="dropdownRef"
      @close="handleClose"
      @update:exporting="isExporting = $event"
      @update:progress-text="exportProgressText = $event"
      @update:toast-visible="hasToast = $event"
    />
  </div>
</template>

<style scoped>
.lecture-export-wrapper {
  position: relative;
  display: inline-flex;
  align-items: center;
  z-index: 20;
}

.lecture-export-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  cursor: pointer;
  transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  white-space: nowrap;
}

.lecture-export-btn:hover {
  color: var(--vp-c-text-1);
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-bg-elv);
}

.lecture-export-btn:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}

.lecture-export-btn.is-loading {
  cursor: wait;
  opacity: 0.85;
}

.export-icon {
  display: flex;
  align-items: center;
  justify-content: center;
}

.export-chevron {
  display: flex;
  align-items: center;
  opacity: 0.6;
  margin-left: 1px;
  transition: transform 0.2s;
}

.lecture-export-btn.is-active .export-chevron {
  transform: rotate(180deg);
}

.spin-icon {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  100% {
    transform: rotate(360deg);
  }
}

@media (min-width: 768px) and (max-width: 1023px) {
  .export-text,
  .export-chevron {
    display: none;
  }
  .lecture-export-btn {
    gap: 0;
    padding-left: 8px;
    padding-right: 8px;
  }
}

@media (max-width: 767px) {
  .export-text,
  .export-chevron {
    display: none;
  }
  /* S6Y F6 (audit-spec #27, decision 1): same 36x36 icon button as the settings button (ReaderSettingsPanel.vue) */
  .lecture-export-btn {
    width: 36px;
    height: 36px;
    padding: 0;
    justify-content: center;
    gap: 0;
    border-color: var(--lec-border);
    border-radius: var(--lec-radius-1);
    background: var(--lec-surface);
    color: var(--lec-text-muted);
  }
}
</style>

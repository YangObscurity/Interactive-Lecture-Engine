<script setup lang="ts">
/**
 * ReaderSettingsPanel.vue — Lightweight synchronous trigger shell for ReaderSettingsDialog.
 * Preserves the exact navbar trigger button geometry (36x36 on mobile) and synchronous
 * committed appearance sync, while lazy-loading ReaderSettingsDialog.vue only on open.
 */
import { defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useData } from 'vitepress'
import { THEME_RUNTIME } from 'virtual:lecture-theme'
import { useT } from '../../i18n/useT.ts'
import { getRaw } from '../core/storage'
import {
  applyCustomTintToRoot,
  applyThemeLayerToRoot,
  clearCustomTintProps,
  readCustomTint,
  readReaderThemeLayer,
} from '../tokens/customTint'
import type { ThemeLayer } from '../tokens/pack'
import {
  GROUP_DESC_ATTR,
  applyPrefs,
  readPrefs,
  syncAppearanceSwitch,
  type ReaderPrefs,
} from '../tokens/prefs'

const ReaderSettingsDialog = defineAsyncComponent(() => import('./ReaderSettingsDialog.vue'))

defineOptions({ name: 'ReaderSettingsPanel' })

const { t } = useT()
const { isDark } = useData()

const isOpen = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const wrapperRef = ref<HTMLElement | null>(null)

function applyRootAppearance(
  targetPrefs: ReaderPrefs,
  dark: boolean,
  layer: ThemeLayer | null,
  customCfg: { hue: number; lightness: number } | null
): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const applied = applyPrefs(root, targetPrefs, THEME_RUNTIME)
  const themeId = applied['data-lec-theme']
  clearCustomTintProps(root)
  applyThemeLayerToRoot(root, layer, dark, applied['data-lec-tint'])
  if (customCfg && !dark && themeId === 'reader') {
    applyCustomTintToRoot(root, customCfg, { preserveLayer: true })
  }
}

function syncCommittedToRoot(): void {
  if (typeof document === 'undefined') return
  const current = readPrefs()
  const layer = readReaderThemeLayer()
  const ct = readCustomTint()
  applyRootAppearance(current, isDark.value, layer, ct)
  const descOpen = getRaw('groupDesc') !== '0'
  document.documentElement.setAttribute(GROUP_DESC_ATTR, descOpen ? 'open' : 'closed')
}

function onOverlayBeforeEnter(el: Element): void {
  el.removeAttribute('inert')
}

function onOverlayBeforeLeave(el: Element): void {
  el.setAttribute('inert', '')
}

function togglePanel(): void {
  if (!isOpen.value) {
    isOpen.value = true
  } else {
    closePanel(true)
  }
}

function closePanel(restoreFocus = true): void {
  if (!isOpen.value) return
  const ap =
    typeof window !== 'undefined' && typeof localStorage !== 'undefined'
      ? localStorage.getItem('vitepress-theme-appearance')
      : null
  const committedDark = ap === 'dark' || (!ap && THEME_RUNTIME.defaultBase === 'dark')
  isDark.value = committedDark
  syncCommittedToRoot()
  isOpen.value = false
  if (restoreFocus) {
    void nextTick(() => triggerRef.value?.focus())
  }
}

function onDialogSaved(): void {
  isOpen.value = false
  void nextTick(() => triggerRef.value?.focus())
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && isOpen.value) {
    e.preventDefault()
    closePanel(true)
  }
}

function onDocPointerDown(e: PointerEvent): void {
  if (!isOpen.value || !wrapperRef.value) return
  const target = e.target as Node | null
  if (target && !wrapperRef.value.contains(target)) {
    closePanel(false)
  }
}

watch(isOpen, (open) => {
  if (typeof document === 'undefined') return
  if (open) {
    document.addEventListener('keydown', onDocKeydown)
    document.addEventListener('pointerdown', onDocPointerDown)
  } else {
    document.removeEventListener('keydown', onDocKeydown)
    document.removeEventListener('pointerdown', onDocPointerDown)
  }
})

watch(isDark, (dark) => {
  if (!isOpen.value) {
    syncCommittedToRoot()
  }
  // S6Y F6 (audit-spec #22): keep VitePress' appearance switch in step (aria-checked)
  void nextTick(() => syncAppearanceSwitch(dark))
})

onMounted(() => {
  syncCommittedToRoot()
  // hydration kept the server's aria-checked="false"; write the real state once the page is live
  void nextTick(() => syncAppearanceSwitch(isDark.value))
})

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('keydown', onDocKeydown)
    document.removeEventListener('pointerdown', onDocPointerDown)
  }
})
</script>

<template>
  <div ref="wrapperRef" class="rs-root">
    <button
      ref="triggerRef"
      type="button"
      class="rs-nav-btn"
      data-lec-settings-btn
      :aria-expanded="isOpen"
      aria-haspopup="dialog"
      :title="t('settings.btnTitle')"
      :aria-label="t('settings.btnLabel')"
      @click="togglePanel"
    >
      <svg class="rs-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </svg>
      <span class="rs-btn-text">{{ t('settings.btnLabel') }}</span>
    </button>

    <Transition
      name="lec-pop"
      @before-enter="onOverlayBeforeEnter"
      @before-leave="onOverlayBeforeLeave"
    >
      <ReaderSettingsDialog
        v-if="isOpen"
        @close="closePanel(true)"
        @saved="onDialogSaved"
      />
    </Transition>
  </div>
</template>

<style scoped>
.rs-root {
  position: relative;
  display: inline-flex;
  align-items: center;
  margin-left: 8px;
}

.rs-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-surface);
  color: var(--lec-text-muted);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition:
    border-color var(--lec-dur-fast) var(--lec-ease-out),
    color var(--lec-dur-fast) var(--lec-ease-out),
    background-color var(--lec-dur-fast) var(--lec-ease-out);
}

.rs-nav-btn:hover,
.rs-nav-btn[aria-expanded='true'] {
  border-color: var(--lec-accent);
  color: var(--lec-accent);
}

@media (max-width: 640px) {
  .rs-btn-text {
    display: none;
  }
}

/* 641-1023 px: the top bar has no room for button labels (it overflowed by ~55 px at 768). Icon only, same height;
   phones (<=640) keep the rule above. */
@media (min-width: 641px) and (max-width: 1023px) {
  .rs-btn-text {
    display: none;
  }
  .rs-nav-btn {
    gap: 0;
    padding: 0 8px;
  }
}

/* S6Y F6 (audit-spec #27, decision 1): on phones the settings and export buttons are the same 36x36 icon buttons */
@media (max-width: 767px) {
  .rs-btn-text {
    display: none;
  }
  .rs-nav-btn {
    width: 36px;
    height: 36px;
    padding: 0;
    gap: 0;
    justify-content: center;
  }
}
</style>

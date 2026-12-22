<script setup lang="ts">
/**
 * theme/search/SearchHost.vue - Topbar trigger + keyboard controller + SearchPanel slot host (WP-F3).
 *
 * Replaces VitePress' monolithic local search box while keeping navbar button compatibility selectors
 * (`.VPNavBarSearch`, `#local-search`).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useData, useRouter } from 'vitepress'
import { getRootLang } from '../../i18n/index.ts'
import { useT } from '../../i18n/useT.ts'
import { splitLocale } from '../core/route.ts'
import { trapFocus } from '../core/focusTrap.ts'
import { useProgress } from '../progress/useProgress.ts'
import { LecSlot, slotRuntime } from '../slots/index.ts'
import type { SearchGroupSectionView, SearchHitView, SearchPanelProps } from '../slots/registry.ts'
import { LectureSearchEngine } from './engine.ts'

const { t } = useT()
const router = useRouter()
const { site, localeIndex, theme } = useData()
const { statusOf } = useProgress()

const triggerRef = ref<HTMLButtonElement | null>(null)
const backdropRef = ref<HTMLElement | null>(null)
const isOpen = ref(false)
const query = ref('')
const scope = ref<'all' | 'group'>('all')
const activeIndex = ref(0)
const revision = ref(0)

let restoreFocusEl: HTMLElement | null = null
let pendingRestoreEl: HTMLElement | null = null
let closeFocusRaf = 0

function cancelCloseFocusRaf(): void {
  if (closeFocusRaf && typeof cancelAnimationFrame !== 'undefined') {
    cancelAnimationFrame(closeFocusRaf)
    closeFocusRaf = 0
  }
}

function onBackdropBeforeEnter(el: Element): void {
  el.removeAttribute('inert')
}

function onBackdropBeforeLeave(el: Element): void {
  el.setAttribute('inert', '')
}

const localeKeys = computed(() =>
  Object.keys(site.value.locales ?? {}).filter((k) => k !== 'root'),
)

const activeLocale = computed(() => localeIndex.value || 'root')

const currentGroupId = computed<string | null>(() => {
  const path = router.route.path || '/'
  const clean = splitLocale(path, localeKeys.value).path
  const themeGroups = (theme.value as { groups?: Array<{ id: string; dir: string }> } | undefined)?.groups ?? []
  const sorted = [...themeGroups].sort((a, b) => b.dir.length - a.dir.length)
  for (const g of sorted) {
    if (clean.startsWith(`/${g.dir}/`) || clean === `/${g.dir}`) return g.id
  }
  return null
})

/** Progress events arrive per network chunk; coalesce them to one re-query per frame so typing stays responsive while shards load. */
let revisionFrame = 0
function scheduleRevision(): void {
  if (typeof requestAnimationFrame === 'undefined') {
    revision.value++
    return
  }
  if (revisionFrame) return
  revisionFrame = requestAnimationFrame(() => {
    revisionFrame = 0
    revision.value++
  })
}

const engine = new LectureSearchEngine({
  base: site.value.base || '/',
  localeKeys: Object.keys(site.value.locales ?? {}).filter((k) => k !== 'root'),
  siteData: () => site.value,
  statusOf,
  labels: {
    lectureNo: (n) => t('search.lectureNo', { n }),
    groupCount: (n) => t('search.groupCount', { count: n }),
    groupSite: t('search.groupSite'),
    conceptBadge: () => t('search.conceptBadge'),
    untranslated: () => t('group.badge.original', { root: t(getRootLang() === 'en' ? 'lang.label.en' : 'lang.label.zhCN') }),
    loadingBar: (loaded, total) => t('search.loadingBar', { loaded, total }),
    loadingIdle: (loaded, total) => t('search.loadingIdle', { loaded, total }),
    loadingTitles: () => t('search.loadingTitles'),
    loadError: () => t('search.loadError'),
    statusLabel: (status) => {
      if (status === 'completed') return t('sidebar.status.completed')
      if (status === 'in_progress') return t('sidebar.status.inProgress')
      return t('sidebar.status.notStarted')
    },
  },
  onStateChange: scheduleRevision,
})

const searchResult = computed(() => {
  void revision.value
  return engine.query(activeLocale.value, query.value, scope.value, currentGroupId.value)
})

const flatHits = computed<SearchHitView[]>(() => {
  const out: SearchHitView[] = []
  for (const g of searchResult.value.groups) out.push(...g.items)
  return out
})

watch(flatHits, (list) => {
  if (list.length === 0) activeIndex.value = -1
  else if (activeIndex.value < 0 || activeIndex.value >= list.length) activeIndex.value = 0
})

watch(currentGroupId, (grp) => {
  if (!grp && scope.value === 'group') scope.value = 'all'
})

function openSearch(): void {
  cancelCloseFocusRaf()
  const prevPending = pendingRestoreEl
  pendingRestoreEl = null
  const active =
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  if (
    active &&
    active !== document.body &&
    active !== document.documentElement &&
    !active.closest('.lec-search-backdrop')
  ) {
    restoreFocusEl = active
  } else if (prevPending?.isConnected) {
    restoreFocusEl = prevPending
  } else if (!restoreFocusEl?.isConnected) {
    restoreFocusEl = triggerRef.value
  }
  // spec board 04.2: on a group or lecture page the default scope is "this group"
  scope.value = currentGroupId.value ? 'group' : 'all'
  isOpen.value = true
  engine.setSearchOpen(true)
  loadIndex(true)
  void nextTick(() => {
    if (isOpen.value) {
      backdropRef.value?.querySelector<HTMLInputElement>('input')?.focus()
    }
  })
}

function loadIndex(forceRetry = false): void {
  engine.ensureLoaded(activeLocale.value, currentGroupId.value, { forceRetry }).catch(() => {
    // Error status is surfaced cleanly via getLoadState / emptyState='error'; next open/retry will re-fetch
  })
}

function closeSearch(): void {
  if (!isOpen.value) return
  isOpen.value = false
  engine.setSearchOpen(false)
  const target = (restoreFocusEl?.isConnected ? restoreFocusEl : null) ?? triggerRef.value
  restoreFocusEl = null
  pendingRestoreEl = target
  cancelCloseFocusRaf()
  if (target && typeof requestAnimationFrame !== 'undefined') {
    closeFocusRaf = requestAnimationFrame(() => {
      closeFocusRaf = 0
      const el = pendingRestoreEl
      pendingRestoreEl = null
      if (!isOpen.value && el?.isConnected) el.focus()
    })
  }
}

function openHit(hit: SearchHitView): void {
  isOpen.value = false
  engine.setSearchOpen(false)
  cancelCloseFocusRaf()
  restoreFocusEl = null
  pendingRestoreEl = null
  void router.go(hit.href)
}

function setQuery(next: string): void {
  query.value = next
  activeIndex.value = 0
  if (isOpen.value) loadIndex(false)
}

function setScope(next: 'all' | 'group'): void {
  scope.value = next
  activeIndex.value = 0
  if (next === 'group') engine.prioritizeGroup(activeLocale.value, currentGroupId.value)
  const st = engine.getLoadState(activeLocale.value, query.value.trim().length > 0)
  if (st.phase === 'error' || st.phase === 'idle') {
    loadIndex(true)
  }
}

function handleDialogKeyDown(ev: KeyboardEvent): void {
  const count = flatHits.value.length
  if (ev.key === 'Escape') {
    ev.preventDefault()
    ev.stopPropagation()
    closeSearch()
    return
  }
  if (ev.key === 'Tab') {
    if (trapFocus(backdropRef.value, ev)) {
      return
    }
  }
  if (ev.key === 'ArrowDown' && count > 0) {
    ev.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % count
    return
  }
  if (ev.key === 'ArrowUp' && count > 0) {
    ev.preventDefault()
    activeIndex.value = activeIndex.value <= 0 ? count - 1 : activeIndex.value - 1
    return
  }
  // Enter while an IME composes (Chinese input) commits the text; on a button it must press that button
  if (ev.key === 'Enter' && count > 0 && !ev.isComposing && !(ev.target instanceof HTMLButtonElement)) {
    const selected = flatHits.value[activeIndex.value] ?? flatHits.value[0]
    if (selected) {
      ev.preventDefault()
      openHit(selected)
    }
  }
}

function handleGlobalKeyDown(ev: KeyboardEvent): void {
  if (isOpen.value && ev.key === 'Tab') {
    if (trapFocus(backdropRef.value, ev)) {
      return
    }
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault()
    if (isOpen.value) closeSearch()
    else openSearch()
    return
  }
  if (ev.key === 'Escape' && isOpen.value) {
    ev.preventDefault()
    closeSearch()
    return
  }
  if (
    ev.key === '/' &&
    !isOpen.value &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    !ev.altKey
  ) {
    const target = ev.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    ev.preventDefault()
    openSearch()
  }
}

const panelProps = computed<SearchPanelProps>(() => {
  void revision.value
  const hasQuery = query.value.trim().length > 0
  const loadState = engine.getLoadState(activeLocale.value, hasQuery)
  const groups: readonly SearchGroupSectionView[] = searchResult.value.groups
  const suppressMeta =
    loadState.phase === 'loading-titles' ||
    loadState.phase === 'error' ||
    (groups.length === 0 && (Boolean(loadState.error) || loadState.loading))
  const metaText =
    hasQuery && !suppressMeta
      ? t('search.metaCountTime', { count: searchResult.value.totalHits, ms: searchResult.value.elapsedMs })
      : ''
  const emptyState: SearchPanelProps['emptyState'] = groups.length > 0
    ? null
    : hasQuery
      ? 'no-results'
      : 'idle'

  return {
    query: query.value,
    scope: scope.value,
    currentGroupId: currentGroupId.value,
    currentGroupLabel: currentGroupId.value ? t('search.scopeGroup', { id: currentGroupId.value }) : '',
    groups,
    activeIndex: activeIndex.value,
    metaText,
    loadState,
    emptyState,
    labels: {
      dialogLabel: t('search.dialogLabel'),
      placeholder: t('search.placeholder'),
      clearQuery: t('search.resetButton'),
      escKey: 'Esc',
      scopeLabel: t('search.scopeLabel'),
      scopeAll: t('search.scopeAll'),
      scopeGroup: t('search.scopeGroup', { id: currentGroupId.value ?? '' }),
      noResults: t('search.noResults'),
      idleHint: t('search.idleHint'),
      loadingTitles: t('search.loadingTitles'),
      loadError: t('search.loadError'),
      retry: t('search.retry'),
      footerSelect: t('search.footerSelect'),
      footerOpen: t('search.footerOpen'),
      footerClose: t('search.footerClose'),
      resultsAria: t('search.resultsAria'),
    },
    onQuery: setQuery,
    onScope: setScope,
    onHighlight: (idx: number) => {
      activeIndex.value = idx
    },
    onOpen: openHit,
    onClose: closeSearch,
    onRetry: () => loadIndex(true),
    onKeyDown: handleDialogKeyDown,
  }
})

function prewarmSearchPanel(): void {
  if (typeof document !== 'undefined') {
    const domTheme = document.documentElement.getAttribute('data-lec-theme')
    const rtTheme = slotRuntime.activeTheme?.value
    if (domTheme && rtTheme && domTheme !== rtTheme) return
  }
  slotRuntime.preload?.('SearchPanel')
}

const resolvedSearchPanel = computed(() =>
  isOpen.value ? (slotRuntime.resolve?.('SearchPanel')?.component ?? null) : null,
)

watch(
  [isOpen, resolvedSearchPanel],
  async ([open, comp]) => {
    if (!open || !comp) return
    await nextTick()
    if (!isOpen.value) return
    const input = backdropRef.value?.querySelector<HTMLInputElement>('.sp-input, #lec-search-input, input')
    if (input && typeof document !== 'undefined' && document.activeElement !== input) {
      input.focus()
    }
  },
  { flush: 'post' },
)

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeyDown)
})

onBeforeUnmount(() => {
  engine.destroy()
  window.removeEventListener('keydown', handleGlobalKeyDown)
  if (revisionFrame && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(revisionFrame)
  cancelCloseFocusRaf()
  pendingRestoreEl = null
})
</script>

<template>
  <div id="local-search" class="VPNavBarSearch lec-search-host">
    <button
      ref="triggerRef"
      type="button"
      class="lec-search-btn"
      :aria-label="t('search.button')"
      :title="t('search.triggerHint')"
      @click="openSearch"
      @pointerenter="prewarmSearchPanel"
      @focus="prewarmSearchPanel"
    >
      <svg class="lec-search-ico" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2" />
        <line x1="16.5" y1="16.5" x2="21" y2="21" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      </svg>
      <span class="lec-search-lbl">{{ t('search.button') }}</span>
      <kbd class="lec-search-keys" aria-hidden="true">Ctrl K</kbd>
    </button>

    <Teleport to="body">
      <Transition
        name="lec-modal"
        @before-enter="onBackdropBeforeEnter"
        @before-leave="onBackdropBeforeLeave"
      >
        <div
          v-if="isOpen"
          ref="backdropRef"
          class="lec-search-backdrop"
          @mousedown.self="closeSearch"
        >
          <LecSlot name="SearchPanel" v-bind="panelProps" />
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.lec-search-host {
  display: flex;
  align-items: center;
}

.lec-search-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  border: var(--lec-line-hair) solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-surface);
  color: var(--lec-text-muted);
  font-family: var(--lec-font-heading);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    border-color var(--lec-dur-fast) var(--lec-ease-out),
    color var(--lec-dur-fast) var(--lec-ease-out),
    background-color var(--lec-dur-fast) var(--lec-ease-out);
}

.lec-search-btn:hover,
.lec-search-btn:focus-visible {
  border-color: var(--lec-accent);
  color: var(--lec-text);
}

.lec-search-ico {
  flex: none;
}

.lec-search-keys {
  font-family: var(--lec-font-mono);
  font-size: 11px;
  padding: 1px 5px;
  border: var(--lec-line-hair) solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-bg);
  color: var(--lec-text-muted);
}

@media (max-width: 959px) {
  .lec-search-keys {
    display: none;
  }
}

@media (max-width: 767px) {
  .lec-search-btn {
    width: 34px;
    height: 34px;
    padding: 0;
    justify-content: center;
    border-color: transparent;
    background: transparent;
  }

  .lec-search-lbl {
    display: none;
  }
}

.lec-search-backdrop {
  position: fixed;
  inset: 0;
  z-index: 250;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 56px 16px 24px;
}

.lec-search-backdrop::before {
  content: '';
  position: fixed;
  inset: 0;
  z-index: -1;
  background: var(--lec-bg);
  opacity: 0.78;
}

@media (max-width: 767px) {
  .lec-search-backdrop {
    padding: 0;
    align-items: stretch;
  }
}
</style>

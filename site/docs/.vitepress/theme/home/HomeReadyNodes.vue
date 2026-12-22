<script setup lang="ts">
/**
 * HomeReadyNodes.vue — home page "Ready to start" module grouped by difficulty (1..5 + unrated).
 *
 * SSR-safe: renders nothing until client progress is hydrated (`progressReady === true`) and the
 * curriculum contains at least one non-temporary graph-connected group.
 */
import { computed, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import type { CurriculumData } from '../../curriculum/data'
import { getRootLang, langLabel, type MessageKey } from '../../i18n/index.ts'
import { useT } from '../../i18n/useT.ts'
import { pad2 } from '../map/atlas/model'
import type { ProgressStatus } from '../progress/types'
import { buildReadyNodes, filterReadyGroups } from './readyNodes'
import type { DifficultyBucketKey, DifficultyFilter, DifficultyGroup, DifficultyLevel, ReadyNodeItem } from './readyNodes'

const props = defineProps<{
  curriculum: CurriculumData | null
  statusOf: (lectureId: string) => ProgressStatus
  progressReady: boolean
}>()

const { t, lang } = useT()
const rootLang = getRootLang()

const BAND_INITIAL_LIMIT = 6
const selectedDiff = ref<DifficultyFilter>('all')
const expandedBands = ref<Record<string, boolean>>({})
const summary = computed(() =>
  buildReadyNodes(props.progressReady ? props.curriculum : null, props.statusOf),
)
const visibleGroups = computed(() => filterReadyGroups(summary.value, selectedDiff.value))

function isBandExpanded(key: DifficultyBucketKey): boolean {
  return expandedBands.value[String(key)] === true
}

function toggleBand(key: DifficultyBucketKey): void {
  const k = String(key)
  expandedBands.value = { ...expandedBands.value, [k]: !expandedBands.value[k] }
}

function displayedItems(band: DifficultyGroup): ReadyNodeItem[] {
  return isBandExpanded(band.key) || band.items.length <= BAND_INITIAL_LIMIT
    ? band.items
    : band.items.slice(0, BAND_INITIAL_LIMIT)
}

function hiddenCount(band: DifficultyGroup): number {
  return Math.max(0, band.items.length - BAND_INITIAL_LIMIT)
}
const isAllDone = computed(
  () =>
    summary.value.eligibleTotal > 0 &&
    summary.value.completedTotal + summary.value.inProgressTotal >= summary.value.eligibleTotal,
)

watch(summary, (s) => {
  if (selectedDiff.value !== 'all' && filterReadyGroups(s, selectedDiff.value).length === 0) {
    selectedDiff.value = 'all'
  }
})

const LEVEL_KEYS: Record<DifficultyLevel, MessageKey> = {
  1: 'home.ready.level1',
  2: 'home.ready.level2',
  3: 'home.ready.level3',
  4: 'home.ready.level4',
  5: 'home.ready.level5',
}

function levelLabel(diff: DifficultyLevel): string {
  return t(LEVEL_KEYS[diff])
}

function diffText(diff: DifficultyLevel | null): string {
  return diff !== null ? t('home.ready.diffStars', { n: diff, label: levelLabel(diff) }) : t('home.ready.unrated')
}

function formatCode(item: ReadyNodeItem): string {
  return `${item.groupId.toUpperCase()} · L${pad2(item.n)}`
}
</script>

<template>
  <section
    v-if="progressReady && summary.hasEligibleGraph"
    id="ready-nodes"
    class="hb-section hrn-section"
    data-home-ready-nodes
  >
    <div class="hb-section-header">
      <h2 class="hb-h2">{{ t('home.ready.title') }}</h2>
      <span class="hb-section-subtitle">
        {{ summary.totalReady > 0 ? t('home.ready.subtitle', { count: summary.totalReady }) : t('home.ready.subtitleEmpty') }}
      </span>
    </div>

    <template v-if="summary.totalReady > 0">
      <div class="hrn-filters" role="group" :aria-label="t('home.ready.filterLabel')">
        <button
          type="button"
          class="hrn-filter-btn"
          data-diff-filter="all"
          :aria-pressed="selectedDiff === 'all'"
          @click="selectedDiff = 'all'"
        >
          <span class="hrn-filter-label">{{ t('home.ready.all') }}</span>
          <span class="hrn-filter-count">{{ summary.totalReady }}</span>
        </button>

        <button
          v-for="lvl in summary.levels"
          :key="lvl.key"
          type="button"
          class="hrn-filter-btn"
          :data-diff-filter="String(lvl.key)"
          :aria-pressed="selectedDiff === lvl.key"
          :disabled="lvl.items.length === 0"
          @click="selectedDiff = lvl.key"
        >
          <span class="hrn-filter-stars" aria-hidden="true">{{ '★'.repeat(lvl.diff) }}</span>
          <span class="hrn-filter-label">{{ levelLabel(lvl.diff) }}</span>
          <span class="hrn-filter-count">{{ lvl.items.length }}</span>
        </button>

        <button
          v-if="summary.unrated !== null"
          type="button"
          class="hrn-filter-btn"
          data-diff-filter="unrated"
          :aria-pressed="selectedDiff === 'unrated'"
          @click="selectedDiff = 'unrated'"
        >
          <span class="hrn-filter-label">{{ t('home.ready.unrated') }}</span>
          <span class="hrn-filter-count">{{ summary.unrated.items.length }}</span>
        </button>
      </div>

      <div class="hrn-bands">
        <div
          v-for="band in visibleGroups"
          :key="band.key"
          class="hrn-band"
          :data-diff-band="String(band.key)"
        >
          <div class="hrn-band-head">
            <h3 class="hrn-band-title">
              <span v-if="band.diff !== null" class="hrn-stars" aria-hidden="true">
                {{ '★'.repeat(band.diff) }}<s v-if="band.diff < 5">{{ '★'.repeat(5 - band.diff) }}</s>
              </span>
              <span>{{ diffText(band.diff) }}</span>
            </h3>
            <span class="hrn-band-count">{{ t('home.ready.bandCount', { n: band.items.length }) }}</span>
          </div>

          <div class="hrn-grid">
            <a
              v-for="item in displayedItems(band)"
              :key="item.id"
              :href="withBase(item.link)"
              class="hrn-card"
              :style="{ '--c': `var(--lec-cat-${item.catSlot})` }"
              :data-ready-lecture="item.id"
              :data-ready-group="item.groupId"
              :data-ready-diff="item.diff ?? 'unrated'"
              :title="item.untranslated ? t('group.badge.original', { root: langLabel(lang, rootLang) }) : undefined"
            >
              <div class="hrn-card-top">
                <span class="hrn-card-code-wrap">
                  <i class="hrn-cat-mark" aria-hidden="true" />
                  <span class="hrn-card-code">{{ formatCode(item) }}</span>
                </span>
                <span v-if="item.min" class="hrn-card-min">{{ t('home.ready.minutes', { n: item.min }) }}</span>
              </div>

              <div class="hrn-card-main">
                <i class="hrn-ready-dot" aria-hidden="true" />
                <span class="hrn-card-title" :lang="item.titleLang ?? (item.untranslated ? rootLang : undefined)">{{ item.title }}</span>
              </div>

              <div class="hrn-card-foot">
                <span class="hrn-card-pre">
                  {{ item.preCount === 0 ? t('home.ready.noPre') : t('home.ready.preDone', { n: item.preCount }) }}
                </span>
                <span v-if="item.postCount > 0" class="hrn-card-post">
                  {{ t('home.ready.unlocks', { n: item.postCount }) }}
                </span>
              </div>
            </a>
          </div>

          <div
            v-if="hiddenCount(band) > 0"
            class="hrn-more-divider"
            :data-diff-more="String(band.key)"
          >
            <button
              type="button"
              class="hrn-filter-btn hrn-more-btn"
              :data-diff-expand="String(band.key)"
              :aria-expanded="isBandExpanded(band.key)"
              @click="toggleBand(band.key)"
            >
              <span>
                {{
                  isBandExpanded(band.key)
                    ? t('home.ready.collapseMore')
                    : t('home.ready.expandMore', { n: hiddenCount(band) })
                }}
              </span>
              <span aria-hidden="true">{{ isBandExpanded(band.key) ? '▴' : '▾' }}</span>
            </button>
          </div>
        </div>
      </div>
    </template>

    <div
      v-else
      class="hrn-empty"
      :data-ready-empty="isAllDone ? 'all-done' : 'none'"
    >
      {{ isAllDone ? t('home.ready.emptyAllDone') : t('home.ready.emptyNone') }}
    </div>
  </section>
</template>

<style>
.hrn-section,
.hrn-bands,
.hrn-band,
.hrn-grid,
.hrn-card,
.hrn-card-code-wrap,
.hrn-card-main,
.hrn-card-title {
  min-width: 0;
}

.hrn-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--lec-space-2);
  margin-bottom: var(--lec-space-5);
}

.hrn-filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  max-width: 100%;
  padding: 4px 11px;
  border: var(--lec-line-hair) solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-surface);
  color: var(--lec-text);
  font-family: var(--lec-font-heading);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  transition:
    border-color var(--lec-dur-fast) var(--lec-ease-out),
    color var(--lec-dur-fast) var(--lec-ease-out),
    background-color var(--lec-dur-fast) var(--lec-ease-out);
}

.hrn-more-btn {
  border-style: dashed;
  color: var(--lec-text-muted);
  font-size: 12px;
}

.hrn-filter-btn:where(:hover:not(:disabled)) {
  border-color: var(--lec-accent);
  color: var(--lec-accent);
}

.hrn-filter-btn[aria-pressed='true'] {
  background: var(--lec-text);
  color: var(--lec-bg);
  border-color: var(--lec-text);
}

.hrn-filter-btn[aria-pressed='true']:where(:hover:not(:disabled)) {
  color: var(--lec-bg);
  border-color: var(--lec-text);
}

.hrn-filter-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.hrn-filter-btn:focus-visible,
.hrn-card:focus-visible {
  outline: var(--lec-line-heavy) solid var(--lec-accent);
  outline-offset: 2px;
}

.hrn-filter-stars {
  color: var(--lec-warning);
  font-size: 11px;
  letter-spacing: 0.5px;
}

.hrn-filter-btn[aria-pressed='true'] .hrn-filter-stars {
  color: var(--lec-bg);
}

.hrn-filter-count,
.hrn-band-count,
.hrn-card-code,
.hrn-card-min {
  font-family: var(--lec-font-mono);
  font-variant-numeric: tabular-nums;
}

.hrn-filter-count,
.hrn-card-min {
  font-size: 11.5px;
}

.hrn-filter-count {
  color: inherit;
  font-weight: 400;
}

.hrn-bands {
  display: flex;
  flex-direction: column;
  gap: var(--lec-space-5);
}

.hrn-band-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--lec-space-2);
  margin-bottom: var(--lec-space-3);
}

.hrn-band-title {
  display: inline-flex;
  align-items: center;
  gap: var(--lec-space-2);
  margin: 0;
  padding: 0;
  border: 0;
  font-family: var(--lec-font-heading);
  font-size: 15px;
  font-weight: var(--lec-heading-weight);
  line-height: 1.4;
  color: var(--lec-text);
}

.hrn-stars {
  color: var(--lec-warning);
  letter-spacing: 1px;
  font-size: 13px;
}

.hrn-stars s {
  color: var(--lec-border);
  text-decoration: none;
}

.hrn-band-count,
.hrn-card-code,
.hrn-card-min {
  color: var(--lec-text-muted);
}

.hrn-band-count,
.hrn-card-top,
:where(.hrn-card-foot) {
  font-size: 12px;
}

.hrn-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
  gap: var(--lec-space-3);
}

.hrn-card {
  display: flex;
  flex-direction: column;
  gap: var(--lec-space-2);
  padding: var(--lec-space-3) var(--lec-space-4);
  border: var(--lec-line-hair) solid var(--lec-border);
  border-left: 4px solid var(--c);
  border-radius: var(--lec-radius-2);
  background: var(--lec-surface);
  color: var(--lec-text);
  text-decoration: none;
  transition: border-color var(--lec-dur-fast) var(--lec-ease-out);
}

.hrn-card:where(:hover) {
  border-color: var(--lec-accent);
  border-left-color: var(--c);
}

.hrn-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--lec-space-2);
  color: var(--lec-text-muted);
}

.hrn-card-code-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

:where(.hrn-cat-mark) {
  display: none;
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 1px;
  background: var(--c);
}

.hrn-card-code {
  font-weight: 600;
}

.hrn-card-min {
  white-space: nowrap;
}

.hrn-card-main {
  display: flex;
  align-items: flex-start;
  gap: var(--lec-space-2);
}

.hrn-ready-dot {
  display: inline-block;
  flex: none;
  width: 9px;
  height: 9px;
  margin-top: 6px;
  border: var(--lec-line-mid) solid var(--lec-accent);
  border-radius: var(--lec-status-radius);
  background: radial-gradient(circle, var(--lec-accent) 0 1.7px, transparent 2.3px);
}

.hrn-card-title {
  font-family: var(--lec-font-heading);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--lec-text);
  overflow-wrap: anywhere;
}

:where(.hrn-card-foot),
.hrn-more-divider::before,
.hrn-more-divider::after {
  border-top: var(--lec-line-hair) dashed var(--lec-border);
}

:where(.hrn-card-foot) {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--lec-space-2);
  margin-top: auto;
  padding-top: var(--lec-space-2);
  color: var(--lec-text-muted);
}

.hrn-card-post {
  color: var(--lec-accent);
  font-weight: 500;
  white-space: nowrap;
}

.hrn-more-divider {
  display: flex;
  align-items: center;
  gap: var(--lec-space-3);
  margin-top: var(--lec-space-3);
}

.hrn-more-divider::before,
.hrn-more-divider::after {
  content: '';
  flex: 1;
}

:where(.hrn-empty) {
  padding: var(--lec-space-4);
  border: var(--lec-line-hair) dashed var(--lec-border);
  border-radius: var(--lec-radius-2);
  background: var(--lec-surface);
  color: var(--lec-text-muted);
  font-size: 13.5px;
  line-height: 1.6;
}

@media (prefers-reduced-motion: reduce) {
  .hrn-filter-btn,
  .hrn-card {
    transition: none;
  }
}
</style>

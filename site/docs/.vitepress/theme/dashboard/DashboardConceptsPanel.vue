<script setup lang="ts">
/**
 * DashboardConceptsPanel.vue - Dashboard "概念草稿" page (the dashboard prototype).
 *
 * Local Author Mode (`isDevMode === true`):
 *   - Split master-detail list of drafts and published concepts with shape + text status marks,
 *     selectionSource, and occurrence counts.
 *   - Preview link, inline Markdown verify/edit, confirm-with-diff & occurrence choice, discard draft,
 *     and delete with multi-lecture impact preview.
 * Online Production Mode (`isDevMode === false`):
 *   - Strictly read-only (merges public + readable restricted `/concepts-hover.json` and
 *     `/concepts-backlinks.json`, no write controls).
 */
import { computed, onMounted, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import { useT } from '../../i18n/useT.ts'
import { tierBasePath } from '../../access/tiers'
import type {
  ConceptBacklinkPayload,
  ConceptHoverEntry,
  ConceptHoverPayload,
  ConceptRelatedLecture,
} from '../../concepts/frontmatter'
import { useAccess } from '../access/useAccess'
import {
  confirmConceptInDev,
  deleteConceptInDev,
  discardDraftInDev,
  fetchDevConceptsList,
  parseUnifiedDiffLines,
  previewConfirmInDev,
  previewDeleteInDev,
  saveDraftMarkdownInDev,
  type ConceptListItem,
  type DeleteImpactResponse,
  type PreviewConfirmResponse,
} from '../components/ai/conceptAuthorClient'

const props = withDefaults(
  defineProps<{
    isDevMode: boolean
    csrfToken: string
    canWrite?: boolean
  }>(),
  {
    canWrite: false,
  },
)

const { t } = useT()
const { readable, version: accessVersion } = useAccess()

const items = ref<ConceptListItem[]>([])
const loading = ref(false)
const busy = ref(false)
const selectedKey = ref('')
const feedback = ref('')
const feedbackIsError = ref(false)
let refreshSeq = 0

const editing = ref(false)
const draftRaw = ref('')
const confirmPreview = ref<PreviewConfirmResponse | null>(null)
const deleteImpact = ref<DeleteImpactResponse | null>(null)
const selectedIndices = ref<number[]>([])
const replaceAll = ref(false)

function itemKeyOf(item: Pick<ConceptListItem, 'slug' | 'status'>): string {
  return `${item.status}:${item.slug}`
}

const activeItem = computed(
  () => items.value.find((i) => itemKeyOf(i) === selectedKey.value) ?? items.value[0] ?? null,
)
const draftsCount = computed(() => items.value.filter((i) => i.status === 'draft').length)
const publishedCount = computed(() => items.value.filter((i) => i.status === 'published').length)

function statusKindOf(item: ConceptListItem): 'published' | 'draft' | 'revision' | 'unverified' {
  if (item.hasUnverified) return 'unverified'
  if (item.status === 'draft' && item.isRevision) return 'revision'
  return item.status
}

function statusTextOf(item: ConceptListItem): string {
  const kind = statusKindOf(item)
  if (kind === 'unverified') return t('concepts.statusUnverified')
  if (kind === 'revision') return t('concepts.statusPendingRevision')
  if (kind === 'draft') return t('concepts.statusDraft')
  if (item.hasDraftRevision) return `${t('concepts.statusPublished')} · ${t('concepts.statusPendingRevision')}`
  return t('concepts.statusPublished')
}

function isHoverPayload(v: unknown): v is ConceptHoverPayload {
  if (!v || typeof v !== 'object') return false
  const itemsObj = (v as { items?: unknown }).items
  return Boolean(itemsObj && typeof itemsObj === 'object' && !Array.isArray(itemsObj))
}

function isBacklinkPayload(v: unknown): v is ConceptBacklinkPayload {
  if (!v || typeof v !== 'object') return false
  const linksObj = (v as { links?: unknown }).links
  return Boolean(linksObj && typeof linksObj === 'object' && !Array.isArray(linksObj))
}

async function fetchConceptJson<T>(url: string, validate: (v: unknown) => v is T): Promise<T | null> {
  try {
    const res = await fetch(url, { credentials: 'same-origin' })
    if (!res.ok) return null
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('text/html') || ct.includes('application/xhtml')) return null
    const json: unknown = await res.json()
    return validate(json) ? json : null
  } catch {
    return null
  }
}

async function refreshList(): Promise<void> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  const seq = ++refreshSeq
  loading.value = true
  if (!props.isDevMode || feedbackIsError.value) {
    feedback.value = ''
    feedbackIsError.value = false
  }
  try {
    if (props.isDevMode) {
      const next = await fetchDevConceptsList()
      if (seq !== refreshSeq) return
      items.value = next
    } else {
      const tiers = readable.value
      const hoverUrls = [
        withBase('/concepts-hover.json'),
        ...tiers.map((id) => withBase(`${tierBasePath(id)}/concepts-hover.json`)),
      ]
      const backlinkUrls = [
        withBase('/concepts-backlinks.json'),
        ...tiers.map((id) => withBase(`${tierBasePath(id)}/concepts-backlinks.json`)),
      ]
      const [hoverPayloads, backlinkPayloads] = await Promise.all([
        Promise.all(hoverUrls.map((u) => fetchConceptJson(u, isHoverPayload))),
        Promise.all(backlinkUrls.map((u) => fetchConceptJson(u, isBacklinkPayload))),
      ])
      if (seq !== refreshSeq) return

      const validHovers = hoverPayloads.filter((p): p is ConceptHoverPayload => p !== null)
      const hasHoverFailure = hoverPayloads.some((p) => p === null)
      if (validHovers.length === 0) {
        items.value = []
        feedback.value = t('dashboard.conceptsLoadError')
        feedbackIsError.value = true
        return
      }
      if (hasHoverFailure) {
        feedback.value = t('dashboard.conceptsLoadError')
        feedbackIsError.value = true
      }

      const mergedHover: Record<string, ConceptHoverEntry> = {}
      for (const payload of validHovers) {
        Object.assign(mergedHover, payload.items)
      }

      const mergedLinks = new Map<string, Map<string, ConceptRelatedLecture>>()
      for (const payload of backlinkPayloads) {
        if (!payload) continue
        for (const [slug, list] of Object.entries(payload.links)) {
          if (!Array.isArray(list)) continue
          let byLecture = mergedLinks.get(slug)
          if (!byLecture) {
            byLecture = new Map()
            mergedLinks.set(slug, byLecture)
          }
          for (const lec of list) {
            if (!lec || typeof lec.lecturePath !== 'string') continue
            if (!byLecture.has(lec.lecturePath)) {
              byLecture.set(lec.lecturePath, lec)
            }
          }
        }
      }

      const entries = Object.values(mergedHover).sort((a, b) => a.slug.localeCompare(b.slug))
      items.value = entries.map((e) => {
        const lectures = [...(mergedLinks.get(e.slug)?.values() ?? [])].sort((a, b) => a.code.localeCompare(b.code))
        const occurrenceCount = lectures.reduce((sum, l) => sum + (Number(l.count) || 0), 0)
        return {
          slug: e.slug,
          term: e.term,
          english: e.english,
          aliases: e.aliases,
          field: e.field,
          groups: e.groups,
          summary: e.summary,
          status: e.status,
          generatedBy: '',
          reviewedAt: e.reviewedAt ?? '',
          previewUrl: e.url,
          occurrenceCount,
          lectures,
          hasUnverified: false,
          unverifiedLines: [],
          sourcesCount: 0,
          body: '',
          raw: '',
          hasSelectionContext: false,
        }
      })
    }
    if (items.value.length > 0 && !items.value.some((i) => itemKeyOf(i) === selectedKey.value)) {
      selectedKey.value = itemKeyOf(items.value[0]!)
    }
  } finally {
    if (seq === refreshSeq) {
      loading.value = false
    }
  }
}

onMounted(() => {
  void refreshList()
})

watch([() => props.isDevMode, accessVersion], () => {
  void refreshList()
})

function selectItem(slug: string, status: ConceptListItem['status']): void {
  selectedKey.value = `${status}:${slug}`
  editing.value = false
  confirmPreview.value = null
  deleteImpact.value = null
  if (props.isDevMode) {
    feedback.value = ''
    feedbackIsError.value = false
  }
}

function startEdit(): void {
  if (!props.isDevMode || !activeItem.value) return
  draftRaw.value = activeItem.value.raw
  editing.value = !editing.value
  confirmPreview.value = null
  deleteImpact.value = null
}

async function handleSaveDraft(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  feedback.value = ''
  try {
    const res = await saveDraftMarkdownInDev(props.csrfToken, activeItem.value.slug, draftRaw.value)
    if (res.ok) {
      editing.value = false
      feedback.value = t('concepts.draftSavedSuccess')
      feedbackIsError.value = false
      await refreshList()
    } else {
      feedback.value = res.message || 'Save failed'
      feedbackIsError.value = true
    }
  } finally {
    busy.value = false
  }
}

async function handlePreviewConfirm(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  feedback.value = ''
  deleteImpact.value = null
  editing.value = false
  try {
    const res = await previewConfirmInDev(props.csrfToken, { slug: activeItem.value.slug })
    confirmPreview.value = res
    selectedIndices.value = res.recommendedIndex !== null && res.recommendedIndex !== undefined ? [res.recommendedIndex] : []
    replaceAll.value = false
    if (!res.ok) {
      feedback.value = res.error || 'Preview failed'
      feedbackIsError.value = true
    }
  } finally {
    busy.value = false
  }
}

async function handleRefreshChoiceDiff(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  try {
    confirmPreview.value = await previewConfirmInDev(props.csrfToken, {
      slug: activeItem.value.slug,
      selectedOffsets: selectedIndices.value,
      allOccurrences: replaceAll.value,
    })
  } finally {
    busy.value = false
  }
}

async function handleExecuteConfirm(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  feedback.value = ''
  try {
    const res = await confirmConceptInDev(props.csrfToken, {
      slug: activeItem.value.slug,
      selectedOffsets: selectedIndices.value,
      allOccurrences: replaceAll.value,
      expectedPreviewToken: confirmPreview.value?.previewToken,
    })
    if (res.ok) {
      confirmPreview.value = null
      feedback.value = t('concepts.publishSuccess')
      feedbackIsError.value = false
      await refreshList()
    } else {
      feedback.value = res.error || 'Confirm failed'
      feedbackIsError.value = true
    }
  } finally {
    busy.value = false
  }
}

async function handleDiscard(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  feedback.value = ''
  try {
    await discardDraftInDev(props.csrfToken, activeItem.value.slug)
    confirmPreview.value = null
    deleteImpact.value = null
    feedback.value = t('concepts.discardSuccess')
    feedbackIsError.value = false
    await refreshList()
  } finally {
    busy.value = false
  }
}

async function handlePreviewDelete(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  feedback.value = ''
  confirmPreview.value = null
  editing.value = false
  try {
    deleteImpact.value = await previewDeleteInDev(props.csrfToken, activeItem.value.slug)
  } finally {
    busy.value = false
  }
}

async function handleExecuteDelete(): Promise<void> {
  if (!props.isDevMode || !props.csrfToken || !activeItem.value) return
  busy.value = true
  feedback.value = ''
  try {
    const res = await deleteConceptInDev(props.csrfToken, activeItem.value.slug, deleteImpact.value?.previewToken)
    if (res.ok) {
      deleteImpact.value = null
      feedback.value = t('concepts.deleteSuccess')
      feedbackIsError.value = false
      await refreshList()
    } else {
      feedback.value = res.error || 'Delete failed'
      feedbackIsError.value = true
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="db-panel" data-concepts-panel>
    <div class="db-row-between">
      <div>
        <h2 class="db-section-title">{{ t('dashboard.conceptsTitle') }}</h2>
        <p class="db-muted">{{ t('dashboard.conceptsDesc') }}</p>
      </div>
      <div class="dc-counts">
        <span class="db-chip">{{ t('dashboard.conceptsCountDrafts', { n: draftsCount }) }}</span>
        <span class="db-chip">{{ t('dashboard.conceptsCountPublished', { n: publishedCount }) }}</span>
      </div>
    </div>

    <p v-if="!isDevMode" class="db-muted" :data-concepts-readonly-notice="!canWrite ? '' : undefined" :data-concepts-online-notice="canWrite ? '' : undefined">
      {{ canWrite ? t('dsh.fig.conceptsOnlineAuthorHint') : t('dashboard.conceptsDevOnlyHint') }}
    </p>

    <p
      v-if="feedback && feedbackIsError && (items.length === 0 || !isDevMode)"
      class="db-muted"
      role="alert"
      data-concepts-error
      style="color: var(--lec-danger)"
    >
      {{ feedback }}
    </p>
    <p v-if="loading && items.length === 0" class="db-muted">{{ t('dashboard.loading') }}</p>
    <p v-else-if="items.length === 0 && !feedbackIsError" class="db-muted" data-concepts-empty>{{ t('dashboard.conceptsEmpty') }}</p>

    <div v-else-if="items.length > 0" class="dc-split">
      <!-- Left list -->
      <div class="dc-list" role="listbox" :aria-label="t('dashboard.conceptsTitle')">
        <button
          v-for="item in items"
          :key="`${item.status}:${item.slug}`"
          type="button"
          class="dc-row"
          :class="{ 'is-active': activeItem?.slug === item.slug && activeItem?.status === item.status }"
          :data-concept-row="item.slug"
          :data-concept-row-status="item.status"
          :data-concept-row-revision="item.isRevision ? 'true' : undefined"
          @click="selectItem(item.slug, item.status)"
        >
          <span class="dc-row-top">
            <strong>{{ item.term }}</strong>
            <span class="lec-concept-status">
              <span class="lec-concept-mark" :data-status="statusKindOf(item)" aria-hidden="true"></span>
              <span>{{ statusTextOf(item) }}</span>
            </span>
          </span>
          <span class="dc-row-meta">
            <span>{{ item.selectionSource || t('dashboard.conceptsNoneSource') }}</span>
            <span>{{ t('dashboard.conceptsOccurrences') }}: {{ item.occurrenceCount }}</span>
          </span>
        </button>
      </div>

      <!-- Right detail -->
      <div v-if="activeItem" class="dc-view" data-concept-detail>
        <div class="db-row-between">
          <div>
            <h3 class="dc-detail-title">{{ activeItem.term }}</h3>
            <p class="db-muted">
              <code>{{ activeItem.slug }}</code> · {{ activeItem.english }} · {{ activeItem.field }}
            </p>
          </div>
          <span class="lec-concept-status">
            <span class="lec-concept-mark" :data-status="statusKindOf(activeItem)" aria-hidden="true"></span>
            <span>{{ statusTextOf(activeItem) }}</span>
          </span>
        </div>

        <p class="dc-summary">{{ activeItem.summary }}</p>

        <div class="lec-concept-meta-line" style="margin-bottom:0.75rem;">
          <span v-if="isDevMode || activeItem.selectionSource" class="lec-concept-meta-item">
            {{ t('dashboard.conceptsSelectionSource') }}:
            <strong>{{ activeItem.selectionSource || t('dashboard.conceptsNoneSource') }}</strong>
          </span>
          <span class="lec-concept-meta-item">
            {{ t('dashboard.conceptsOccurrences') }}:
            <strong>{{ activeItem.occurrenceCount }}</strong>
          </span>
          <span class="lec-concept-meta-item">
            {{ t('concepts.metaGroups') }}:
            <strong>{{ activeItem.groups.join(', ') }}</strong>
          </span>
          <span v-if="activeItem.reviewedAt" class="lec-concept-meta-item" data-concept-reviewed-at>
            {{ t('dashboard.conceptsReviewedAt') }}:
            <strong>{{ activeItem.reviewedAt }}</strong>
          </span>
        </div>

        <p v-if="activeItem.hasUnverified" class="lec-draft-unverified" style="margin-bottom:0.65rem;">
          {{ t('concepts.unverifiedBlocked', { n: activeItem.unverifiedLines.length || 1 }) }}
        </p>

        <div class="lec-draft-actions">
          <a
            :href="withBase(activeItem.previewUrl)"
            class="lec-cbtn"
            data-dc-open-preview
          >
            {{ t('concepts.actionOpenPreview') }}
          </a>
          <template v-if="isDevMode">
            <button
              v-if="activeItem.status === 'draft'"
              type="button"
              class="lec-cbtn"
              data-dc-edit
              :disabled="busy"
              @click="startEdit"
            >
              {{ editing ? t('concepts.actionCancelEdit') : t('concepts.actionEdit') }}
            </button>
            <button
              v-if="activeItem.status === 'draft'"
              type="button"
              class="lec-cbtn lec-cbtn-primary"
              data-dc-confirm
              :disabled="busy || activeItem.hasUnverified"
              @click="handlePreviewConfirm"
            >
              {{ t('concepts.actionConfirm') }}
            </button>
            <button
              v-if="activeItem.status === 'draft'"
              type="button"
              class="lec-cbtn"
              data-dc-discard
              :disabled="busy"
              @click="handleDiscard"
            >
              {{ t('concepts.actionDiscard') }}
            </button>
            <button
              type="button"
              class="lec-cbtn lec-cbtn-danger"
              data-dc-delete
              :disabled="busy"
              @click="handlePreviewDelete"
            >
              {{ t('concepts.actionDelete') }}
            </button>
          </template>
        </div>

        <div v-if="activeItem.lectures.length > 0" style="margin-top:0.85rem;" data-concept-lectures>
          <p class="dc-sub">{{ t('dashboard.conceptsLinkedLectures') }}</p>
          <div class="lec-concept-meta-line">
            <a
              v-for="lec in activeItem.lectures"
              :key="lec.lecturePath"
              :href="withBase(lec.lecturePath)"
              class="db-chip"
              data-concept-lecture-link
            >
              <span>{{ lec.code }} · {{ lec.title }}</span>
              <span class="db-muted">({{ t('concepts.occurrenceTimes', { n: lec.count }) }})</span>
            </a>
          </div>
        </div>

        <div v-if="editing" class="lec-diff-panel" data-dc-editor>
          <textarea v-model="draftRaw" rows="10" style="width:100%;font-family:var(--lec-font-mono);font-size:0.78rem;" />
          <div class="lec-draft-actions" style="margin-top:0.5rem;">
            <button type="button" class="lec-cbtn lec-cbtn-primary" data-dc-save-draft :disabled="busy" @click="handleSaveDraft">
              {{ t('concepts.actionSaveDraft') }}
            </button>
          </div>
        </div>

        <div v-if="confirmPreview?.ok" class="lec-diff-panel" data-dc-confirm-panel>
          <div v-if="confirmPreview.mountStatus === 'needs_choice' || (confirmPreview.candidates && confirmPreview.candidates.length > 1)">
            <p class="dc-sub">{{ t('concepts.multipleHitsTitle', { n: confirmPreview.candidates?.length ?? 0 }) }}</p>
            <label v-for="cand in confirmPreview.candidates" :key="cand.startOffset" class="dc-choice">
              <input
                v-model="selectedIndices"
                type="checkbox"
                :value="cand.index"
                :disabled="replaceAll"
                :data-concept-hit-choice="cand.index"
                @change="handleRefreshChoiceDiff"
              />
              <span>L{{ cand.line }}<template v-if="cand.heading"> ({{ cand.heading }})</template>: <code>{{ cand.snippet }}</code></span>
            </label>
            <label class="dc-choice">
              <input v-model="replaceAll" type="checkbox" data-concept-all-hits @change="handleRefreshChoiceDiff" />
              <span>{{ t('concepts.allOccurrencesLabel', { n: confirmPreview.candidates?.length ?? 0 }) }}</span>
            </label>
          </div>

          <p v-else-if="confirmPreview.mountStatus === 'not_found'" class="db-muted">
            {{ t('concepts.zeroHitsHint', { syntax: confirmPreview.manualSyntax ?? '' }) }}
          </p>

          <pre v-if="confirmPreview.lecturePatch" class="lec-diff-pre" data-dc-lecture-diff><template v-for="(ln, i) in parseUnifiedDiffLines(confirmPreview.lecturePatch)" :key="`dcl-${i}`"><span :class="ln.type === 'add' ? 'lec-diff-line-add' : ln.type === 'del' ? 'lec-diff-line-del' : ''">{{ ln.text }}
</span></template></pre>

          <pre v-if="confirmPreview.conceptPatch" class="lec-diff-pre" data-dc-page-diff><template v-for="(ln, i) in parseUnifiedDiffLines(confirmPreview.conceptPatch)" :key="`dcp-${i}`"><span :class="ln.type === 'add' ? 'lec-diff-line-add' : ln.type === 'del' ? 'lec-diff-line-del' : ''">{{ ln.text }}
</span></template></pre>

          <div class="lec-draft-actions" style="margin-top:0.5rem;">
            <button
              type="button"
              class="lec-cbtn lec-cbtn-primary"
              data-dc-confirm-write
              :disabled="busy || !confirmPreview.canConfirm"
              @click="handleExecuteConfirm"
            >
              {{ t('concepts.confirmWriteBtn') }}
            </button>
          </div>
        </div>

        <div v-if="deleteImpact?.ok" class="lec-diff-panel" data-dc-delete-impact>
          <p class="dc-sub">{{ t('concepts.deleteImpactTitle') }}</p>
          <p v-if="(deleteImpact.totalOccurrences ?? 0) === 0" class="db-muted">{{ t('concepts.deleteNoImpact') }}</p>
          <template v-else>
            <p class="db-muted">
              {{
                t('concepts.deleteImpactDesc', {
                  lectures: deleteImpact.totalLectures ?? 0,
                  count: deleteImpact.totalOccurrences ?? 0,
                })
              }}
            </p>
            <div v-for="imp in deleteImpact.impact" :key="imp.relDocsPath" style="margin-top:0.4rem;">
              <p class="db-muted">{{ imp.code }} · {{ imp.title }} ({{ imp.count }})</p>
              <pre class="lec-diff-pre"><template v-for="(ln, i) in parseUnifiedDiffLines(imp.patch)" :key="`dcd-${imp.code}-${i}`"><span :class="ln.type === 'add' ? 'lec-diff-line-add' : ln.type === 'del' ? 'lec-diff-line-del' : ''">{{ ln.text }}
</span></template></pre>
            </div>
          </template>
          <div class="lec-draft-actions" style="margin-top:0.5rem;">
            <button
              type="button"
              class="lec-cbtn lec-cbtn-danger"
              data-dc-confirm-delete
              :disabled="busy"
              @click="handleExecuteDelete"
            >
              {{ t('concepts.confirmDeleteBtn') }}
            </button>
          </div>
        </div>

        <p v-if="feedback && (isDevMode || !feedbackIsError)" :style="{ margin: '0.6rem 0 0', fontSize: '0.82rem', color: feedbackIsError ? 'var(--lec-danger)' : 'var(--lec-done-text)' }">
          {{ feedback }}
        </p>
      </div>
    </div>
  </div>
</template>

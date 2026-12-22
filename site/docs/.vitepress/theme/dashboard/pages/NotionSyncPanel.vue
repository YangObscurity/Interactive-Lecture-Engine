<script setup lang="ts">
/**
 * NotionSyncPanel.vue — Online Notion Dynamic Sync configuration, dry-run preview,
 * confirmation-gated apply, and 4-tab diff inspection panel.
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useT } from '../../../i18n/useT.ts'
import {
  createDefaultNotionSyncConfig,
  validateSafeLectureRegex,
  type NotionSyncConfig,
  type NotionSyncLastRun,
  type NotionSyncRunResult,
  type NotionSyncUnmatchedCandidate,
} from '../../api/admin'
import { dashboardClient } from '../dashboardClient'
import { shortDateTime } from '../dashboardData'
import DbUnavailable from '../DbUnavailable.vue'
import { ask, canAccessPage, dashboardState, registerModel, say, touchModels } from '../useDashboard'

type DiffTabId = 'statusChanges' | 'newNodes' | 'prereqChanges' | 'unmatched'

const { t } = useT()

const isOnline = computed(() => dashboardState.mode === 'online' && canAccessPage('runtime'))

const loading = ref(false)
const saving = ref(false)
const previewing = ref(false)
const applying = ref(false)
const busy = computed(() => loading.value || saving.value || previewing.value || applying.value)

const tokenConfigured = ref(false)
const graphFileResolved = ref<string | null>(null)
const lastSync = ref<NotionSyncLastRun | null>(null)
const runResult = ref<NotionSyncRunResult | null>(null)
const activeDiffTab = ref<DiffTabId>('statusChanges')

const errorMessage = ref('')
const statusMessage = ref('')

const savedConfig = ref<NotionSyncConfig>(createDefaultNotionSyncConfig())
const form = reactive<NotionSyncConfig>(createDefaultNotionSyncConfig())
const kwInput = reactive({
  completed: savedConfig.value.statusKeywords.completed.join(', '),
  in_progress: savedConfig.value.statusKeywords.in_progress.join(', '),
  not_started: savedConfig.value.statusKeywords.not_started.join(', '),
})

function cloneConfig(cfg: NotionSyncConfig): NotionSyncConfig {
  return {
    databaseId: cfg.databaseId,
    titleProperty: cfg.titleProperty,
    idProperty: cfg.idProperty,
    statusProperty: cfg.statusProperty,
    prereqProperty: cfg.prereqProperty,
    lectureIdPattern: cfg.lectureIdPattern,
    statusKeywords: {
      completed: [...cfg.statusKeywords.completed],
      in_progress: [...cfg.statusKeywords.in_progress],
      not_started: [...cfg.statusKeywords.not_started],
    },
    enableTitleFallback: cfg.enableTitleFallback,
    titleFallbackThreshold: cfg.titleFallbackThreshold,
    syncPrerequisites: cfg.syncPrerequisites,
    includeNewNodes: cfg.includeNewNodes,
    targetUserId: cfg.targetUserId,
  }
}

function parseKeywords(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,\uFF0C]/)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeConfig(cfg: Partial<NotionSyncConfig> | null | undefined): NotionSyncConfig {
  const def = createDefaultNotionSyncConfig()
  const src = cfg ?? {}
  return {
    databaseId: typeof src.databaseId === 'string' ? src.databaseId.trim() : def.databaseId,
    titleProperty: typeof src.titleProperty === 'string' ? src.titleProperty.trim() : def.titleProperty,
    idProperty: typeof src.idProperty === 'string' ? src.idProperty.trim() : def.idProperty,
    statusProperty: typeof src.statusProperty === 'string' ? src.statusProperty.trim() : def.statusProperty,
    prereqProperty: typeof src.prereqProperty === 'string' ? src.prereqProperty.trim() : def.prereqProperty,
    lectureIdPattern: typeof src.lectureIdPattern === 'string' ? src.lectureIdPattern : def.lectureIdPattern,
    statusKeywords: {
      completed: Array.isArray(src.statusKeywords?.completed)
        ? src.statusKeywords.completed.map((x) => String(x).trim()).filter(Boolean)
        : [...def.statusKeywords.completed],
      in_progress: Array.isArray(src.statusKeywords?.in_progress)
        ? src.statusKeywords.in_progress.map((x) => String(x).trim()).filter(Boolean)
        : [...def.statusKeywords.in_progress],
      not_started: Array.isArray(src.statusKeywords?.not_started)
        ? src.statusKeywords.not_started.map((x) => String(x).trim()).filter(Boolean)
        : [...def.statusKeywords.not_started],
    },
    enableTitleFallback:
      typeof src.enableTitleFallback === 'boolean' ? src.enableTitleFallback : def.enableTitleFallback,
    titleFallbackThreshold:
      typeof src.titleFallbackThreshold === 'number' && Number.isFinite(src.titleFallbackThreshold)
        ? src.titleFallbackThreshold
        : def.titleFallbackThreshold,
    syncPrerequisites: typeof src.syncPrerequisites === 'boolean' ? src.syncPrerequisites : def.syncPrerequisites,
    includeNewNodes: typeof src.includeNewNodes === 'boolean' ? src.includeNewNodes : def.includeNewNodes,
    targetUserId: typeof src.targetUserId === 'string' ? src.targetUserId.trim() : def.targetUserId,
  }
}

function applySavedToDraft(cfg: NotionSyncConfig): void {
  const norm = normalizeConfig(cfg)
  savedConfig.value = cloneConfig(norm)
  Object.assign(form, cloneConfig(norm))
  kwInput.completed = norm.statusKeywords.completed.join(', ')
  kwInput.in_progress = norm.statusKeywords.in_progress.join(', ')
  kwInput.not_started = norm.statusKeywords.not_started.join(', ')
  touchModels()
}

function buildDraftConfig(): NotionSyncConfig {
  return {
    databaseId: form.databaseId.trim(),
    titleProperty: form.titleProperty.trim(),
    idProperty: form.idProperty.trim(),
    statusProperty: form.statusProperty.trim(),
    prereqProperty: form.prereqProperty.trim(),
    lectureIdPattern: form.lectureIdPattern,
    statusKeywords: {
      completed: parseKeywords(kwInput.completed),
      in_progress: parseKeywords(kwInput.in_progress),
      not_started: parseKeywords(kwInput.not_started),
    },
    enableTitleFallback: Boolean(form.enableTitleFallback),
    titleFallbackThreshold: Number(form.titleFallbackThreshold),
    syncPrerequisites: Boolean(form.syncPrerequisites),
    includeNewNodes: Boolean(form.includeNewNodes),
    targetUserId: form.targetUserId.trim(),
  }
}

const regexError = computed(() => {
  const pattern = form.lectureIdPattern.trim()
  if (!pattern) return t('dsh.ns.errRegexRequired')
  const check = validateSafeLectureRegex(pattern)
  if (!check) return ''
  if (check.code === 'too_long') return t('dsh.ns.errRegexTooLong')
  if (check.code === 'control_chars') return t('dsh.ns.errRegexControl')
  if (check.code === 'unsafe_nested' || check.code === 'unsafe_backref') return t('dsh.ns.errRegexUnsafe')
  return t('dsh.ns.errRegexInvalid', { error: check.detail ?? '' })
})

const thresholdError = computed(() => {
  const num = Number(form.titleFallbackThreshold)
  if (!Number.isFinite(num) || num < 0.3 || num > 1.0) {
    return t('dsh.ns.errThresholdRange')
  }
  return ''
})

const hasValidationError = computed(() => Boolean(regexError.value || thresholdError.value))

const dirtyFields = computed(() => {
  const s = savedConfig.value
  const d = buildDraftConfig()
  return {
    databaseId: d.databaseId !== s.databaseId,
    props:
      d.titleProperty !== s.titleProperty ||
      d.idProperty !== s.idProperty ||
      d.statusProperty !== s.statusProperty ||
      d.prereqProperty !== s.prereqProperty,
    lectureIdPattern: d.lectureIdPattern !== s.lectureIdPattern,
    statusKeywords:
      JSON.stringify(d.statusKeywords.completed) !== JSON.stringify(s.statusKeywords.completed) ||
      JSON.stringify(d.statusKeywords.in_progress) !== JSON.stringify(s.statusKeywords.in_progress) ||
      JSON.stringify(d.statusKeywords.not_started) !== JSON.stringify(s.statusKeywords.not_started),
    options:
      d.enableTitleFallback !== s.enableTitleFallback ||
      d.titleFallbackThreshold !== s.titleFallbackThreshold ||
      d.syncPrerequisites !== s.syncPrerequisites ||
      d.includeNewNodes !== s.includeNewNodes,
    targetUserId: d.targetUserId !== s.targetUserId,
  }
})

const dirty = computed(() => {
  const f = dirtyFields.value
  return f.databaseId || f.props || f.lectureIdPattern || f.statusKeywords || f.options || f.targetUserId
})

function onFieldEdited(): void {
  errorMessage.value = ''
  statusMessage.value = ''
  touchModels()
}

async function loadConfig(): Promise<void> {
  if (!isOnline.value) return
  loading.value = true
  errorMessage.value = ''
  const res = await dashboardClient.fetchNotionSyncConfig()
  loading.value = false
  if (res.ok && res.data) {
    tokenConfigured.value = Boolean(res.data.tokenConfigured)
    graphFileResolved.value = res.data.graphFileResolved ?? null
    lastSync.value = res.data.lastSync ?? null
    applySavedToDraft(res.data.config)
  } else {
    errorMessage.value = res.error ?? 'load_failed'
  }
}

async function saveConfig(): Promise<boolean> {
  if (!isOnline.value) return false
  if (hasValidationError.value) return false
  saving.value = true
  errorMessage.value = ''
  statusMessage.value = ''
  const payload = buildDraftConfig()
  const res = await dashboardClient.saveNotionSyncConfig(payload)
  saving.value = false
  if (res.ok && res.data) {
    tokenConfigured.value = Boolean(res.data.tokenConfigured)
    graphFileResolved.value = res.data.graphFileResolved ?? null
    applySavedToDraft(res.data.config)
    statusMessage.value = t('dsh.ns.savedOk')
    say(t('dsh.ns.savedOk'))
    return true
  }
  const detailsText = res.details?.length ? ` (${res.details.join('; ')})` : ''
  errorMessage.value = `${res.error ?? 'save_failed'}${detailsText}`
  return false
}

function discardConfig(): void {
  errorMessage.value = ''
  statusMessage.value = ''
  applySavedToDraft(savedConfig.value)
}

async function onPreview(): Promise<void> {
  if (!isOnline.value || busy.value || hasValidationError.value) return
  const draft = buildDraftConfig()
  if (!draft.databaseId) {
    errorMessage.value = t('dsh.ns.errDatabaseIdMissing')
    return
  }
  previewing.value = true
  errorMessage.value = ''
  statusMessage.value = ''
  const res = await dashboardClient.previewNotionSync({
    config: draft,
    ...(draft.targetUserId ? { targetUserId: draft.targetUserId } : {}),
  })
  previewing.value = false
  if (res.ok && res.data) {
    runResult.value = res.data
    activeDiffTab.value = 'statusChanges'
    statusMessage.value = t('dsh.ns.previewOk', {
      total: res.data.stats.totalNotionPages,
      changes: res.data.stats.statusChangeCount,
    })
  } else {
    const detailsText = res.details?.length ? ` (${res.details.join('; ')})` : ''
    errorMessage.value = `${res.error ?? 'preview_failed'}${detailsText}`
  }
}

async function onApply(): Promise<void> {
  if (!isOnline.value || busy.value || hasValidationError.value) return
  const draft = buildDraftConfig()
  if (!draft.databaseId) {
    errorMessage.value = t('dsh.ns.errDatabaseIdMissing')
    return
  }

  const facts: Array<[string, string]> = [
    [t('dsh.ns.databaseId'), draft.databaseId],
    [t('dsh.ns.targetUserId'), draft.targetUserId || t('dsh.ns.targetUserCurrent')],
    [t('dsh.ns.syncPrerequisites'), draft.syncPrerequisites ? t('dsh.common.enabled') : t('dsh.common.disabled')],
    [t('dsh.ns.includeNewNodes'), draft.includeNewNodes ? t('dsh.common.enabled') : t('dsh.common.disabled')],
  ]
  if (runResult.value?.dryRun) {
    facts.push([
      t('dsh.ns.figStatusChanges'),
      String(runResult.value.stats.statusChangeCount),
    ])
    facts.push([
      t('dsh.ns.figNewNodes'),
      String(runResult.value.stats.newNodeCount),
    ])
  }

  const choice = await ask({
    title: t('dsh.ns.confirmApplyTitle'),
    intro: t('dsh.ns.confirmApplyIntro'),
    facts,
    warning: t('dsh.ns.confirmApplyWarn'),
    buttons: [
      { value: 'cancel', label: t('dsh.common.cancel') },
      { value: 'apply', label: t('dsh.ns.confirmApplyBtn'), kind: 'primary' },
    ],
  })
  if (choice !== 'apply') return

  applying.value = true
  errorMessage.value = ''
  statusMessage.value = ''
  const res = await dashboardClient.applyNotionSync({
    config: draft,
    ...(draft.targetUserId ? { targetUserId: draft.targetUserId } : {}),
    updateGraphFile: true,
  })
  applying.value = false
  if (res.ok && res.data) {
    runResult.value = res.data
    activeDiffTab.value = 'statusChanges'
    lastSync.value = {
      ranAt: res.data.ranAt,
      targetUserId: res.data.targetUserId,
      ...(res.data.truncated ? { truncated: true } : {}),
      stats: res.data.stats,
      ...(res.data.progressUpsertedCount !== undefined
        ? { progressUpsertedCount: res.data.progressUpsertedCount }
        : {}),
      ...(res.data.graphUpdated !== undefined ? { graphUpdated: res.data.graphUpdated } : {}),
      ...(res.data.graphFilePath !== undefined ? { graphFilePath: res.data.graphFilePath } : {}),
      ...(res.data.graphWarning !== undefined ? { graphWarning: res.data.graphWarning } : {}),
    }
    const msg = t('dsh.ns.applyOk', { upserted: res.data.progressUpsertedCount ?? 0 })
    statusMessage.value = msg
    say(msg)
  } else {
    const detailsText = res.details?.length ? ` (${res.details.join('; ')})` : ''
    errorMessage.value = `${res.error ?? 'apply_failed'}${detailsText}`
  }
}

const diffTabs = computed<ReadonlyArray<{ id: DiffTabId; label: string; count: number }>>(() => {
  const r = runResult.value
  return [
    { id: 'statusChanges', label: t('dsh.ns.figStatusChanges'), count: r?.statusChanges.length ?? 0 },
    { id: 'newNodes', label: t('dsh.ns.figNewNodes'), count: r?.newNodes.length ?? 0 },
    { id: 'prereqChanges', label: t('dsh.ns.figPrereqChanges'), count: r?.prereqChanges.length ?? 0 },
    { id: 'unmatched', label: t('dsh.ns.figUnmatched'), count: r?.unmatched.length ?? 0 },
  ]
})

function formatUnmatchedCandidates(candidates?: readonly NotionSyncUnmatchedCandidate[]): string {
  if (!candidates?.length) return '—'
  return candidates
    .map((c) => {
      const pct = Number.isFinite(c.score) ? `${Math.round(c.score * 100)}%` : ''
      const meta = [c.title, pct].filter(Boolean).join(', ')
      return meta ? `${c.lectureId} (${meta})` : c.lectureId
    })
    .join(', ')
}

function onDiffTabKey(e: KeyboardEvent, idx: number): void {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
  e.preventDefault()
  const list = diffTabs.value
  const next = list[(idx + (e.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length]
  if (!next) return
  activeDiffTab.value = next.id
  const host = (e.currentTarget as HTMLElement).parentElement
  setTimeout(() => host?.querySelector<HTMLElement>(`[data-ns-tab="${next.id}"]`)?.focus(), 0)
}

let unregister: (() => void) | null = null

onMounted(() => {
  unregister = registerModel('notion-sync', {
    page: 'runtime',
    dirty: () => isOnline.value && dirty.value,
    save: saveConfig,
    discard: discardConfig,
  })
  if (isOnline.value) {
    void loadConfig()
  }
})

onBeforeUnmount(() => {
  unregister?.()
})
</script>

<template>
  <section v-if="!isOnline" class="db-panel" data-ns-unavailable>
    <header>
      <h3>{{ t('dsh.ns.title') }}</h3>
      <span class="db-hm">{{ t('dsh.rt.online') }}</span>
    </header>
    <div class="db-pbody">
      <DbUnavailable id="notion-sync" :what="t('dsh.ns.title')" :why="t('dsh.ns.onlineOnlyWhy')" />
    </div>
  </section>

  <div v-else class="db-grid" data-notion-sync-panel>
    <!-- Connection & Last Run Card -->
    <section class="db-panel" data-ns-conn-panel>
      <header>
        <h3>{{ t('dsh.ns.connTitle') }}</h3>
        <button type="button" class="db-btn sm" :disabled="busy" data-ns-refresh @click="loadConfig">
          {{ t('dsh.ns.refreshBtn') }}
        </button>
      </header>
      <div class="db-pbody db-grid">
        <div v-if="!tokenConfigured" class="db-banner" role="note" data-ns-token-banner>
          <span class="db-info" aria-hidden="true"></span>
          <span>{{ t('dsh.ns.tokenMissingBanner') }}</span>
        </div>

        <dl class="db-kv">
          <dt>{{ t('dsh.ns.tokenLabel') }}</dt>
          <dd>
            <span class="db-stat" data-ns-token-badge>
              <span class="dm" :data-k="tokenConfigured ? 'ok' : 'warn'" aria-hidden="true"></span>
              {{ tokenConfigured ? t('dsh.ns.tokenConfigured') : t('dsh.ns.tokenMissing') }}
            </span>
          </dd>
          <dt>{{ t('dsh.ns.graphPathLabel') }}</dt>
          <dd class="db-mono db-small" data-ns-graph-path>
            {{ graphFileResolved || t('dsh.ns.graphUnset') }}
          </dd>
          <dt>{{ t('dsh.ns.lastSyncLabel') }}</dt>
          <dd data-ns-last-sync>
            <template v-if="lastSync">
              {{
                t('dsh.ns.lastSyncSummary', {
                  time: shortDateTime(lastSync.ranAt),
                  user: lastSync.targetUserId,
                  matched: lastSync.stats.matchedCount,
                  total: lastSync.stats.totalNotionPages,
                  status: lastSync.stats.statusChangeCount,
                  added: lastSync.stats.newNodeCount,
                  prereq: lastSync.stats.prereqChangeCount,
                  unmatched: lastSync.stats.unmatchedCount,
                })
              }}
            </template>
            <span v-else class="db-muted">{{ t('dsh.ns.lastSyncNone') }}</span>
          </dd>
        </dl>
      </div>
    </section>

    <div v-if="errorMessage" class="db-errbox" role="alert" data-ns-error>
      {{ errorMessage }}
    </div>

    <div v-if="statusMessage" class="db-banner" role="status" data-ns-status>
      <span class="db-info" aria-hidden="true"></span>
      <span>{{ statusMessage }}</span>
    </div>

    <!-- Rule Config Form -->
    <section class="db-panel" data-ns-config-panel>
      <header>
        <h3>{{ t('dsh.ns.configTitle') }}</h3>
        <span class="db-hm">{{ t('dsh.ns.configHint') }}</span>
      </header>

      <div class="db-frow one">
        <label class="db-fl" for="ns-database-id">
          {{ t('dsh.ns.databaseId') }}
          <small>{{ t('dsh.ns.databaseIdHint') }}</small>
        </label>
        <div class="db-fld" :class="{ dirty: dirtyFields.databaseId }">
          <input
            id="ns-database-id"
            v-model="form.databaseId"
            type="text"
            class="db-in db-mono"
            :placeholder="t('dsh.ns.databaseIdPh')"
            data-ns-input="databaseId"
            @input="onFieldEdited"
          />
        </div>
      </div>

      <div class="db-frow one">
        <div class="db-fl">
          {{ t('dsh.ns.propMapping') }}
          <small>{{ t('dsh.ns.propMappingHint') }}</small>
        </div>
        <div class="db-fld" :class="{ dirty: dirtyFields.props }">
          <div class="db-two">
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-prop-title">{{ t('dsh.ns.titleProperty') }}</label>
              <input
                id="ns-prop-title"
                v-model="form.titleProperty"
                type="text"
                class="db-in"
                data-ns-input="titleProperty"
                @input="onFieldEdited"
              />
            </div>
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-prop-id">{{ t('dsh.ns.idProperty') }}</label>
              <input
                id="ns-prop-id"
                v-model="form.idProperty"
                type="text"
                class="db-in"
                data-ns-input="idProperty"
                @input="onFieldEdited"
              />
            </div>
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-prop-status">{{ t('dsh.ns.statusProperty') }}</label>
              <input
                id="ns-prop-status"
                v-model="form.statusProperty"
                type="text"
                class="db-in"
                data-ns-input="statusProperty"
                @input="onFieldEdited"
              />
            </div>
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-prop-prereq">{{ t('dsh.ns.prereqProperty') }}</label>
              <input
                id="ns-prop-prereq"
                v-model="form.prereqProperty"
                type="text"
                class="db-in"
                data-ns-input="prereqProperty"
                @input="onFieldEdited"
              />
            </div>
          </div>
        </div>
      </div>

      <div class="db-frow one">
        <label class="db-fl" for="ns-lecture-regex">
          {{ t('dsh.ns.lectureIdPattern') }}
          <small>{{ t('dsh.ns.lectureIdPatternHint') }}</small>
        </label>
        <div class="db-fld" :class="{ dirty: dirtyFields.lectureIdPattern }">
          <input
            id="ns-lecture-regex"
            v-model="form.lectureIdPattern"
            type="text"
            class="db-in db-mono"
            :aria-invalid="regexError ? 'true' : undefined"
            data-ns-input="lectureIdPattern"
            @input="onFieldEdited"
          />
          <span v-if="regexError" class="db-err db-small" role="alert" data-ns-regex-error>
            <span class="dm" data-k="bad" aria-hidden="true"></span>{{ regexError }}
          </span>
        </div>
      </div>

      <div class="db-frow one">
        <div class="db-fl">
          {{ t('dsh.ns.statusKeywords') }}
          <small>{{ t('dsh.ns.statusKeywordsHint') }}</small>
        </div>
        <div class="db-fld" :class="{ dirty: dirtyFields.statusKeywords }">
          <div class="db-ns-kws">
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-kw-completed">{{ t('dsh.ns.kwCompleted') }}</label>
              <input
                id="ns-kw-completed"
                v-model="kwInput.completed"
                type="text"
                class="db-in"
                data-ns-input="keywordsCompleted"
                @input="onFieldEdited"
              />
            </div>
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-kw-progress">{{ t('dsh.ns.kwInProgress') }}</label>
              <input
                id="ns-kw-progress"
                v-model="kwInput.in_progress"
                type="text"
                class="db-in"
                data-ns-input="keywordsInProgress"
                @input="onFieldEdited"
              />
            </div>
            <div class="db-ns-kw-fld">
              <label class="db-ns-kw-lbl" for="ns-kw-notstarted">{{ t('dsh.ns.kwNotStarted') }}</label>
              <input
                id="ns-kw-notstarted"
                v-model="kwInput.not_started"
                type="text"
                class="db-in"
                data-ns-input="keywordsNotStarted"
                @input="onFieldEdited"
              />
            </div>
          </div>
        </div>
      </div>

      <div class="db-frow one">
        <div class="db-fl">{{ t('dsh.ns.matchingOptions') }}</div>
        <div class="db-fld" :class="{ dirty: dirtyFields.options }">
          <div class="db-ns-optrow">
            <label class="db-ck">
              <input
                v-model="form.enableTitleFallback"
                type="checkbox"
                data-ns-input="enableTitleFallback"
                @change="onFieldEdited"
              />
              {{ t('dsh.ns.enableTitleFallback') }}
            </label>
            <label class="db-ns-thresh" for="ns-threshold">
              <span>{{ t('dsh.ns.thresholdLabel') }}</span>
              <input
                id="ns-threshold"
                v-model.number="form.titleFallbackThreshold"
                type="number"
                step="0.05"
                min="0.3"
                max="1"
                class="db-in db-ns-num db-mono"
                :disabled="!form.enableTitleFallback"
                :aria-invalid="thresholdError ? 'true' : undefined"
                data-ns-input="titleFallbackThreshold"
                @input="onFieldEdited"
              />
            </label>
          </div>
          <span v-if="thresholdError" class="db-err db-small" role="alert" data-ns-threshold-error>
            <span class="dm" data-k="bad" aria-hidden="true"></span>{{ thresholdError }}
          </span>
          <div class="db-opts">
            <label class="db-ck">
              <input
                v-model="form.syncPrerequisites"
                type="checkbox"
                data-ns-input="syncPrerequisites"
                @change="onFieldEdited"
              />
              {{ t('dsh.ns.syncPrerequisites') }}
            </label>
            <label class="db-ck">
              <input
                v-model="form.includeNewNodes"
                type="checkbox"
                data-ns-input="includeNewNodes"
                @change="onFieldEdited"
              />
              {{ t('dsh.ns.includeNewNodes') }}
            </label>
          </div>
        </div>
      </div>

      <div class="db-frow one">
        <label class="db-fl" for="ns-target-user">
          {{ t('dsh.ns.targetUserId') }}
          <small>{{ t('dsh.ns.targetUserIdHint') }}</small>
        </label>
        <div class="db-fld" :class="{ dirty: dirtyFields.targetUserId }">
          <input
            id="ns-target-user"
            v-model="form.targetUserId"
            type="text"
            class="db-in db-mono"
            :placeholder="t('dsh.ns.targetUserCurrent')"
            data-ns-input="targetUserId"
            @input="onFieldEdited"
          />
        </div>
      </div>

      <div class="db-ns-actions" data-ns-actions>
        <span class="db-st">
          {{ dirty ? t('dsh.common.unsavedChanges') : t('dsh.common.allSaved') }}
        </span>
        <button
          type="button"
          class="db-btn"
          :disabled="!dirty || busy"
          data-ns-discard
          @click="discardConfig"
        >
          {{ t('dsh.common.discard') }}
        </button>
        <button
          type="button"
          class="db-btn"
          :disabled="busy || hasValidationError || !dirty"
          data-ns-save
          @click="saveConfig"
        >
          {{ saving ? t('dsh.common.saving') : t('dsh.ns.saveBtn') }}
        </button>
        <button
          type="button"
          class="db-btn"
          :disabled="busy || hasValidationError || !tokenConfigured || !form.databaseId.trim()"
          data-ns-preview
          @click="onPreview"
        >
          {{ previewing ? t('dsh.ns.previewing') : t('dsh.ns.previewBtn') }}
        </button>
        <button
          type="button"
          class="db-btn primary"
          :disabled="busy || hasValidationError || !tokenConfigured || !form.databaseId.trim()"
          data-ns-apply
          @click="onApply"
        >
          {{ applying ? t('dsh.ns.applying') : t('dsh.ns.applyBtn') }}
        </button>
      </div>
    </section>

    <!-- Diff Result Panel -->
    <section v-if="runResult" class="db-panel" data-ns-result-panel>
      <header>
        <h3>{{ runResult.dryRun ? t('dsh.ns.previewResultTitle') : t('dsh.ns.applyResultTitle') }}</h3>
        <span class="db-hm db-mono">
          {{ shortDateTime(runResult.ranAt) }} · {{ runResult.targetUserId }}
        </span>
      </header>

      <div class="db-pbody db-grid">
        <div v-if="runResult.truncated" class="db-banner" role="note" data-ns-truncated-banner>
          <span class="db-info" aria-hidden="true"></span>
          <span>{{ t('dsh.ns.truncatedWarning') }}</span>
        </div>

        <div v-if="!runResult.dryRun" class="db-ns-apply-meta" data-ns-apply-summary>
          <div>
            {{
              t('dsh.ns.applyWriteSummary', {
                upserted: runResult.progressUpsertedCount ?? 0,
                graph: runResult.graphUpdated
                  ? t('dsh.ns.graphUpdatedYes', { path: runResult.graphFilePath ?? '' })
                  : t('dsh.ns.graphUpdatedNo'),
              })
            }}
          </div>
          <div v-if="runResult.graphWarning" class="db-warn db-small" data-ns-graph-warning>
            <span class="dm" data-k="warn" aria-hidden="true"></span>{{ runResult.graphWarning }}
          </div>
        </div>

        <div class="db-figs" data-ns-figs>
          <div data-ns-fig="statusChanges">
            <b>{{ runResult.stats.statusChangeCount }}</b>
            <span>{{ t('dsh.ns.figStatusChanges') }}</span>
            <small>{{ t('dsh.ns.figMatchedSub', { matched: runResult.stats.matchedCount, total: runResult.stats.totalNotionPages }) }}</small>
          </div>
          <div data-ns-fig="newNodes">
            <b>{{ runResult.stats.newNodeCount }}</b>
            <span>{{ t('dsh.ns.figNewNodes') }}</span>
            <small>{{ t('dsh.ns.figNewNodesSub') }}</small>
          </div>
          <div data-ns-fig="prereqChanges">
            <b>{{ runResult.stats.prereqChangeCount }}</b>
            <span>{{ t('dsh.ns.figPrereqChanges') }}</span>
            <small>{{ t('dsh.ns.figPrereqSub') }}</small>
          </div>
          <div data-ns-fig="unmatched">
            <b>{{ runResult.stats.unmatchedCount }}</b>
            <span>{{ t('dsh.ns.figUnmatched') }}</span>
            <small>{{ t('dsh.ns.figUnmatchedSub') }}</small>
          </div>
        </div>

        <div class="db-tabs in" role="tablist" :aria-label="t('dsh.ns.diffTabsLabel')" data-ns-diff-tabs>
          <button
            v-for="(tab, idx) in diffTabs"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="activeDiffTab === tab.id"
            :tabindex="activeDiffTab === tab.id ? 0 : -1"
            :data-ns-tab="tab.id"
            @click="activeDiffTab = tab.id"
            @keydown="onDiffTabKey($event, idx)"
          >
            <span>{{ tab.label }}</span>
            <span class="db-ns-cnt">{{ tab.count }}</span>
          </button>
        </div>

        <!-- Status Changes Table -->
        <div v-if="activeDiffTab === 'statusChanges'">
          <div v-if="!runResult.statusChanges.length" class="db-empty" data-ns-empty="statusChanges">
            <span>{{ t('dsh.ns.emptyStatusChanges') }}</span>
          </div>
          <div v-else class="db-tw">
            <table class="db-t" data-ns-table="statusChanges">
              <thead>
                <tr>
                  <th>{{ t('dsh.ns.colLecture') }}</th>
                  <th>{{ t('dsh.ns.colTitle') }}</th>
                  <th>{{ t('dsh.ns.colStatusDiff') }}</th>
                  <th>{{ t('dsh.ns.colMatchedBy') }}</th>
                  <th>{{ t('dsh.ns.colRawStatus') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in runResult.statusChanges" :key="item.notionPageId" data-ns-row="statusChanges">
                  <td :data-l="t('dsh.ns.colLecture')" class="db-mono db-small">
                    <code>{{ item.lectureId || item.nodeId || item.notionPageId }}</code>
                    <span v-if="item.lectureId && item.nodeId && item.lectureId !== item.nodeId" class="db-muted"> ({{ item.nodeId }})</span>
                  </td>
                  <td :data-l="t('dsh.ns.colTitle')">{{ item.title }}</td>
                  <td :data-l="t('dsh.ns.colStatusDiff')">
                    <span class="db-ns-diff">
                      <span class="db-ns-pill">{{ item.fromStatus }}</span>
                      <span>-&gt;</span>
                      <span class="db-ns-pill add">{{ item.toStatus }}</span>
                    </span>
                  </td>
                  <td :data-l="t('dsh.ns.colMatchedBy')" class="db-mono db-small">{{ item.matchedBy }}</td>
                  <td :data-l="t('dsh.ns.colRawStatus')" class="db-small">
                    <span>{{ item.rawNotionStatus }}</span>
                    <div v-if="item.warning" class="db-warn">{{ item.warning }}</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- New Nodes Table -->
        <div v-else-if="activeDiffTab === 'newNodes'">
          <div v-if="!runResult.newNodes.length" class="db-empty" data-ns-empty="newNodes">
            <span>{{ t('dsh.ns.emptyNewNodes') }}</span>
          </div>
          <div v-else class="db-tw">
            <table class="db-t" data-ns-table="newNodes">
              <thead>
                <tr>
                  <th>{{ t('dsh.ns.colLecture') }}</th>
                  <th>{{ t('dsh.ns.colTitle') }}</th>
                  <th>{{ t('dsh.ns.colStatus') }}</th>
                  <th>{{ t('dsh.ns.colPrereqs') }}</th>
                  <th>{{ t('dsh.ns.colPageId') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="node in runResult.newNodes" :key="node.notionPageId" data-ns-row="newNodes">
                  <td :data-l="t('dsh.ns.colLecture')" class="db-mono db-small">
                    <code>{{ node.lectureId || node.nodeId || node.notionPageId }}</code>
                    <span v-if="node.lectureId && node.nodeId && node.lectureId !== node.nodeId" class="db-muted"> ({{ node.nodeId }})</span>
                  </td>
                  <td :data-l="t('dsh.ns.colTitle')">{{ node.title }}</td>
                  <td :data-l="t('dsh.ns.colStatus')">
                    <span class="db-ns-pill add">{{ node.status }}</span>
                  </td>
                  <td :data-l="t('dsh.ns.colPrereqs')" class="db-mono db-small">
                    {{ node.prerequisites.length ? node.prerequisites.join(', ') : '—' }}
                  </td>
                  <td :data-l="t('dsh.ns.colPageId')" class="db-mono db-small">{{ node.notionPageId }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Prereq Changes Table -->
        <div v-else-if="activeDiffTab === 'prereqChanges'">
          <div v-if="!runResult.prereqChanges.length" class="db-empty" data-ns-empty="prereqChanges">
            <span>{{ t('dsh.ns.emptyPrereqChanges') }}</span>
          </div>
          <div v-else class="db-tw">
            <table class="db-t" data-ns-table="prereqChanges">
              <thead>
                <tr>
                  <th>{{ t('dsh.ns.colLecture') }}</th>
                  <th>{{ t('dsh.ns.colTitle') }}</th>
                  <th>{{ t('dsh.ns.colAdded') }}</th>
                  <th>{{ t('dsh.ns.colRemoved') }}</th>
                  <th>{{ t('dsh.ns.colBeforeAfter') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="ch in runResult.prereqChanges" :key="ch.nodeId" data-ns-row="prereqChanges">
                  <td :data-l="t('dsh.ns.colLecture')" class="db-mono db-small">
                    <code>{{ ch.lectureId || ch.nodeId }}</code>
                    <span v-if="ch.lectureId && ch.nodeId && ch.lectureId !== ch.nodeId" class="db-muted"> ({{ ch.nodeId }})</span>
                  </td>
                  <td :data-l="t('dsh.ns.colTitle')">{{ ch.title }}</td>
                  <td :data-l="t('dsh.ns.colAdded')">
                    <span class="db-ns-diff">
                      <span v-for="a in ch.added" :key="a" class="db-ns-pill add">+{{ a }}</span>
                      <span v-if="!ch.added.length" class="db-muted">—</span>
                    </span>
                  </td>
                  <td :data-l="t('dsh.ns.colRemoved')">
                    <span class="db-ns-diff">
                      <span v-for="rem in ch.removed" :key="rem" class="db-ns-pill del">-{{ rem }}</span>
                      <span v-if="!ch.removed.length" class="db-muted">—</span>
                    </span>
                  </td>
                  <td :data-l="t('dsh.ns.colBeforeAfter')" class="db-mono db-small">
                    {{ ch.before.join(', ') || '[]' }} -&gt; {{ ch.after.join(', ') || '[]' }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Unmatched Table -->
        <div v-else>
          <div v-if="!runResult.unmatched.length" class="db-empty" data-ns-empty="unmatched">
            <span>{{ t('dsh.ns.emptyUnmatched') }}</span>
          </div>
          <div v-else class="db-tw">
            <table class="db-t" data-ns-table="unmatched">
              <thead>
                <tr>
                  <th>{{ t('dsh.ns.colTitle') }}</th>
                  <th>{{ t('dsh.ns.colRawId') }}</th>
                  <th>{{ t('dsh.ns.colRawStatus') }}</th>
                  <th>{{ t('dsh.ns.colReason') }}</th>
                  <th>{{ t('dsh.ns.colCandidates') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="u in runResult.unmatched" :key="u.notionPageId" data-ns-row="unmatched">
                  <td :data-l="t('dsh.ns.colTitle')">{{ u.title || u.notionPageId }}</td>
                  <td :data-l="t('dsh.ns.colRawId')" class="db-mono db-small">{{ u.rawId || '—' }}</td>
                  <td :data-l="t('dsh.ns.colRawStatus')" class="db-small">{{ u.rawStatus || '—' }}</td>
                  <td :data-l="t('dsh.ns.colReason')" class="db-mono db-small">{{ u.reason }}</td>
                  <td :data-l="t('dsh.ns.colCandidates')" class="db-mono db-small">
                    {{ formatUnmatchedCandidates(u.candidates) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

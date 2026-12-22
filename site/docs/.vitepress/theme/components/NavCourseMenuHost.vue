<script setup lang="ts">
/**
 * theme/components/NavCourseMenuHost.vue - Topbar controller & slot host for NavCourseMenu (WP-F4).
 *
 * Replaces the flat "课程组" dropdown with a two-column accessible menu per spec board §04.1.
 * Desktop: flyout panel with group preview and lecture status.
 * Mobile: collapsible accordion list in the phone drawer.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useData, useRoute, useRouter } from 'vitepress'
import { useT } from '../../i18n/useT.ts'
import { getRootLang, langLabel, normalizeLang, pickLocalized, type LangCode } from '../../i18n/index.ts'
import type { GroupI18n, I18nLectureMeta, I18nPages } from '../../i18n/data.ts'
import { localePrefix, localizedLecture } from '../core/langLinks.ts'
import { createCourseMenuHoverController, type CourseMenuOpenMode } from '../core/courseMenuHover.ts'
import { normalisePath, parseLecture, splitLocale } from '../core/route.ts'
import { trapFocus } from '../core/focusTrap.ts'
import { useProgress } from '../progress/useProgress.ts'
import { LecSlot } from '../slots/index.ts'
import type {
  CourseMenuGroupView,
  CourseMenuLabels,
  CourseMenuLectureView,
  NavCourseMenuProps,
} from '../slots/registry.ts'

interface RawLectureItem {
  n?: number
  text?: string
  link?: string
}

interface RawGroupItem {
  id?: string
  dir?: string
  title?: string
  catSlot?: number
  category?: string
  temp?: boolean
  lectureCount?: number
  lectures?: RawLectureItem[]
  i18n?: GroupI18n
}

const props = defineProps<{
  screenMenu?: boolean
}>()

const router = useRouter()
const route = useRoute()
const { site, localeIndex, theme, lang } = useData()
const { t } = useT()
const progress = useProgress()

const closeScreen = inject('close-screen', null) as (() => void) | null

const isOpen = ref(false)
const openMode = ref<CourseMenuOpenMode | null>(null)
const activeGroupId = ref<string>('')
const activeColumn = ref<'groups' | 'lectures'>('groups')
const activeLectureIndex = ref<number>(-1)
const expandedGroupIds = ref<string[]>([])
const wrapRef = ref<HTMLElement | null>(null)

let restoreFocusEl: HTMLElement | null = null

function isFocusInsidePanel(): boolean {
  if (typeof document === 'undefined') return false
  const panel = wrapRef.value?.querySelector('.cm')
  return Boolean(panel && document.activeElement instanceof Node && panel.contains(document.activeElement))
}

const hoverController = createCourseMenuHoverController({
  isMobile: () => Boolean(props.screenMenu),
  isOpen: () => isOpen.value,
  getMode: () => openMode.value,
  hasFocusWithin: isFocusInsidePanel,
  openHover: () => openMenu('hover'),
  closeHover: () => closeMenu(false),
})

const localeKeys = computed(() =>
  Object.keys(site.value.locales ?? {}).filter((k) => k !== 'root'),
)

const localeKey = computed(() => localeIndex.value === 'root' ? '' : localeIndex.value)
const rootLang = getRootLang()
const activeLang = computed<LangCode>(() => normalizeLang(lang.value) ?? rootLang)

const currentRoutePath = computed(() => router.route.path || route.path || '/')

const parsedLec = computed(() =>
  parseLecture(currentRoutePath.value, site.value.base || '/', localeKeys.value),
)

const currentGroupId = computed<string | null>(() => {
  if (parsedLec.value?.group) {
    return parsedLec.value.group.toUpperCase()
  }
  const { path } = splitLocale(normalisePath(currentRoutePath.value, site.value.base), localeKeys.value)
  const rawDir = path.slice(1).toLowerCase()
  const found = (theme.value?.groups as Array<{ id: string; dir: string }> | undefined)?.find(
    (g) => g.dir.toLowerCase() === rawDir || g.id.toLowerCase() === rawDir,
  )
  return found?.id.toUpperCase() ?? null
})

const currentLectureId = computed<string | null>(() => {
  return parsedLec.value?.lectureId ?? null
})

const i18nPages = computed(() => (theme.value as { i18nPages?: I18nPages }).i18nPages ?? {})
const i18nLectureMeta = computed(() => (theme.value as { i18nLectureMeta?: I18nLectureMeta }).i18nLectureMeta)

const groupsView = computed<CourseMenuGroupView[]>(() => {
  const rawGroups = (theme.value?.groups as RawGroupItem[] | undefined) ?? []
  return rawGroups.map((g) => {
    const gid = String(g.id ?? '')
    const dir = String(g.dir ?? '')
    const catSlot = Number(g.catSlot ?? 1)
    const category = pickLocalized(g, activeLang.value, 'category')
    const groupHref = `${localePrefix(localeKey.value)}/${dir}/`
    const groupTitle = pickLocalized(g, activeLang.value, 'title') || String(g.title ?? '')
    const isCurrentGroup = currentGroupId.value !== null && currentGroupId.value === gid.toUpperCase()

    const rawLectures = Array.isArray(g.lectures) ? g.lectures : []
    const lectures: CourseMenuLectureView[] = rawLectures.map((l: RawLectureItem) => {
      const n = Number(l.n ?? 1)
      const no = String(n).padStart(2, '0')
      const lecRawLink = String(l.link ?? `/${dir}/L${no}`)
      const lecRawTitle = String(l.text ?? '')
      const loc = localizedLecture(lecRawLink, lecRawTitle, localeKey.value, i18nPages.value, i18nLectureMeta.value, rootLang)

      const dirSegment = dir.split('/').pop() || dir
      const lecId = `${dirSegment.toLowerCase()}-l${no}`
      const statusRaw = progress.ready.value ? progress.statusOf(lecId) : 'not_started'
      const status: 'read' | 'reading' | 'unread' =
        statusRaw === 'completed' ? 'read' : statusRaw === 'in_progress' ? 'reading' : 'unread'

      const isCurrentLecture = currentLectureId.value !== null && currentLectureId.value.toLowerCase() === lecId

      const statusText =
        status === 'read'
          ? t('cmenu.statusRead')
          : status === 'reading'
            ? t('cmenu.statusReading')
            : t('cmenu.statusUnread')

      const ariaLabel = t('cmenu.lectureAria', { n, title: loc.title, status: statusText })
      const originalLabel = loc.translated ? undefined : t('group.badge.original', { root: langLabel(activeLang.value, rootLang) })

      return {
        id: lecId,
        no,
        title: loc.title,
        titleLang: loc.titleLang,
        originalLabel,
        href: loc.path,
        status,
        isCurrent: isCurrentLecture,
        ariaLabel: originalLabel ? `${ariaLabel}${t('group.sep.comma')}${originalLabel}` : ariaLabel,
      }
    })

    const readCount = progress.ready.value
      ? lectures.filter((l) => l.status === 'read').length
      : 0
    const totalCount = Number(g.lectureCount ?? lectures.length)

    return {
      id: gid,
      title: groupTitle,
      href: groupHref,
      catSlot,
      category,
      read: readCount,
      total: totalCount,
      isCurrent: isCurrentGroup,
      ...(g.temp === true ? { temp: true } : {}),
      lectures,
    }
  })
})

const activeGroup = computed<CourseMenuGroupView | null>(() => {
  if (groupsView.value.length === 0) return null
  return (
    groupsView.value.find((g) => g.id.toUpperCase() === activeGroupId.value.toUpperCase()) ??
    groupsView.value[0] ??
    null
  )
})

watch(
  currentGroupId,
  (gid) => {
    if (gid) {
      activeGroupId.value = gid
      if (!expandedGroupIds.value.includes(gid)) {
        expandedGroupIds.value.push(gid)
      }
    } else if (!activeGroupId.value && groupsView.value.length > 0) {
      activeGroupId.value = groupsView.value[0]?.id ?? ''
    }
  },
  { immediate: true },
)

function openMenu(mode: CourseMenuOpenMode = 'explicit'): void {
  hoverController.clearTimer()
  if (typeof document !== 'undefined') {
    restoreFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  if (!activeGroupId.value && groupsView.value.length > 0) {
    activeGroupId.value = currentGroupId.value ?? groupsView.value[0]?.id ?? ''
  }
  activeColumn.value = 'groups'
  activeLectureIndex.value = -1
  openMode.value = mode
  isOpen.value = true
}

function closeMenu(restoreFocus = true): void {
  hoverController.reset()
  const wasExplicit = openMode.value === 'explicit'
  const wasFocusInPanel = isFocusInsidePanel()
  const triggerEl = wrapRef.value?.querySelector<HTMLElement>('.cm-trigger') ?? null
  openMode.value = null
  isOpen.value = false
  const prevTarget = restoreFocusEl
  restoreFocusEl = null
  const target = wasExplicit ? prevTarget : wasFocusInPanel ? triggerEl : null
  if (restoreFocus && target && typeof requestAnimationFrame !== 'undefined') {
    requestAnimationFrame(() => target.focus())
  }
}

function handleFocusIn(ev: FocusEvent): void {
  if (!isOpen.value || props.screenMenu) return
  const panel = wrapRef.value?.querySelector('.cm')
  if (panel && ev.target instanceof Node && panel.contains(ev.target)) {
    hoverController.onFocusIn()
  }
}

function handleFocusOut(ev: FocusEvent): void {
  if (!isOpen.value || props.screenMenu) return
  const panel = wrapRef.value?.querySelector('.cm')
  if (!panel) return
  const next = ev.relatedTarget as Node | null
  hoverController.onFocusOut(Boolean(next && panel.contains(next)))
}

function toggleMenu(): void {
  hoverController.clearTimer()
  if (isOpen.value) {
    if (openMode.value === 'hover') {
      const triggerEl = wrapRef.value?.querySelector<HTMLElement>('.cm-trigger') ?? null
      if (triggerEl) restoreFocusEl = triggerEl
      openMode.value = 'explicit'
      return
    }
    closeMenu()
  } else {
    openMenu('explicit')
  }
}

function selectGroup(groupId: string): void {
  activeGroupId.value = groupId
  activeColumn.value = 'groups'
  activeLectureIndex.value = -1
}

function toggleGroupExpand(groupId: string): void {
  const idx = expandedGroupIds.value.indexOf(groupId)
  if (idx >= 0) {
    expandedGroupIds.value.splice(idx, 1)
  } else {
    expandedGroupIds.value.push(groupId)
  }
}

function handleOpenGroup(group: CourseMenuGroupView, ev?: MouseEvent): void {
  void group
  if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0)) return
  closeMenu(false)
  closeScreen?.()
}

function handleOpenLecture(lecture: CourseMenuLectureView, ev?: MouseEvent): void {
  void lecture
  if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0)) return
  closeMenu(false)
  closeScreen?.()
}

function handleKeyDown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    ev.preventDefault()
    ev.stopPropagation()
    closeMenu()
    return
  }

  if (ev.key === 'Tab') {
    const container = wrapRef.value?.querySelector('.cm') as HTMLElement | null
    if (trapFocus(container, ev)) {
      return
    }
  }

  const groups = groupsView.value
  if (groups.length === 0) return

  const curGroupIdx = groups.findIndex((g) => g.id.toUpperCase() === activeGroupId.value.toUpperCase())
  const grpIdx = curGroupIdx >= 0 ? curGroupIdx : 0

  if (activeColumn.value === 'groups') {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      const nextIdx = (grpIdx + 1) % groups.length
      activeGroupId.value = groups[nextIdx]?.id ?? ''
      return
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      const prevIdx = grpIdx <= 0 ? groups.length - 1 : grpIdx - 1
      activeGroupId.value = groups[prevIdx]?.id ?? ''
      return
    }
    if (ev.key === 'ArrowRight') {
      ev.preventDefault()
      const ag = activeGroup.value
      if (ag && ag.lectures.length > 0) {
        activeColumn.value = 'lectures'
        const curLecIdx = ag.lectures.findIndex((l) => l.isCurrent)
        activeLectureIndex.value = curLecIdx >= 0 ? curLecIdx : 0
      }
      return
    }
  } else if (activeColumn.value === 'lectures') {
    const ag = activeGroup.value
    const lecs = ag?.lectures ?? []
    if (lecs.length === 0) {
      activeColumn.value = 'groups'
      return
    }

    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      activeLectureIndex.value = (activeLectureIndex.value + 1) % lecs.length
      return
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      activeLectureIndex.value =
        activeLectureIndex.value <= 0 ? lecs.length - 1 : activeLectureIndex.value - 1
      return
    }
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault()
      activeColumn.value = 'groups'
      activeLectureIndex.value = -1
      return
    }
  }
}

function handleDocumentClick(ev: MouseEvent): void {
  if (!isOpen.value) return
  const target = ev.target as Node | null
  if (wrapRef.value && !wrapRef.value.contains(target)) {
    closeMenu()
  }
}

function handleDocumentKeyDown(ev: KeyboardEvent): void {
  if (!isOpen.value || props.screenMenu) return
  if (ev.key === 'Escape') {
    ev.preventDefault()
    closeMenu(openMode.value === 'explicit' || isFocusInsidePanel())
  }
}

const labels = computed<CourseMenuLabels>(() => ({
  groups: t('nav.groups'),
  dialogLabel: t('cmenu.dialogLabel'),
  enterGroup: t('cmenu.enterGroup'),
  readCount: t('cmenu.readCount'),
  readSuffix: t('cmenu.readSuffix'),
  hintSelectGroup: t('cmenu.hintSelectGroup'),
  hintEnterLectures: t('cmenu.hintEnterLectures'),
  hintOpen: t('cmenu.hintOpen'),
  hintClose: t('cmenu.hintClose'),
  expandGroup: t('cmenu.expandGroup'),
  collapseGroup: t('cmenu.collapseGroup'),
  temp: t('group.temp'),
}))

const slotProps = computed<NavCourseMenuProps>(() => ({
  isOpen: isOpen.value,
  isMobile: Boolean(props.screenMenu),
  groups: groupsView.value,
  activeGroupId: activeGroupId.value,
  activeGroup: activeGroup.value,
  activeLectureIndex: activeLectureIndex.value,
  activeColumn: activeColumn.value,
  expandedGroupIds: expandedGroupIds.value,
  labels: labels.value,
  openMode: openMode.value,
  onToggle: toggleMenu,
  onClose: closeMenu,
  onHoverEnter: hoverController.onHoverEnter,
  onHoverLeave: hoverController.onHoverLeave,
  onSelectGroup: selectGroup,
  onToggleGroupExpand: toggleGroupExpand,
  onOpenGroup: handleOpenGroup,
  onOpenLecture: handleOpenLecture,
  onKeyDown: handleKeyDown,
}))

watch(
  () => route.path,
  () => {
    closeMenu(false)
  },
)

onMounted(() => {
  document.addEventListener('click', handleDocumentClick, true)
  document.addEventListener('keydown', handleDocumentKeyDown)
})

onBeforeUnmount(() => {
  hoverController.reset()
  document.removeEventListener('click', handleDocumentClick, true)
  document.removeEventListener('keydown', handleDocumentKeyDown)
})
</script>

<template>
  <div ref="wrapRef" class="lec-course-menu-host" @focusin="handleFocusIn" @focusout="handleFocusOut">
    <LecSlot name="NavCourseMenu" v-bind="slotProps" />
  </div>
</template>

<style scoped>
.lec-course-menu-host {
  display: inline-flex;
  align-items: center;
  position: relative;
}
</style>

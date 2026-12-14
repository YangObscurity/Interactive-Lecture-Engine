<script setup lang="ts">
/**
 * LectureExportMenu.vue — Lazy-loaded export menu, print fallback & HUD/toast suite.
 * Loaded on demand only when the export dropdown is opened (`v-if="hasOpened || isOpen"`).
 * Zero raw colour literals: uses `--lec-*` / `--vp-*` tokens and `color-mix(in srgb, ...)` only.
 */
import { onBeforeUnmount, ref, watch } from 'vue'
import { useData, useRoute, withBase } from 'vitepress'
import { LECTURE_EXPORT } from '../../export.config.mts'
import { useT } from '../../i18n/useT.ts'
import { CHARTS_SETTLED_EVENT } from '../core/lifecycle'
import { tierAssetPrefix } from '../access/paths'
import { currentAccessConfig } from '../access/store'

type ExportType = 'continuous' | 'png' | 'a4'

const props = defineProps<{
  isOpen: boolean
  wrapperEl: HTMLElement | null
}>()

const emit = defineEmits<{
  (e: 'close', restoreFocus?: boolean): void
  (e: 'update:exporting', value: boolean): void
  (e: 'update:progressText', value: string): void
  (e: 'update:toastVisible', value: boolean): void
}>()

const route = useRoute()
const { t } = useT()
const { frontmatter } = useData()

const isExporting = ref(false)
const exportProgressText = ref('')

// Toast state
const toastMessage = ref('')
const toastType = ref<'error' | 'warn' | 'info' | 'success'>('info')
let toastTimer: ReturnType<typeof setTimeout> | null = null
let exportBusyTimer: ReturnType<typeof setTimeout> | null = null
let activePrintCleanup: (() => void) | null = null
let activePrintTimer: ReturnType<typeof setTimeout> | null = null
let exportRunSeq = 0
let exportAbort: AbortController | null = null
let isUnmounted = false

function setExportingState(busy: boolean, progress = ''): void {
  isExporting.value = busy
  exportProgressText.value = progress
  emit('update:exporting', busy)
  emit('update:progressText', progress)
}

function showToast(msg: string, type: 'error' | 'warn' | 'info' | 'success' = 'info'): void {
  toastMessage.value = msg
  toastType.value = type
  emit('update:toastVisible', Boolean(msg))
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastMessage.value = ''
    emit('update:toastVisible', false)
    toastTimer = null
  }, 4500)
}

function dismissToast(): void {
  toastMessage.value = ''
  emit('update:toastVisible', false)
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
}

function closeMenu(restoreFocus = false): void {
  emit('close', restoreFocus)
}

function handlePointerDownOutside(e: PointerEvent | MouseEvent): void {
  if (!props.isOpen) return
  if (props.wrapperEl && !props.wrapperEl.contains(e.target as Node)) {
    closeMenu(false)
  }
}

function handleKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && props.isOpen) {
    e.preventDefault()
    closeMenu(true)
  }
}

function getRunningHeaderText(): string {
  const raw =
    String(frontmatter.value?.title || '').trim() ||
    document.querySelector('.lec-tb-h1, .vp-doc h1')?.textContent?.trim() ||
    LECTURE_EXPORT.fallbackTitle
  const compact = raw.replace(/\s+/g, ' ').trim()
  const clipped = compact.length > 46 ? `${compact.slice(0, 45)}…` : compact
  return clipped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function getLectureTitle(): string {
  const sanitize = (s: string) => s.replace(/[\\/:*?"<>|]/g, '_').trim()
  const fmTitle = frontmatter.value?.title
  if (fmTitle) return sanitize(String(fmTitle))
  const h1 = document.querySelector('.vp-doc h1')
  if (h1?.textContent) return sanitize(h1.textContent)
  return LECTURE_EXPORT.fallbackTitle
}

function parseRouteInfo(): { groupKey: string; lecture: string } | null {
  const p = route.path || ''
  const m = p.match(/^\/(.+?)\/(L\d+)(?:\.html)?\/?$/i)
  if (!m) return null
  return { groupKey: m[1]!.toLowerCase(), lecture: m[2]!.toUpperCase() }
}

function assetUrl(info: { groupKey: string; lecture: string }, type: ExportType): string {
  const suffix = LECTURE_EXPORT.types[type].suffix
  const prefix = tierAssetPrefix(frontmatter.value?.accessTier, currentAccessConfig()?.tiers, import.meta.env.DEV)
  return withBase(`${prefix}${LECTURE_EXPORT.exportsPublicPath}/${info.groupKey}/${info.lecture}/${info.lecture}${suffix}`)
}

function buildFileName(info: { lecture: string }, type: ExportType): string {
  const tpl = LECTURE_EXPORT.fileNameTemplate[type]
  return tpl.replace('{title}', getLectureTitle()).replace('{lecture}', info.lecture)
}

function triggerDownload(url: string, fileName: string): void {
  const link = document.createElement('a')
  link.download = fileName
  link.href = url
  link.target = '_blank'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

function cancelInflightExport(): void {
  exportRunSeq += 1
  exportAbort?.abort()
  exportAbort = null
  if (exportBusyTimer) {
    clearTimeout(exportBusyTimer)
    exportBusyTimer = null
  }
  activePrintCleanup?.()
  setExportingState(false, '')
}

async function handleExport(type: ExportType): Promise<void> {
  if (isExporting.value) return
  closeMenu(false)
  dismissToast()

  const info = parseRouteInfo()
  if (!info) {
    setExportingState(false, '')
    return
  }

  const seq = ++exportRunSeq
  const startPath = route.path
  const controller = new AbortController()
  exportAbort?.abort()
  exportAbort = controller
  const isCancelled = () => isUnmounted || seq !== exportRunSeq || route.path !== startPath

  setExportingState(true, '')

  const url = assetUrl(info, type)
  const fileName = buildFileName(info, type)

  // 1. Try pre-generated static asset
  try {
    const headRes = await fetch(url, { method: 'HEAD', signal: controller.signal }).catch(() => null)
    if (isCancelled()) return
    if (headRes && headRes.ok && !headRes.headers.get('content-type')?.includes('text/html')) {
      showToast(t('export.toast.downloading', { file: fileName }), 'success')
      triggerDownload(url, fileName)
      if (exportBusyTimer) clearTimeout(exportBusyTimer)
      exportBusyTimer = setTimeout(() => {
        exportBusyTimer = null
        if (!isCancelled()) setExportingState(false, '')
      }, 800)
      return
    }
  } catch {
    if (isCancelled()) return
    // fallback to server/client export
  }

  // 2. Try server-side headless Chromium generation
  const progressText =
    type === 'continuous'
      ? t('export.progress.continuous')
      : type === 'png'
        ? t('export.progress.png')
        : t('export.progress.a4')
  setExportingState(true, progressText)

  try {
    const genRes = await fetch(
      withBase(`${LECTURE_EXPORT.apiPath}?group=${encodeURIComponent(info.groupKey)}&lecture=${encodeURIComponent(info.lecture)}&type=${type}`),
      { method: 'POST', signal: controller.signal }
    ).catch(() => null)
    if (isCancelled()) return

    if (genRes && genRes.ok) {
      const data = (await genRes.json().catch(() => null)) as { ok?: boolean } | null
      if (isCancelled()) return
      if (data && data.ok) {
        showToast(t('export.toast.generated', { file: fileName }), 'success')
        triggerDownload(url, fileName)
        if (exportBusyTimer) clearTimeout(exportBusyTimer)
        exportBusyTimer = setTimeout(() => {
          exportBusyTimer = null
          if (!isCancelled()) setExportingState(false, '')
        }, 800)
        return
      }
    }
  } catch {
    if (isCancelled()) return
    // fallback to client export
  }

  if (isCancelled()) return
  // 3. Client-side fallback
  if (type === 'continuous') {
    setExportingState(true, t('export.fallback.continuous'))
    await exportContinuousPdfFallback()
  } else if (type === 'png') {
    setExportingState(true, t('export.fallback.png'))
    await exportLongImagePngFallback(fileName, isCancelled)
  } else if (type === 'a4') {
    setExportingState(true, t('export.fallback.a4'))
    await exportA4PdfFallback()
  }
}

async function waitForChartsSettled(
  waitDarkMermaid: boolean,
  timeoutMs: number = LECTURE_EXPORT.chartWaitTimeoutMs
): Promise<void> {
  const win = window as unknown as { __CHARTS_DONE__?: boolean }
  if (!waitDarkMermaid && win.__CHARTS_DONE__ !== false) return
  await new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      window.removeEventListener(CHARTS_SETTLED_EVENT, onSettled)
      clearTimeout(timer)
      resolve()
    }
    const onSettled = () => finish()
    window.addEventListener(CHARTS_SETTLED_EVENT, onSettled)
    const timer = setTimeout(finish, timeoutMs)
    if (!waitDarkMermaid && win.__CHARTS_DONE__ === true) finish()
  })
}

async function runPrintFallback(opts: {
  mode: 'continuous' | 'a4'
  styleId: string
  toastText: string
  resizeWidth?: () => number | undefined
  pageRule: (docEl: HTMLElement) => string
}): Promise<void> {
  const docEl = (document.querySelector('.VPDoc') || document.querySelector('.vp-doc')) as HTMLElement | null
  if (!docEl) {
    setExportingState(false, '')
    return
  }

  const root = document.documentElement
  const wasDark = root.classList.contains('dark')
  const wasReadingMode = root.classList.contains('reading-mode')
  const wasAiSplit = root.classList.contains('has-ai-split')
  const hasMermaid = document.querySelector('figure.chart[data-type="mermaid"]') !== null
  const settledPromise = waitForChartsSettled(wasDark && hasMermaid)
  if (wasDark) root.classList.remove('dark')
  if (wasReadingMode) root.classList.remove('reading-mode')
  if (wasAiSplit) root.classList.remove('has-ai-split')

  const autoOpenedDetails: HTMLDetailsElement[] = []
  document.querySelectorAll<HTMLDetailsElement>('details:not(.chart-code)').forEach((d) => {
    if (!d.open) {
      d.setAttribute('open', '')
      d.dataset.printAutoOpened = '1'
      autoOpenedDetails.push(d)
    }
  })

  await settledPromise

  root.dataset.lecPrint = opts.mode
  let styleEl = document.getElementById(opts.styleId) as HTMLStyleElement | null
  if (!styleEl) {
    styleEl = document.createElement('style')
    styleEl.id = opts.styleId
    document.head.appendChild(styleEl)
  }
  styleEl.textContent = opts.pageRule(docEl)

  const winWithResize = window as unknown as { __RESIZE_ALL_CHARTS__?: (w?: number) => void }
  if (typeof winWithResize.__RESIZE_ALL_CHARTS__ === 'function') {
    try {
      winWithResize.__RESIZE_ALL_CHARTS__(opts.resizeWidth?.())
    } catch {
      // ignore
    }
  }
  window.dispatchEvent(new Event('resize'))
  await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  styleEl.textContent = opts.pageRule(docEl)

  showToast(opts.toastText, 'info')

  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    if (activePrintTimer !== null) {
      clearTimeout(activePrintTimer)
      activePrintTimer = null
    }
    if (activePrintCleanup === cleanup) {
      activePrintCleanup = null
    }
    delete root.dataset.lecPrint
    if (wasDark) root.classList.add('dark')
    if (wasReadingMode) root.classList.add('reading-mode')
    if (wasAiSplit) root.classList.add('has-ai-split')
    autoOpenedDetails.forEach((d) => {
      d.removeAttribute('open')
      delete d.dataset.printAutoOpened
    })
    if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
    if (typeof winWithResize.__RESIZE_ALL_CHARTS__ === 'function') {
      try {
        winWithResize.__RESIZE_ALL_CHARTS__()
      } catch {
        // ignore
      }
    }
    window.dispatchEvent(new Event('resize'))
    window.removeEventListener('afterprint', cleanup)
    setExportingState(false, '')
  }

  activePrintCleanup?.()
  activePrintCleanup = cleanup
  window.addEventListener('afterprint', cleanup)
  window.print()
  activePrintTimer = setTimeout(() => {
    if (!cleanedUp) cleanup()
  }, 60000)
}

async function exportContinuousPdfFallback(): Promise<void> {
  const w = 1200
  await runPrintFallback({
    mode: 'continuous',
    styleId: '__lecture_continuous_print_style__',
    toastText: t('export.print.continuous'),
    resizeWidth: () => {
      const cont = document.querySelector('.VPDoc .content-container') as HTMLElement | null
      return cont ? Math.min(cont.clientWidth - 24, 850) : 850
    },
    pageRule: (docEl) => {
      const h = Math.ceil(Math.max(docEl.scrollHeight, docEl.offsetHeight)) + 80
      return `
        @page {
          size: ${w}px ${h}px !important;
          margin: 0 !important;
          @top-left { content: none !important; }
          @top-center { content: none !important; }
          @top-right { content: none !important; }
          @bottom-left { content: none !important; }
          @bottom-center { content: none !important; }
          @bottom-right { content: none !important; }
        }
        @page :left { margin: 0 !important; @top-left { content: none !important; } }
        @page :right { margin: 0 !important; @top-right { content: none !important; } }
        @page :first { margin: 0 !important; }
        @media print {
          html[data-lec-print="continuous"],
          html[data-lec-print="continuous"] body,
          html[data-lec-print="continuous"] .VPContent,
          html[data-lec-print="continuous"] .VPDoc {
            width: ${w}px !important;
            max-width: ${w}px !important;
          }
        }`
    },
  })
}

async function exportA4PdfFallback(): Promise<void> {
  await runPrintFallback({
    mode: 'a4',
    styleId: '__lecture_a4_print_style__',
    toastText: t('export.print.a4'),
    resizeWidth: () => 660,
    pageRule: () => {
      const header = getRunningHeaderText()
      const fmt = LECTURE_EXPORT.pdf.a4Format || 'A4'
      const m = LECTURE_EXPORT.pdf.a4Margin
      const mTop = m.top || '18mm'
      const mBottom = m.bottom || '18mm'
      const mInner = m.left || '20mm'
      const mOuter = m.right || '14mm'
      return `
        @page {
          size: ${fmt} portrait;
          margin: ${mTop} ${mOuter} ${mBottom} ${mInner};
          @top-left { content: ""; }
          @top-center { content: ""; }
          @top-right { content: ""; }
          @bottom-left { content: ""; }
          @bottom-right { content: ""; }
          @bottom-center {
            content: counter(page) " / " counter(pages);
            font-size: 9pt;
            color: color-mix(in srgb, black 55%, white);
          }
        }
        @page :left {
          margin-left: ${mOuter};
          margin-right: ${mInner};
          @top-left {
            content: "${header}";
            font-size: 8.5pt;
            color: color-mix(in srgb, black 48%, white);
          }
        }
        @page :right {
          margin-left: ${mInner};
          margin-right: ${mOuter};
          @top-right {
            content: "${header}";
            font-size: 8.5pt;
            color: color-mix(in srgb, black 48%, white);
          }
        }
        @page :first {
          @top-left { content: none; }
          @top-center { content: none; }
          @top-right { content: none; }
        }`
    },
  })
}

async function exportLongImagePngFallback(fileName: string, isCancelled: () => boolean): Promise<void> {
  try {
    const { toPng } = await import('html-to-image')
    if (isCancelled()) return
    const docEl = (document.querySelector('.VPDoc') || document.querySelector('.vp-doc')) as HTMLElement | null
    if (!docEl) throw new Error(t('export.png.noBody'))

    const bgColor =
      getComputedStyle(document.documentElement).getPropertyValue('--lec-bg').trim() ||
      getComputedStyle(document.body).backgroundColor
    const scrollH = docEl.scrollHeight || docEl.offsetHeight

    let pixelRatio = 1.6
    if (scrollH * pixelRatio > 16000) {
      pixelRatio = Math.max(1.0, Math.floor((15800 / scrollH) * 100) / 100)
    }

    const dataUrl = await toPng(docEl, {
      pixelRatio,
      backgroundColor: bgColor,
      skipAutoScale: false,
      filter: (node: Node) => {
        if (node instanceof HTMLElement) {
          if (node.classList.contains('ai-sidebar-shell')) return false
          if (node.classList.contains('selection-toolbar-root')) return false
          if (node.classList.contains('reading-mode-nav-wrapper')) return false
          if (node.classList.contains('lecture-export-wrapper')) return false
          if (node.classList.contains('lecture-export-hud-overlay')) return false
          if (node.classList.contains('lecture-export-toast')) return false
          if (node.classList.contains('VPDocAside')) return false
          if (node.classList.contains('aside')) return false
          if (node.classList.contains('VPDocFooter')) return false
          if (node.classList.contains('edit-link')) return false
          if (node.classList.contains('next-and-prev-link')) return false
          if (node.classList.contains('chart-tools')) return false
          if (node.classList.contains('chart-enlarge')) return false
          if (node.classList.contains('chart-code')) return false
        }
        return true
      },
    })

    if (isCancelled()) return
    triggerDownload(dataUrl, fileName)
    showToast(t('export.png.done'), 'success')
  } catch (err: unknown) {
    if (isCancelled()) return
    const msg = err instanceof Error ? err.message : ''
    showToast(t('export.png.failed', { message: msg || t('export.png.canvasLimit') }), 'error')
  } finally {
    if (!isCancelled()) setExportingState(false, '')
  }
}

watch(() => route.path, () => {
  closeMenu(false)
  cancelInflightExport()
  dismissToast()
})

watch(
  () => props.isOpen,
  (val) => {
    if (typeof window === 'undefined') return
    if (val) {
      window.addEventListener('pointerdown', handlePointerDownOutside)
      window.addEventListener('keydown', handleKeydown)
    } else {
      window.removeEventListener('pointerdown', handlePointerDownOutside)
      window.removeEventListener('keydown', handleKeydown)
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  isUnmounted = true
  if (typeof window !== 'undefined') {
    window.removeEventListener('pointerdown', handlePointerDownOutside)
    window.removeEventListener('keydown', handleKeydown)
  }
  if (activePrintTimer) {
    clearTimeout(activePrintTimer)
    activePrintTimer = null
  }
  cancelInflightExport()
  dismissToast()
})
</script>

<template>
  <!-- 下拉弹出面板 -->
  <transition name="export-fade">
    <div
      v-if="isOpen"
      id="lecture-export-menu"
      class="lecture-export-dropdown"
      role="menu"
      :aria-label="t('export.menu.aria')"
    >
      <div class="dropdown-header">
        <div class="dropdown-title">{{ t('export.menu.title') }}</div>
        <div class="dropdown-sub">
          {{ t('export.menu.subtitle') }}
        </div>
      </div>

      <div class="dropdown-options">
        <!-- 选项 1：一整张长卷 PDF -->
        <button
          type="button"
          class="option-item is-recommend"
          role="menuitem"
          tabindex="0"
          @click="handleExport('continuous')"
        >
          <div class="option-icon scroll-badge">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="12" y1="18" x2="12" y2="12" />
              <line x1="9" y1="15" x2="15" y2="15" />
            </svg>
          </div>
          <div class="option-content">
            <div class="option-title">
              <span>{{ t('export.option.continuous.title') }}</span>
              <span class="badge-tag rec">{{ t('export.option.continuous.badge') }}</span>
            </div>
            <div class="option-desc">
              {{ t('export.option.continuous.desc') }}
            </div>
          </div>
        </button>

        <!-- 选项 2：全景超清长图 PNG -->
        <button
          type="button"
          class="option-item"
          role="menuitem"
          tabindex="0"
          @click="handleExport('png')"
        >
          <div class="option-icon img-badge">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="M21 15l-5-5L5 21" />
            </svg>
          </div>
          <div class="option-content">
            <div class="option-title">
              <span>{{ t('export.option.png.title') }}</span>
              <span class="badge-tag">PNG · 1200px</span>
            </div>
            <div class="option-desc">
              {{ t('export.option.png.desc') }}
            </div>
          </div>
        </button>

        <!-- 选项 3：出版级标准 A4 PDF -->
        <button
          type="button"
          class="option-item"
          role="menuitem"
          tabindex="0"
          @click="handleExport('a4')"
        >
          <div class="option-icon a4-badge">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
              <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
            </svg>
          </div>
          <div class="option-content">
            <div class="option-title">
              <span>{{ t('export.option.a4.title') }}</span>
              <span class="badge-tag">{{ t('export.option.a4.badge') }}</span>
            </div>
            <div class="option-desc">
              {{ t('export.option.a4.desc') }}
            </div>
          </div>
        </button>
      </div>
    </div>
  </transition>

  <!-- 动态 HUD 遮罩 -->
  <transition name="hud-fade">
    <div v-if="isExporting" class="lecture-export-hud-overlay">
      <div class="lecture-export-hud-card">
        <div class="hud-spinner">
          <svg class="spin-icon-hud" viewBox="0 0 36 36">
            <circle class="hud-circle-bg" cx="18" cy="18" r="14" fill="none" stroke-width="3" />
            <circle class="hud-circle-val" cx="18" cy="18" r="14" fill="none" stroke-width="3" />
          </svg>
        </div>
        <div class="hud-text-area">
          <div class="hud-main-title">{{ t('export.hud.title') }}</div>
          <div class="hud-sub-desc">{{ exportProgressText }}</div>
        </div>
      </div>
    </div>
  </transition>

  <!-- 提示 Toast -->
  <transition name="toast-fade">
    <div v-if="toastMessage" class="lecture-export-toast" :class="`type-${toastType}`">
      <span class="toast-body">
        <span class="toast-msg">{{ toastMessage }}</span>
      </span>
      <button type="button" class="toast-close" :aria-label="t('export.toast.close')" @click="dismissToast">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </div>
  </transition>
</template>

<style scoped>
@keyframes spin {
  100% {
    transform: rotate(360deg);
  }
}

.lecture-export-dropdown {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  width: 330px;
  max-width: calc(100vw - 24px);
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--lec-border);
  background: var(--lec-bg);
  box-shadow:
    0 14px 36px -4px color-mix(in srgb, var(--lec-text) 12%, transparent),
    0 4px 14px -2px color-mix(in srgb, var(--lec-text) 6%, transparent);
  z-index: 1000;
  white-space: normal;
}

.lecture-export-dropdown::before {
  content: '';
  position: absolute;
  top: -6px;
  right: 36px;
  width: 10px;
  height: 10px;
  background: var(--lec-bg);
  border-left: 1px solid var(--lec-border);
  border-top: 1px solid var(--lec-border);
  transform: rotate(45deg);
  z-index: 1;
}

html.dark .lecture-export-dropdown {
  border-color: var(--lec-border);
  box-shadow:
    0 18px 42px -4px color-mix(in srgb, black 70%, transparent),
    0 0 0 1px color-mix(in srgb, var(--lec-text) 6%, transparent);
}

html.dark .lecture-export-dropdown::before {
  border-left-color: var(--lec-border);
  border-top-color: var(--lec-border);
}

.dropdown-header {
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--lec-border);
}

.dropdown-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--lec-text);
  letter-spacing: -0.01em;
}

.dropdown-sub {
  font-size: 11.5px;
  color: var(--lec-text-muted);
  margin-top: 3px;
  line-height: 1.4;
}

.dropdown-options {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.option-item {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 10px 11px;
  border-radius: 8px;
  border: 1px solid var(--lec-border);
  background: var(--lec-surface);
  text-align: left;
  cursor: pointer;
  transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  white-space: normal;
}

.option-item:hover {
  background: var(--lec-bg);
  border-color: var(--lec-accent);
  transform: translateY(-1px);
  box-shadow: 0 4px 12px color-mix(in srgb, var(--lec-text) 5%, transparent);
}

html.dark .option-item:hover {
  background: color-mix(in srgb, var(--lec-text) 4%, transparent);
}

.option-item.is-recommend {
  border-color: color-mix(in srgb, var(--lec-done) 28%, transparent);
  background: color-mix(in srgb, var(--lec-done) 4%, transparent);
}

.option-item.is-recommend:hover {
  border-color: var(--lec-done);
  background: color-mix(in srgb, var(--lec-done) 8%, transparent);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--lec-done) 12%, transparent);
}

.option-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 6px;
  flex-shrink: 0;
  margin-top: 2px;
}

.scroll-badge {
  background: color-mix(in srgb, var(--lec-done) 12%, transparent);
  color: var(--lec-done-text);
}

.img-badge {
  background: var(--lec-accent-tint);
  color: var(--lec-accent);
}

.a4-badge {
  background: color-mix(in srgb, var(--lec-cat-4) 10%, transparent);
  color: var(--lec-cat-4);
}

.option-content {
  flex: 1;
}

.option-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--lec-text);
}

.badge-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 9999px;
  background: var(--lec-surface);
  color: var(--lec-text-muted);
  font-weight: 500;
  line-height: 1.3;
}

.badge-tag.rec {
  background: color-mix(in srgb, var(--lec-done) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--lec-done) 24%, transparent);
  color: var(--lec-done-text);
  font-weight: 600;
}

.option-desc {
  font-size: 11.5px;
  color: var(--lec-text-muted);
  margin-top: 3px;
  line-height: 1.4;
  word-break: break-word;
}

.export-fade-enter-active,
.export-fade-leave-active {
  transition: opacity 0.2s, transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

.export-fade-enter-from,
.export-fade-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}

.lecture-export-hud-overlay {
  position: fixed;
  inset: 0;
  background: color-mix(in srgb, black 35%, transparent);
  backdrop-filter: blur(3px);
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: auto;
}

.lecture-export-hud-card {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 18px 24px;
  background: var(--lec-bg);
  border: 1px solid var(--lec-border);
  border-radius: 12px;
  box-shadow: 0 16px 40px color-mix(in srgb, black 24%, transparent);
  max-width: 90vw;
}

.hud-spinner {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
}

.spin-icon-hud {
  width: 100%;
  height: 100%;
  animation: spin 1.2s linear infinite;
}

.hud-circle-bg {
  stroke: var(--lec-border);
}

.hud-circle-val {
  stroke: var(--lec-accent);
  stroke-dasharray: 80 40;
  stroke-linecap: round;
}

.hud-text-area {
  display: flex;
  flex-direction: column;
}

.hud-main-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--lec-text);
}

.hud-sub-desc {
  font-size: 12px;
  color: var(--lec-text-muted);
  margin-top: 4px;
}

.hud-fade-enter-active,
.hud-fade-leave-active {
  transition: opacity 0.25s;
}

.hud-fade-enter-from,
.hud-fade-leave-to {
  opacity: 0;
}

.lecture-export-toast {
  position: fixed;
  bottom: 24px;
  right: 24px;
  z-index: 10000;
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: 440px;
  padding: 12px 16px;
  border-radius: 8px;
  background: var(--lec-bg);
  border: 1px solid var(--lec-border);
  box-shadow: 0 8px 24px color-mix(in srgb, black 15%, transparent);
  font-size: 12.5px;
  line-height: 1.4;
}

.lecture-export-toast.type-error {
  border-left: 4px solid var(--lec-danger);
}

.lecture-export-toast.type-success {
  border-left: 4px solid var(--lec-done);
}

.lecture-export-toast.type-info {
  border-left: 4px solid var(--lec-accent);
}

.toast-body {
  flex: 1;
}

.toast-msg {
  color: var(--lec-text);
}

.toast-close {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--lec-text-muted);
  cursor: pointer;
  padding: 2px;
  border-radius: 4px;
}

.toast-close:hover {
  color: var(--lec-text);
}

.toast-fade-enter-active,
.toast-fade-leave-active {
  transition: opacity 0.25s, transform 0.25s;
}

.toast-fade-enter-from,
.toast-fade-leave-to {
  opacity: 0;
  transform: translateY(12px);
}
</style>

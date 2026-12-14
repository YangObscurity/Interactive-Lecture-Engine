<script lang="ts">
/**
 * MarkdownRenderer.vue — AI 伴读消息高保真 Markdown / KaTeX / Shiki 渲染组件
 *
 * Module-level singletons live in this `<script>` block so multiple rendered messages share
 * one HighlighterCore, one `ai.highlight` ReclaimablePool, one Marked parser, and one
 * `aiState.isOpen` close-grace timer.
 */
import { ref, watch } from 'vue'
import { Marked } from 'marked'
import DOMPurify from 'dompurify'
import { createHighlighterCore, type HighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { currentLang, translate } from '../../../i18n/index.ts'
import { ReclaimablePool, POOL_DEFAULTS, reclamationManager } from '../../core/reclamation'
import { aiState } from './aiState'
import { ICONS } from './icons'
import { resolveDomPurifyInstance } from './markdownSanitize'
import { codeSlot, mathSlot, renderMarkdownWithMath } from './markdownMath'

function escapeAttr(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const LANGUAGE_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  'js': 'javascript',
  'ts': 'typescript',
  'py': 'python',
  'sh': 'bash',
  'shell': 'bash',
  'zsh': 'bash',
  'shellsession': 'bash',
  'assembly': 'asm',
  'nasm': 'asm',
  'gas': 'asm',
  'arm': 'asm',
  'yml': 'yaml',
  'jsonc': 'json',
}

/**
 * Allowlisted Shiki grammar loaders (explicit static-string import map so Rollup only emits used chunks).
 */
const SHIKI_LANG_LOADERS = {
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  asm: () => import('shiki/langs/asm.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
} as const

type AllowlistedLang = keyof typeof SHIKI_LANG_LOADERS

function isAllowlistedLang(lang: string): lang is AllowlistedLang {
  return Object.prototype.hasOwnProperty.call(SHIKI_LANG_LOADERS, lang)
}

const LANG_RETRY_COOLDOWN_MS = 15_000
let sharedHighlighterPromise: Promise<HighlighterCore | null> | null = null
let sharedHighlighter: HighlighterCore | null = null
const pendingLangLoads = new Map<string, Promise<void>>()
const langRetryAfter = new Map<string, number>()
const shikiRevision = ref(0)

const AI_HIGHLIGHT_CLOSE_GRACE_MS = 60_000
const highlightPool = new ReclaimablePool<string, string>({
  id: 'ai.highlight',
  maxEntries: POOL_DEFAULTS['ai.highlight'].maxEntries,
  maxBytes: POOL_DEFAULTS['ai.highlight'].maxBytes,
  sizeOf: (v, k) => (v.length + k.length) * 2,
})

const highlightPoolAdapter = {
  id: 'ai.highlight' as const,
  stats: () => highlightPool.stats(),
  trim: (mode: 'soft' | 'idle' | 'access' | 'all') =>
    mode === 'idle' || mode === 'all' ? highlightPool.clear('trim') : 0,
  onAccessChange: (epoch: number) => {
    highlightPool.setAccessEpoch(epoch)
  },
}

function ensureHighlightPoolRegistered(): void {
  if (!reclamationManager.hasAdapter('ai.highlight')) {
    reclamationManager.register(highlightPoolAdapter)
  }
}

ensureHighlightPoolRegistered()

let closeGraceTimer: ReturnType<typeof setTimeout> | null = null

function clearCloseGraceTimer(): void {
  if (closeGraceTimer !== null) {
    clearTimeout(closeGraceTimer)
    closeGraceTimer = null
  }
}

function scheduleCloseGraceClear(): void {
  if (typeof window === 'undefined' || aiState.isOpen || highlightPool.size === 0 || closeGraceTimer !== null) return
  closeGraceTimer = setTimeout(() => {
    closeGraceTimer = null
    if (!aiState.isOpen) {
      highlightPool.clear('trim')
    }
  }, AI_HIGHLIGHT_CLOSE_GRACE_MS)
}

watch(
  () => aiState.isOpen,
  (open) => {
    if (typeof window === 'undefined') return
    if (open) {
      clearCloseGraceTimer()
      if (langRetryAfter.size > 0) {
        langRetryAfter.clear()
        shikiRevision.value += 1
      }
    } else {
      scheduleCloseGraceClear()
    }
  },
)

async function getOrCreateHighlighter(): Promise<HighlighterCore | null> {
  if (sharedHighlighter) return sharedHighlighter
  if (sharedHighlighterPromise) return sharedHighlighterPromise

  sharedHighlighterPromise = (async () => {
    try {
      const [lightThemeMod, darkThemeMod] = await Promise.all([
        import('shiki/themes/github-light.mjs'),
        import('shiki/themes/github-dark.mjs'),
      ])
      const highlighter = await createHighlighterCore({
        themes: [lightThemeMod.default, darkThemeMod.default],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      })
      sharedHighlighter = highlighter
      return highlighter
    } catch {
      sharedHighlighterPromise = null
      return null
    }
  })()

  return sharedHighlighterPromise
}

function ensureLanguageLoaded(langKey: AllowlistedLang): void {
  if (pendingLangLoads.has(langKey)) return
  if ((langRetryAfter.get(langKey) ?? 0) > Date.now()) return
  const task = (async () => {
    try {
      const highlighter = await getOrCreateHighlighter()
      if (!highlighter) {
        langRetryAfter.set(langKey, Date.now() + LANG_RETRY_COOLDOWN_MS)
        return
      }
      if (highlighter.getLoadedLanguages().includes(langKey)) {
        langRetryAfter.delete(langKey)
        return
      }
      const mod = await SHIKI_LANG_LOADERS[langKey]()
      await highlighter.loadLanguage(mod.default)
      langRetryAfter.delete(langKey)
      shikiRevision.value += 1
    } catch {
      langRetryAfter.set(langKey, Date.now() + LANG_RETRY_COOLDOWN_MS)
    } finally {
      pendingLangLoads.delete(langKey)
    }
  })()
  pendingLangLoads.set(langKey, task)
}

function renderCodeHighlight(code: string, rawLang: string): string {
  const norm = (rawLang || '').trim().toLowerCase()
  const langKey = LANGUAGE_ALIASES[norm] || norm || 'text'
  const cacheKey = `${langKey}:::${code}`

  const cached = highlightPool.get(cacheKey)
  if (cached !== undefined) {
    return cached
  }

  if (!sharedHighlighter) {
    if (isAllowlistedLang(langKey)) {
      ensureLanguageLoaded(langKey)
    }
    // the highlighter is still loading: do not cache this plain fallback, or the re-render that follows
    // highlighterReady would get it back from the cache and the block would never be coloured
    return `<pre class="shiki-fallback"><code>${escapeHtml(code)}</code></pre>`
  }

  const loadedLangs = sharedHighlighter.getLoadedLanguages()
  if (isAllowlistedLang(langKey) && !loadedLangs.includes(langKey)) {
    ensureLanguageLoaded(langKey)
    // the grammar is loading or awaiting retry cooldown: do not cache plain fallback
    return `<pre class="shiki-fallback"><code>${escapeHtml(code)}</code></pre>`
  }

  let htmlResult = ''
  try {
    const targetLang = loadedLangs.includes(langKey) ? langKey : 'text'
    htmlResult = sharedHighlighter.codeToHtml(code, {
      lang: targetLang,
      themes: {
        light: 'github-light',
        dark: 'github-dark',
      },
      // both themes as --shiki-light / --shiki-dark variables (as in lectures); the scoped CSS picks one
      defaultColor: false,
    })
  } catch {
    htmlResult = `<pre class="shiki-fallback"><code>${escapeHtml(code)}</code></pre>`
  }

  highlightPool.set(cacheKey, htmlResult)
  scheduleCloseGraceClear()
  return htmlResult
}

function renderLatex(tex: string, displayMode: boolean): string {
  return mathSlot(tex, displayMode)
}

function buildMarkedInstance(): Marked {
  const marked = new Marked({
    gfm: true,
    breaks: true,
  })

  // 行间数学公式扩展：$$...$$ 与 \[...\]
  const mathBlockExtension = {
    name: 'mathBlock',
    level: 'block' as const,
    start(src: string) {
      const i1 = src.indexOf('$$')
      const i2 = src.indexOf('\\[')
      if (i1 === -1) return i2
      if (i2 === -1) return i1
      return Math.min(i1, i2)
    },
    tokenizer(src: string) {
      const match = /^(\$\$|\\\[)([\s\S]*?)(\$\$|\\\])/.exec(src)
      if (match) {
        return {
          type: 'mathBlock',
          raw: match[0],
          text: (match[2] ?? '').trim(),
        }
      }
    },
    renderer(token: { text: string }) {
      const tex = token.text
      const rendered = renderLatex(tex, true)
      const lang = currentLang()
      const copyTitle = escapeAttr(translate(lang, 'ai.copyLatexBtnTitle'))
      const copyLabel = escapeHtml(translate(lang, 'ai.copy'))
      const clickTitle = escapeAttr(translate(lang, 'ai.clickCopyLatexTitle'))
      return `<div class="ai-math-block-container">\n` +
        `  <div class="ai-math-toolbar">\n` +
        `    <span class="ai-math-tag">LaTeX</span>\n` +
        `    <button type="button" class="ai-math-copy-btn" data-tex="${escapeAttr(tex)}" title="${copyTitle}">\n` +
        `      <span class="btn-icon">${ICONS.copy}</span>\n` +
        `      <span class="btn-text">${copyLabel}</span>\n` +
        `    </button>\n` +
        `  </div>\n` +
        `  <div class="math-node math-block" data-tex="${escapeAttr(tex)}" title="${clickTitle}">${rendered}</div>\n` +
        `</div>\n`
    },
  }

  // 行内数学公式扩展：\(...\) 与 $...$
  const mathInlineExtension = {
    name: 'mathInline',
    level: 'inline' as const,
    start(src: string) {
      const i1 = src.indexOf('\\(')
      const i2 = src.indexOf('$')
      if (i1 === -1) return i2
      if (i2 === -1) return i1
      return Math.min(i1, i2)
    },
    tokenizer(src: string) {
      // 优先匹配 \(...\)
      const matchParen = /^\\\(([\s\S]*?)\\\)/.exec(src)
      if (matchParen) {
        return {
          type: 'mathInline',
          raw: matchParen[0],
          text: (matchParen[1] ?? '').trim(),
        }
      }
      // 次选匹配 $...$（排除 $$ 以及价格货币符号 $100）
      const matchDollar = /^\$(?!\s)([^$\n]+?)(?<!\s|\$)\$(?!\d)/.exec(src)
      if (matchDollar) {
        return {
          type: 'mathInline',
          raw: matchDollar[0],
          text: (matchDollar[1] ?? '').trim(),
        }
      }
    },
    renderer(token: { text: string }) {
      const tex = token.text
      const rendered = renderLatex(tex, false)
      const clickTitle = escapeAttr(translate(currentLang(), 'ai.clickCopyLatexTitle'))
      return `<span class="math-node math-inline" data-tex="${escapeAttr(tex)}" title="${clickTitle}">${rendered}</span>`
    },
  }

  marked.use({
    extensions: [mathBlockExtension, mathInlineExtension],
    renderer: {
      code(tokenOrText: string | { text?: string; lang?: string }, langStr?: string) {
        const text = typeof tokenOrText === 'string' ? tokenOrText : (tokenOrText?.text ?? '')
        const rawLang = typeof tokenOrText === 'string' ? langStr : (tokenOrText?.lang ?? '')
        const firstToken = (rawLang || '').trim().split(/\s+/)[0] ?? ''
        const lang = firstToken.toLowerCase() || 'text'
        const badgeText = ((rawLang || 'TEXT').trim().split(/\s+/)[0] ?? 'TEXT').toUpperCase()
        const highlighted = renderCodeHighlight(text, lang)
        const locale = currentLang()
        const copyTitle = escapeAttr(translate(locale, 'ai.copyCodeTitle'))
        const copyLabel = escapeHtml(translate(locale, 'ai.copy'))

        return `<div class="ai-code-block language-${escapeAttr(lang)}">\n` +
          `  <div class="ai-code-header">\n` +
          `    <span class="ai-code-lang">${escapeHtml(badgeText)}</span>\n` +
          `    <button type="button" class="ai-code-copy-btn" data-code="${escapeAttr(text)}" title="${copyTitle}">\n` +
          `      <span class="btn-icon">${ICONS.copy}</span>\n` +
          `      <span class="btn-text">${copyLabel}</span>\n` +
          `    </button>\n` +
          `  </div>\n` +
          `  <div class="ai-code-body">${codeSlot(highlighted, text)}</div>\n` +
          `</div>\n`
      },
    },
  })

  return marked
}

const parser = buildMarkedInstance()

function renderAndSanitize(markdown: string): string {
  const win = typeof window !== 'undefined' ? window : null
  return renderMarkdownWithMath(
    markdown,
    (md) => parser.parse(md) as string,
    resolveDomPurifyInstance(DOMPurify, win),
  )
}
</script>

<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue'

interface Props {
  /** 待渲染的 Markdown 源码 */
  content: string
  /** 是否处于流式传输中 */
  isStreaming?: boolean
  /** 自定义根容器附加类名 */
  customClass?: string
}

const props = withDefaults(defineProps<Props>(), {
  content: '',
  isStreaming: false,
  customClass: ''
})

const emit = defineEmits<{
  (e: 'copied', payload: { type: 'code' | 'tex'; text: string }): void
}>()

const isMounted = ref(false)
const highlighterReady = ref(false)
const rootContainerRef = ref<HTMLElement | null>(null)
const displayedContent = ref(props.content)

const STREAM_RENDER_THROTTLE_MS = 60
let streamThrottleTimer: ReturnType<typeof setTimeout> | null = null
let lastStreamRenderAt = 0

function clearStreamThrottleTimer() {
  if (streamThrottleTimer !== null) {
    clearTimeout(streamThrottleTimer)
    streamThrottleTimer = null
  }
}

watch(
  [() => props.content, () => props.isStreaming],
  ([nextContent, streaming]) => {
    if (!streaming) {
      clearStreamThrottleTimer()
      displayedContent.value = nextContent
      lastStreamRenderAt = Date.now()
      return
    }
    const now = Date.now()
    const elapsed = now - lastStreamRenderAt
    if (elapsed >= STREAM_RENDER_THROTTLE_MS) {
      clearStreamThrottleTimer()
      displayedContent.value = nextContent
      lastStreamRenderAt = now
    } else if (streamThrottleTimer === null) {
      streamThrottleTimer = setTimeout(() => {
        streamThrottleTimer = null
        displayedContent.value = props.content
        lastStreamRenderAt = Date.now()
      }, STREAM_RENDER_THROTTLE_MS - elapsed)
    }
  }
)

/** 活跃的复制反馈计时器集合，组件卸载时统一销毁 */
const activeTimers = new Set<ReturnType<typeof setTimeout>>()

/**
 * 响应式计算最终渲染 HTML
 */
const renderedHtml = computed(() => {
  // 依赖 isMounted、highlighterReady 与 shikiRevision 确保客户端挂载、高亮器与按需语言就绪后自动重算
  void isMounted.value
  void highlighterReady.value
  void shikiRevision.value

  let raw = displayedContent.value
  if (!raw || !raw.trim()) {
    return ''
  }

  const locale = currentLang()
  raw = raw
    .replace(/\{\{\s*current_lecture\s*\}\}/gi, translate(locale, 'ai.globalContextName'))
    .replace(/\{\{\s*group\s*\}\}/gi, translate(locale, 'ai.globalGroupName'))
    .replace(/\{\{\s*outline\s*\}\}/gi, translate(locale, 'ai.globalOutlineName'))
    .replace(/\{\{\s*selection\s*\}\}/gi, translate(locale, 'ai.noSelection'))

  try {
    return renderAndSanitize(raw)
  } catch {
    return `<p class="render-error">${escapeHtml(raw)}</p>`
  }
})

/**
 * 剪贴板写入安全降级实现
 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  if (typeof window === 'undefined') return false

  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 降级兜底方案
  }

  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.select()
    const success = document.execCommand('copy')
    document.body.removeChild(textarea)
    return success
  } catch {
    return false
  }
}

/**
 * 更新按钮的复制成功状态并在 1500ms 后自动复原
 */
function triggerButtonFeedback(btn: HTMLButtonElement, successText: string, originalText: string) {
  btn.classList.add('copied')
  const iconSpan = btn.querySelector('.btn-icon')
  const textSpan = btn.querySelector('.btn-text')

  if (iconSpan) iconSpan.innerHTML = ICONS.check
  if (textSpan) textSpan.textContent = successText

  const timer = setTimeout(() => {
    btn.classList.remove('copied')
    if (iconSpan) iconSpan.innerHTML = ICONS.copy
    if (textSpan) textSpan.textContent = originalText
    activeTimers.delete(timer)
  }, 1500)

  activeTimers.add(timer)
}

/**
 * 根容器事件委托处理所有复制点击
 */
const handleContainerClick = async (event: MouseEvent) => {
  const target = event.target as HTMLElement | null
  if (!target) return

  // 1. 代码块复制按钮
  const codeBtn = target.closest('.ai-code-copy-btn') as HTMLButtonElement | null
  if (codeBtn) {
    event.preventDefault()
    event.stopPropagation()
    const code = codeBtn.dataset.code || ''
    if (code) {
      const ok = await copyToClipboard(code)
      if (ok) {
        const locale = currentLang()
        triggerButtonFeedback(codeBtn, translate(locale, 'ai.copied'), translate(locale, 'ai.copy'))
        emit('copied', { type: 'code', text: code })
      }
    }
    return
  }

  // 2. 公式块复制按钮
  const mathBtn = target.closest('.ai-math-copy-btn') as HTMLButtonElement | null
  if (mathBtn) {
    event.preventDefault()
    event.stopPropagation()
    const tex = mathBtn.dataset.tex || ''
    if (tex) {
      const ok = await copyToClipboard(tex)
      if (ok) {
        const locale = currentLang()
        triggerButtonFeedback(mathBtn, translate(locale, 'ai.copied'), translate(locale, 'ai.copy'))
        emit('copied', { type: 'tex', text: tex })
      }
    }
    return
  }

  // 3. 点击公式节点本体复制 LaTeX
  const mathNode = target.closest('.math-node') as HTMLElement | null
  if (mathNode) {
    const tex = mathNode.dataset.tex || ''
    if (tex) {
      event.preventDefault()
      const ok = await copyToClipboard(tex)
      if (ok) {
        mathNode.classList.add('copied')
        const timer = setTimeout(() => {
          mathNode.classList.remove('copied')
          activeTimers.delete(timer)
        }, 600)
        activeTimers.add(timer)
        emit('copied', { type: 'tex', text: tex })
      }
    }
  }
}

onMounted(async () => {
  ensureHighlightPoolRegistered()
  isMounted.value = true
  const h = await getOrCreateHighlighter()
  if (h) {
    highlighterReady.value = true
  }
})

onUnmounted(() => {
  clearStreamThrottleTimer()
  activeTimers.forEach((timer) => clearTimeout(timer))
  activeTimers.clear()
})
</script>

<template>
  <div
    ref="rootContainerRef"
    class="ai-markdown-content"
    :class="[customClass, { 'is-streaming': isStreaming }]"
    @click="handleContainerClick"
    v-html="renderedHtml"
  />
</template>

<style scoped>
/* ================= 全局容器与排版基准 (随侧边栏无极拉伸动态缩放) ================= */
.ai-markdown-content {
  font-family: var(--lec-font-body);
  font-size: var(--ai-chat-font-size, 14px) !important;
  line-height: var(--ai-chat-line-height, 1.65) !important;
  color: var(--lec-text);
  word-break: break-word;
  transition: font-size 0.28s ease, line-height 0.28s ease;
}

/* 消息正文基础元素 */
.ai-markdown-content :deep(p),
.ai-markdown-content :deep(li),
.ai-markdown-content :deep(blockquote) {
  margin: 0.6em 0;
  font-size: var(--ai-chat-font-size, 14px) !important;
  line-height: var(--ai-chat-line-height, 1.65) !important;
  transition: font-size 0.28s ease, line-height 0.28s ease;
}

.ai-markdown-content :deep(p:first-child) {
  margin-top: 0;
}

.ai-markdown-content :deep(p:last-child) {
  margin-bottom: 0;
}

.ai-markdown-content :deep(h1),
.ai-markdown-content :deep(h2),
.ai-markdown-content :deep(h3),
.ai-markdown-content :deep(h4) {
  margin: 1em 0 0.4em;
  font-weight: 600;
  line-height: 1.35;
  color: var(--lec-text);
}

.ai-markdown-content :deep(h1) { font-size: 1.25em; border-bottom: 1px solid var(--lec-border); padding-bottom: 0.3em; }
.ai-markdown-content :deep(h2) { font-size: 1.15em; }
.ai-markdown-content :deep(h3) { font-size: 1.05em; }
.ai-markdown-content :deep(h4) { font-size: 1em; }

.ai-markdown-content :deep(ul),
.ai-markdown-content :deep(ol) {
  margin: 0.5em 0;
  padding-left: 1.3em;
}

.ai-markdown-content :deep(li) {
  margin: 0.25em 0;
}

.ai-markdown-content :deep(blockquote) {
  margin: 0.8em 0;
  padding: 0.5em 0.8em;
  border-left: 3px solid var(--lec-accent);
  background: var(--lec-surface);
  color: var(--lec-text-muted);
  border-radius: 0 var(--lec-radius-1) var(--lec-radius-1) 0;
}

.ai-markdown-content :deep(hr) {
  margin: 1em 0;
  border: none;
  border-top: 1px solid var(--lec-border);
}

.ai-markdown-content :deep(a) {
  color: var(--lec-accent);
  text-decoration: none;
  font-weight: 500;
}

.ai-markdown-content :deep(a:hover) {
  text-decoration: underline;
}

/* 行内代码 */
.ai-markdown-content :deep(:not(pre) > code) {
  font-family: var(--lec-font-mono);
  font-size: 0.88em;
  padding: 0.15em 0.4em;
  border-radius: var(--lec-radius-1);
  background: var(--lec-surface);
  color: var(--lec-text);
  border: 1px solid var(--lec-border);
}

/* 表格布局 */
.ai-markdown-content :deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin: 0.8em 0;
  font-size: 0.9em;
  display: block;
  overflow-x: auto;
}

.ai-markdown-content :deep(th),
.ai-markdown-content :deep(td) {
  border: 1px solid var(--lec-border);
  padding: 6px 10px;
  text-align: left;
}

.ai-markdown-content :deep(th) {
  background: var(--lec-surface);
  font-weight: 600;
}

/* ================= 数学公式渲染样式 ================= */
.ai-markdown-content :deep(.math-node) {
  cursor: copy;
  border-radius: var(--lec-radius-1);
  transition: background-color 0.15s ease;
}

.ai-markdown-content :deep(.math-node:hover) {
  background-color: var(--lec-accent-tint);
}

.ai-markdown-content :deep(.math-node.copied) {
  background-color: var(--lec-accent-tint);
}

/* 行内公式：伴读消息不用正文的 --lec-math-inline-size（.81em，为正文行距统一而缩小），
   否则叠上 custom.css 的 .math-inline .katex 1.02em，公式只有消息字号的 0.83 倍 */
.ai-markdown-content :deep(.math-inline) {
  display: inline-block;
  vertical-align: middle;
  padding: 0 0.15em;
  font-size: 1em;
}

.ai-markdown-content :deep(.math-inline .katex) {
  font-size: 1.1em;
}

/* 行间公式独立容器 */
.ai-markdown-content :deep(.ai-math-block-container) {
  margin: 0.8em 0;
  border: 1px solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-surface);
  overflow: hidden;
}

.ai-markdown-content :deep(.ai-math-toolbar) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 3px 8px;
  background: var(--lec-bg);
  border-bottom: 1px solid var(--lec-border);
  font-size: 11px;
}

.ai-markdown-content :deep(.ai-math-tag) {
  font-family: var(--lec-font-mono);
  font-weight: 600;
  color: var(--lec-text-muted);
  letter-spacing: 0.5px;
}

.ai-markdown-content :deep(.ai-math-copy-btn),
.ai-markdown-content :deep(.ai-code-copy-btn) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 1px solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-bg);
  color: var(--lec-text-muted);
  font-size: 11px;
  font-family: var(--lec-font-mono);
  cursor: pointer;
  transition: all 0.15s ease;
}

.ai-markdown-content :deep(.ai-math-copy-btn:hover),
.ai-markdown-content :deep(.ai-code-copy-btn:hover) {
  background: var(--lec-surface);
  color: var(--lec-accent);
  border-color: var(--lec-accent);
}

.ai-markdown-content :deep(.ai-math-copy-btn.copied),
.ai-markdown-content :deep(.ai-code-copy-btn.copied) {
  background: var(--lec-accent-tint);
  color: var(--lec-accent);
  border-color: var(--lec-accent);
}

.ai-markdown-content :deep(.btn-icon) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.ai-markdown-content :deep(.math-block) {
  margin: 0;
  padding: 10px 14px;
  overflow-x: auto;
  text-align: center;
}

/* ================= 代码块与 Shiki 高亮 ================= */
.ai-markdown-content :deep(.ai-code-block) {
  margin: 0.8em 0;
  border: 1px solid var(--lec-border);
  border-radius: var(--lec-radius-1);
  background: var(--lec-surface);
  overflow: hidden;
}

.ai-markdown-content :deep(.ai-code-header) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  background: var(--lec-bg);
  border-bottom: 1px solid var(--lec-border);
}

.ai-markdown-content :deep(.ai-code-lang) {
  font-family: var(--lec-font-mono);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--lec-text-muted);
}

.ai-markdown-content :deep(.ai-code-body) {
  position: relative;
  overflow-x: auto;
}

.ai-markdown-content :deep(.ai-code-body pre) {
  margin: 0;
  padding: 10px 14px;
  font-family: var(--lec-font-mono);
  font-size: 12.5px;
  line-height: 1.55;
  background-color: transparent !important;
}

/* Shiki 深浅色主题自适应规则 */
.ai-markdown-content :deep(.shiki) {
  background-color: transparent !important;
}

html.dark .ai-markdown-content :deep(.shiki) {
  color: var(--shiki-dark) !important;
}

html.dark .ai-markdown-content :deep(.shiki span) {
  color: var(--shiki-dark) !important;
}

html:not(.dark) .ai-markdown-content :deep(.shiki) {
  color: var(--shiki-light, inherit) !important;
}

html:not(.dark) .ai-markdown-content :deep(.shiki span) {
  color: var(--shiki-light, inherit) !important;
}

/* 未完成流式打字态指示 */
.ai-markdown-content.is-streaming :deep(p:last-child::after) {
  content: '▋';
  display: inline-block;
  margin-left: 2px;
  vertical-align: baseline;
  color: var(--lec-accent);
  animation: pulse-caret 1s infinite;
}

@keyframes pulse-caret {
  0%, 100% { opacity: 1; }
  50% { opacity: 0; }
}
</style>

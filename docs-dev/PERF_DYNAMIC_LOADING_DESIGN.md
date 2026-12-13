# Engine Runtime Optimization: Dynamic Loading & Unused Resource Reclamation (`PERF_DYNAMIC_LOADING_DESIGN.md`)

> Status: **Phase 1 Approved Design Specification** (`perf/dynamic-loading-and-reclamation`)
> Scope: Eliminating eager global bundle/runtime bloat, enforcing on-demand code & data loading, bounding in-memory caches with deterministic eviction, and reducing build-time V8 heap pressure while preserving all SSR hydration, P3b access-tier isolation, `<100ms` search UX, BFCache/scroll-restoration, and CI gate invariants.

---

## 1. Executive Summary & Measured BEFORE Diagnosis

Static bundle inspection and Playwright + CDP runtime profiling against the canonical demo production build (`site/.e2e-demo/dist`, `993` files, `34,776,851 B` raw / `17,071,789 B` gzip-9) identified four structural root causes of runtime and build-time overhead:

### 1.1 Hidden Eager AI Companion & Shiki WASM Cold-Load Cascade (`2,658,057 B` JS on Every Route)
- **`site/docs/.vitepress/theme/index.ts:66-68,101`** statically imports `AiSidebar.vue`, `SelectionToolbar.vue`, and `LectureProgressCard.vue` and mounts `<AiSidebar />` + `<SelectionToolbar />` unconditionally in `Layout()` (`'layout-bottom'`) whenever `companionRuntime().enabled` is true.
- **`site/docs/.vitepress/theme/components/ai/AiSidebar.vue:264-270`** executes `watch(() => lectureInfo.value.lectureId, () => void reloadLectureSessions(), { immediate: true })` even while `aiState.isOpen === false`.
- On any visitor or test fixture with stored sessions (`GET /api/db/sessions` + `GET /api/db/messages`), `AiSidebar` populates `difyMessages` inside the CSS-hidden `<AiSidebarShell>` (`visibility: hidden`, `AiSidebarShell.vue:434`), mounting `ChatContainer.vue:368` -> async `MarkdownRenderer.vue:27,149-156`.
- `MarkdownRenderer.vue:27` imports full `'shiki'` (`createHighlighter`), causing Rollup to emit **`371` JS chunks (`14,852,947 B`)** including ~250+ unused TextMate language/theme chunks (`emacs-lisp` `804,674 B`, `cpp` `697,516 B`, `wolfram` `268,595 B`, `angular-ts` `211,780 B`) plus Oniguruma WASM (`wasm.CG6Dc4jp.js`, `622,336 B`). On cold load of `/` (`3,598,878 B` total decoded JS), **`2,658,057 B` (`73.9%`, `23` JS chunks) + `2` KaTeX `.woff2` fonts (`43,066 B`)** download in the background while the AI Sidebar is closed.

### 1.2 Global Entry `theme.*.js` Regressed to `710,728 B` Raw (`231,178 B` Gzip-9)
Every HTML page carries `<link rel="modulepreload" href="/assets/chunks/theme.<hash>.js">`. Historical `theme.*.js` (`369.3 KB` post-F5 in `docs-dev/BUILD.md:34`) grew to **`710,728 B`** due to four eager static imports:
1. **All-Locale + Admin Dashboard i18n Monolith (`201,765 B` / `28.4%` of `theme.*.js`)**: `site/docs/.vitepress/i18n/index.ts:13-14,26` statically imports both `zh-CN.ts` (`44,837 B` compiled core) and `en.ts` (`44,992 B` compiled core), which in turn spread `dashboard.zh-CN.ts` (`55,332 B`) and `dashboard.en.ts` (`56,604 B`) at `zh-CN.ts:12,940` and `en.ts:6,933`. Thus **`111,936 B`** of `/dashboard`-only strings and **`44,992 B`** of inactive-locale strings ship in `theme.*.js` on every reading page.
2. **Eager Dialogs, Drawers & Route-Specific Chrome (`~176,441 B`)**: `theme/index.ts:57-70,92-104` statically bundles the full dialog/drawer bodies of `ReaderSettingsPanel.vue` (`1,609` lines incl. BYOK tester & theme JSON validator), `LectureExportButton.vue` (`1,089` lines incl. `@page` print CSS generator, hidden via `v-if="isLecture"` on non-lecture routes), `AiSidebar.vue` + `AiSidebarShell.vue` + `ChatContainer.vue` + `SessionHistoryDrawer.vue` + `pptxUploader.ts` (`AiSidebar.vue:39`), `SelectionToolbar.vue` (`596` lines), `LectureProgressCard.vue` (`679` lines, lecture-only), `ConceptHeaderBar.vue` (`408` lines, concept-only), and `ConceptRelatedFooter.vue` (`97` lines, concept-only).
3. **Eager Chart Viewer & `DOMPurify` (`~67,000 B`)**: `theme/index.ts:19,158` mounts `chartsFeature` on every route; `charts/index.ts:20` statically imports `charts/modal.ts` (`1,263` lines), which has a top-level `import DOMPurify from 'dompurify'` (`charts/modal.ts:13`, used only inside `sanitizeSvgMarkup` at `L579-590` when opening a vector figure in the modal). Additionally, `charts/page.ts:382` calls `preloadViewer()` as soon as any chart renders, eagerly downloading `photoswipe.esm` (`60,452 B`) on `/mea/L01` even when the reader never opens the modal.
4. **All 18 Default-Theme Slot Components Statically Inlined (`~38,400 B`)**: `plugins/lectureThemePlugin.mts:348-366` (`componentsModuleSource`) emits static `import __static0..17` for all `18` `SLOT_NAMES` of `defaultTheme`, bundling home-only `Atlas*` (6 slots) + `Canvas*` (4 slots) and modal-only `SearchPanel` + lecture-only `FigureFrame` / `QuizHeader` into global `theme.*.js`.
5. **Static `curriculum.data.mts` Violation (`curriculum/loader.ts:62`)**: `curriculum/loader.ts:62` executes static `import { data as inlineData } from './curriculum.data.mts'`, directly contradicting `curriculum/curriculum.data.mts:7-9` ("`loader.ts` loads it with a dynamic `import()`, so it becomes its own chunk"). Currently isolated in `model.C5bQJ0kN.js` (`36,995 B`) only because no top-level `theme/index.ts` import pulls `loader.ts`, this latent defect would inject the full inline curriculum JSON into `theme.*.js` on any shared caller and couples `GroupPage.vue:17` to `map/canvas/model.ts`.

### 1.3 Global CSS Monolith (`style.DEopgwyS.css` = `685,615 B` Raw / `166,055 B` Gzip-9)
- VitePress 1.6.4 hardcodes `cssCodeSplit: false` (`node_modules/vitepress/dist/node/chunk-D3CUZ4fa.js:45284`), concatenating all Vite-imported stylesheets—even those inside async components (`DashboardPage.vue` -> `dashboard.css`, `45,958 B` minified / `480` `.db-*` rules; `charts/modal.ts:88` -> `photoswipe.css`, `8,206 B` minified / `75` `.pswp` rules)—into one global `assets/style.*.css`.
- `plugins/lectureThemePlugin.mts:335` (`virtualModuleSource`) statically imports `result.fonts` across **all** enabled themes (`228` `@font-face` rules = `229,267 B`, of which `218,717 B` are `datasheet`'s `@fontsource` Noto Serif SC, Noto Sans SC, and JetBrains Mono). Sites with `defaultTheme: 'reader'` (`themes/reader/theme.json:9`, `fonts: []`) still pay `218.7 KB` of unused `@font-face` CSS on every page.

### 1.4 Unbounded In-Memory Caches, Missing Abort/Eviction & Build-Time Heap Duplication
Across the 12-checkpoint SPA navigation benchmark (`/` -> Search -> Canvas -> `/mea/` -> `/mea/L01` Modal -> Settings -> AI Sidebar -> `/mea/L02`..`/prb/L01` -> `/`), post-GC `JSHeapUsedSize` grew from **`13,493,152 B` to `20,163,012 B` (`+6.67 MB` / `+49.4%`)**:
- **`search/engine.ts:65-93,248,670-750,981`**: `states` (`Map<string, LocaleIndexState>`) retains every inflated `ClientBodySection` across all `sectionsByShard` indefinitely (`text` + `textLower: text.toLowerCase()` + 8 metadata fields; scaling to **`30–45 MB` JS heap** on an `8 MiB` compressed shard corpus). `closeSearch()` (`SearchHost.vue:162-177`) has no `AbortController` on `pumpShards` (`2` shards completed *after* modal close in baseline Step 1), and `query()` (`engine.ts:981,996`) allocates ~45k temporary concatenated `combinedLower` strings **per keystroke**.
- **`charts/sidecar.ts:59-62`**: `cache` `Map<string, SidecarData>` is unbounded across SPA hops (`0 -> 5` in baseline; `clear()` at `L102` has zero runtime callers) AND keys solely by `lecture`, omitting `prefix()` (`/charts/` vs `/_access/<tier>/charts/`)—a P3b access-tier cache-key collision bug across session transitions.
- **`curriculum/canvasLoader.ts:58` & `map/canvas/model.ts:542`**: `canvasLoader.ts` retains `cached` (`CanvasBundle`) permanently after leaving `/`, which pins `readerRouteCache` (`WeakMap<object, Map<...>>` keyed on `bundle.reader` at `map/canvas/model.ts:542`) in RAM for the tab's lifetime.
- **`curriculum/loader.ts:73-83`**: `merged` `Map` never purges stale locale entries from superseded `AccessResult` resolutions.
- **`reading/concepts.ts:38-40,163-204`**: `hoverCache` is never evicted after leaving lecture/concept pages and lacks `accessVersion` invalidation on auth/tier downgrade.
- **`components/ai/neonRepository.ts:212`**: `LocalStorageAdapter.set()` executes `this.memoryFallback.set(rawKey, jsonStr)` **unconditionally before `window.localStorage.setItem`**, permanently duplicating every persisted AI session and message JSON string in a JS `Map` even when `localStorage` succeeds.
- **`components/ai/sessionStore.ts:109-110` & `MarkdownRenderer.vue:140` & `progress/progressStore.ts:279`**: `persistedSessionIds`/`conversationIds` grow without cap; `MarkdownRenderer` `highlightCache` (`256` HTML entries) is never trimmed on sidebar close or background tab hide; `progressStore.ts:765` retains raw `baseSeedData` array alongside the indexed `seed` `Map`.
- **Build-Time V8 Heap (`5.6–6.0 GB` Peak Working Set, `scripts/build.mjs:17` `DEFAULT_BUILD_HEAP_MB = 8192`)**:
  - `tools/lectures.json` (`199,674 B` demo; `19–25+ MiB` on 400-lecture corpora) is **server/build-only** (written in `concepts/toolFiles.mts:155-179`, read exclusively by `server/src/tools/loader.ts:220-235`; zero browser references), yet `buildToolFiles()` materializes all tiers' stringified `lectures.json` payloads simultaneously in a `Map<string, string>` during `buildEnd` right at peak VitePress SSR heap, while `config.mts:109,148-154`, `conceptsPlugin.mts:107`, and `access/build.mts:604` scan and retain raw lecture Markdown strings (`raw: string`) three separate times.

---

## 2. Three-Domain Architectural Split

To prevent conflating orthogonal optimizations, Phase 2 cleanly separates changes into three non-overlapping mechanisms:

| Optimization Domain | Mechanism | Target Bottlenecks | What It Must NEVER Do |
|---|---|---|---|
| **A. Runtime Code & Asset Lazy Loading** | Async Vue subcomponents (`defineAsyncComponent`), dynamic `import()`, `shiki/core` JS regex engine, `?url` on-demand `<link rel="stylesheet">` for non-SSR admin/modal CSS, `async enhanceApp` non-root locale loading | `theme.*.js` (`710.7 KB -> <= 420 KB`), cold-load `/` JS (`3.60 MB -> <= 650 KB`), `style.*.css` (`685.6 KB -> <= 635 KB` datasheet / `<= 420 KB` reader), Shiki chunks (`371 -> <= 200`, `0` WASM) | Never defer SSR-visible above-the-fold DOM without `bodyHydration` gating; never split into 15+ micro-chunk waterfalls; never strip `defaultTheme` fonts needed on first paint |
| **B. Runtime In-Memory Reclamation** | Central `core/reclamation.ts` (`ReclaimablePool<K, V>` LRU + byte budget + idle TTL + SPA route-leave hooks + synchronous `accessVersion` sweep + `60s` `visibilitychange` hidden trim + `AbortController` on search shard pump) | `search/engine.ts` (`sectionsByShard` + keystroke allocations), `charts/sidecar.ts` (tier-keyed LRU), `canvasLoader.ts` (`cached` + `WeakMap` unpin), `concepts.ts` (`hoverCache`), `neonRepository.ts` (`memoryFallback` leak), `MarkdownRenderer` `highlightCache` | Never attempt to "unload" ESM module promises (`echartsPromise`, `mermaidPromise`, `wavedromPromise`); never dispose live charts on the *current* page (`charts-lifecycle.spec.ts:103`); never block BFCache with `unload` |
| **C. Build-Time & Server Memory Discipline** | Single shared build-time lecture scan releasing `raw` strings after indexing, streamed per-tier disk writes for `tools/lectures.json`, pruning ~250 dead Shiki grammar transforms, bounded server `ToolDataStore` cache | VitePress `buildEnd` + Rollup AST transform heap (`5.6–6.0 GB` peak RSS on 448-page builds) and `lecture-api` container RAM on multi-tier `25+ MiB` `tools/lectures.json` | Never alter `tools/lectures.json`, `tools/concepts.json`, or `tools/tiers.json` JSON schemas (`check_access_dist.mjs:387-422` & `server/src/tools/loader.ts:60-90`) |

---

## 3. Resource Reclamation & Eviction Architecture (`core/reclamation.ts`)

### 3.1 Core Interfaces (`ReclaimablePool` & `ReclamationManager`)

```ts
// site/docs/.vitepress/theme/core/reclamation.ts
export type TrimMode = 'soft' | 'idle' | 'access' | 'all'

export type PoolId =
  | 'charts.sidecar'
  | 'search.shards'
  | 'curriculum'
  | 'canvas'
  | 'concepts.hover'
  | 'ai.highlight'
  | 'ai.sessions'

export interface PoolStats {
  entries: number
  maxEntries: number
  approxBytes: number
  maxBytes: number | null
  hits: number
  misses: number
  evictions: number
  accessEpoch: number
}

export interface ReclaimableAdapter {
  readonly id: PoolId
  stats(): PoolStats
  trim(mode: TrimMode): number // returns evicted entry count
  onRouteLeave?(fromPath: string | null, toPath: string): void
  onAccessChange?(nextAccessEpoch: number): void
}

export interface PoolOptions<K, V> {
  id: PoolId
  maxEntries: number
  maxBytes?: number | null
  idleTtlMs?: number | null
  sizeOf?: (value: V, key: K) => number
  onEvict?: (key: K, value: V, reason: 'lru' | 'bytes' | 'ttl' | 'trim' | 'access' | 'route') => void
  now?: () => number
}
```

### 3.2 Lifecycle Integration & Zero-Listener-Leak Wiring
1. **Post-Hydration Gate**: No reclamation hook runs during SSR or before `initialHydrationPassed === true` (`data-hydrated="1"` in `theme/index.ts:174,227`).
2. **Single `AppFeature` Listener Registration**: `reclamationAppFeature` (`id: 'reclamation'`) installs **once** inside `core/lifecycle.ts` `installApp(appController.signal)` at initial mount, registering a single `document.addEventListener('visibilitychange', ..., { signal })`. Because it never adds or removes `window` listeners lazily during SPA hops, `tests/e2e/lifecycle.spec.ts:108-131` (`window.__LISTENER_COUNT__`) observes **zero listener growth (`delta === 0`)**.
3. **Four Deterministic Eviction Triggers**:
   - **Capacity / Byte-Budget LRU (`lru` / `bytes`)**: `ReclaimablePool<K, V>` maintains a Map-ordered LRU (`delete` + re-`set` on `get()`), evicting oldest entries synchronously on `set()` whenever `entries > maxEntries` or `approxBytes > maxBytes`.
   - **SPA Route-Leave Scope (`onRouteLeave(fromPath, toPath)`)**: Called by `core/lifecycle.ts` inside `enter(rawPath)` right after `leave()` aborts the prior visit's `AbortController`. Starts grace-TTL timers for route-domain caches instead of `0ms` immediate purge (preventing back-navigation re-fetch waterfalls on `Lecture <-> Concept` or `Home <-> Group` hops):
     - Leaving `/` (Home): starts `60_000 ms` idle timer on `canvas` (`canvasLoader.ts` `cached`), which when fired clears `cached` and unpins `map/canvas/model.ts:542` `readerRouteCache` `WeakMap`. Re-entering `/` cancels the timer.
     - Leaving all lecture/concept routes: starts `300_000 ms` (`5 min`) idle timer on `concepts.hover` (`reading/concepts.ts` `hoverCache`).
   - **Access-Tier / Identity Epoch Sweep (`onAccessChange(accessEpoch)`)**: Subscribed to `access/store.ts` `accessVersion()`. Whenever `accessVersion()` increments (sign-in, sign-out, or gateway tier change), **synchronously** purges stale-tier entries across `charts.sidecar`, `curriculum`, `canvas`, `concepts.hover`, and delegates to `LectureSearchEngine`'s `tierEpoch` fence (`tests/unit/search-index.test.ts:967`), guaranteeing **zero cross-tier data retention**.
   - **Background Tab Trim (`visibilitychange` -> `hidden` for `60_000 ms`)**: When `document.visibilityState === 'hidden'` persists for `60s` (cancelled immediately if tab returns `visible`), runs `reclamationManager.trim('idle')`: evicts unloaded/inactive search body shards (`search.shards`, keeping `titleDocs` intact), clears `ai.highlight` (`MarkdownRenderer` `highlightCache`), drops `canvas` if not currently on `/`, and trims `charts.sidecar` to `maxEntries: 2` (preserving current page's lecture if on a lecture route). Never uses `unload` or unconditional `pagehide` destruction, preserving browser **BFCache** (`pageshow.persisted`).

### 3.3 Per-Subsystem Eviction Policy Table

| Pool ID | Module | Key Shape | Capacity / Byte Cap | Idle / Route Policy | Access Change |
|---|---|---|---|---|---|
| `charts.sidecar` | `theme/charts/sidecar.ts` | `${prefix}::${lecture}` (fixes P3b tier-key bug) | `maxEntries: 12` (`~200 KB` typical) | `trim('idle')` shrinks to `2` most-recent | Instant clear (`evictions += size`) |
| `search.shards` | `theme/search/engine.ts` | `${locale}::${bucketKey}:${shardId}` | `maxEntries: 24`, `maxBytes: 4_194_304` (`4 MiB` UTF-16) | `closeSearch()` aborts `pumpShards` (`AbortController`) + `120_000 ms` (`2 min`) idle TTL; inactive locales evicted immediately (`titleDocs` `<= 1 MiB` pinned!) | `tierEpoch` bump + `evictTierData()` |
| `curriculum` | `theme/curriculum/loader.ts` | `${accessEpoch}::${locale}` | `maxEntries: 2` (`root` + active locale) | Kept warm across group/home hops | Instant purge of old `accessEpoch` |
| `canvas` | `theme/curriculum/canvasLoader.ts` | `${accessEpoch}::${edgesLen}` | `maxEntries: 1` | `60_000 ms` TTL after leaving `/` (unpins `readerRouteCache` `WeakMap`) | Instant clear |
| `concepts.hover` | `theme/reading/concepts.ts` | `accessEpoch` singleton | `maxEntries: 1` (`items` count tracked in `approxBytes`) | `300_000 ms` (`5 min`) TTL off lecture/concept routes | Instant clear |
| `ai.highlight` | `components/ai/MarkdownRenderer.vue` | `${theme}::${lang}::${hash}` | `maxEntries: 128`, `maxBytes: 524_288` (`512 KiB`) | Cleared on AI Sidebar close (`60s` grace) & `trim('idle')` | Retained (syntax HTML is user-input derived) |
| `ai.sessions` | `components/ai/sessionStore.ts` & `neonRepository.ts` | `sessionId` | `maxEntries: 50` (`conversationIds` / `persistedSessionIds`); `memoryFallback` `0` entries when `localStorage` works | `memoryFallback` written **only** inside `catch` when `localStorage.setItem` throws | Cleared on auth owner switch |

### 3.4 `__LECTURE_DEBUG__.panel('memory')` Observability Contract

Registered via `registerDebugPanel('memory', ...)` (SSR-safe, zero cost when debug is disabled, active under `import.meta.env.DEV` or `?debug=1` / `localStorage['lecture:debug']='1'`):
- **`__LECTURE_DEBUG__.panel('memory')`** returns:
  ```json
  {
    "manager": {
      "accessEpoch": 1,
      "routeLeaves": 11,
      "trims": 1,
      "hiddenTrims": 0
    },
    "pools": {
      "charts.sidecar": { "entries": 5, "maxEntries": 12, "approxBytes": 9420, "maxBytes": null, "hits": 3, "misses": 5, "evictions": 0, "accessEpoch": 1 },
      "search.shards": { "entries": 0, "maxEntries": 24, "approxBytes": 0, "maxBytes": 4194304, "hits": 11, "misses": 11, "evictions": 11, "accessEpoch": 1 },
      "curriculum": { "entries": 1, "maxEntries": 2, "approxBytes": 26127, "maxBytes": null, "hits": 4, "misses": 1, "evictions": 0, "accessEpoch": 1 },
      "canvas": { "entries": 0, "maxEntries": 1, "approxBytes": 0, "maxBytes": null, "hits": 0, "misses": 1, "evictions": 1, "accessEpoch": 1 },
      "concepts.hover": { "entries": 1, "maxEntries": 1, "approxBytes": 4350, "maxBytes": null, "hits": 1, "misses": 1, "evictions": 0, "accessEpoch": 1 },
      "ai.highlight": { "entries": 0, "maxEntries": 128, "approxBytes": 0, "maxBytes": 524288, "hits": 0, "misses": 0, "evictions": 0, "accessEpoch": 1 },
      "ai.sessions": { "entries": 0, "maxEntries": 50, "approxBytes": 0, "maxBytes": null, "hits": 0, "misses": 0, "evictions": 0, "accessEpoch": 1 }
    }
  }
  ```
- **Actions**:
  - `__LECTURE_DEBUG__.run('memory', 'trim', 'idle' | 'soft' | 'access' | 'all')`: deterministically executes trim in Vitest/Playwright without waiting for wall-clock `setTimeout` timers, returning total evicted entries.
  - `__LECTURE_DEBUG__.run('memory', 'evictPool', '<PoolId>')`: deterministically clears one named pool and returns its updated `PoolStats`.
- **Backward Compatibility**: `__LECTURE_DEBUG__.panel('charts')` (`generation`, `path`, `running`, `lastSettle`, `chartsDone`, `live`, `page`, `figures`, `sidecarCache`, `modalOpen`, `rerenderAll`, `disposeAll`) remains **100% unchanged** (`tests/e2e/charts-lifecycle.spec.ts:43-58,103`).

---

## 4. Ranked Phase 2 Optimization Modules & Disjoint File Ownership

Phase 2 work is partitioned into **5 strictly disjoint work packages (`W1`–`W5`)** with **zero shared file paths**, enabling parallel implementation without merge conflicts.

### P0 — Critical Cold-Load & Global Bundle/Memory Fixes (`W1`, `W2`, `W4`)

#### Work Package `W1` (`P0`): AI Companion Deferred Mount, Shiki Core Migration & Lazy UI Chrome
- **Exclusive File Ownership**:
  - `site/docs/.vitepress/theme/index.ts`
  - `site/docs/.vitepress/theme/components/ReaderSettingsPanel.vue` + new `site/docs/.vitepress/theme/components/ReaderSettingsDialog.vue`
  - `site/docs/.vitepress/theme/components/LectureExportButton.vue` + new `site/docs/.vitepress/theme/components/LectureExportMenu.vue`
  - `site/docs/.vitepress/theme/components/ConceptHeaderBar.vue`
  - `site/docs/.vitepress/theme/components/ConceptRelatedFooter.vue`
  - `site/docs/.vitepress/theme/components/ai/AiSidebar.vue` + new `site/docs/.vitepress/theme/components/ai/AiSidebarBody.vue`
  - `site/docs/.vitepress/theme/components/ai/AiSidebarShell.vue`
  - `site/docs/.vitepress/theme/components/ai/ChatContainer.vue`
  - `site/docs/.vitepress/theme/components/ai/SelectionToolbar.vue`
  - `site/docs/.vitepress/theme/components/ai/LectureProgressCard.vue`
  - `site/docs/.vitepress/theme/components/ai/useLectureContext.ts`
  - `site/docs/.vitepress/theme/components/ai/MarkdownRenderer.vue`
- **Design Specification**:
  1. **Stop Closed-Sidebar API & Shiki Cascade (`-2,658,057 B` cold-load JS)**:
     - Keep `AiSidebar.vue` as a `<3 KB` synchronous shell rendering `.ai-trigger-tab` and `<aside class="ai-sidebar-shell" inert="">` so `tests/e2e/ai-sidebar.spec.ts:181,285` pass on initial paint.
     - Move `ChatContainer`, `SessionHistoryDrawer`, `useDifyChat`, `pptxUploader`, `byokClient`, and `reloadLectureSessions()` (`GET /api/db/sessions`, `GET /api/db/messages`) into async `AiSidebarBody.vue`, mounted via `v-if="hasEverOpened || aiState.isOpen"`. Zero `/api/db/*` or `MarkdownRenderer` fetches occur while the sidebar remains closed.
     - Gate `useLectureContext.ts` `scroll` + `selectionchange` listeners so scroll heading-spy runs only when `aiState.isOpen` is true, and `SelectionToolbar.vue` loads its action menu lazily on first non-collapsed selection inside `.vp-doc`.
  2. **Shiki Core + JS RegExp Engine (`-6.7+ MB` dist JS, `-622 KB` WASM, `-170+` chunks)**:
     - In `MarkdownRenderer.vue:27,149-156`, replace `import { createHighlighter } from 'shiki'` with `import { createHighlighterCore } from 'shiki/core'` + `import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'` (`createJavaScriptRegexEngine({ forgiving: true })`), loading only `shiki/themes/github-light.mjs` + `shiki/themes/github-dark.mjs` on init and importing `shiki/langs/<lang>.mjs` dynamically per fenced code language actually encountered (`17` allowlisted languages). All subpaths already ship in `shiki@2.5.0` (`site/node_modules/shiki/package.json:24-53`).
     - Register `ai.highlight` with `core/reclamation.ts` (`maxEntries: 128`, `maxBytes: 524_288`, cleared on sidebar close / `trim('idle')`).
  3. **Thin Trigger Shells for Settings, Export, Concept Chrome & Progress Card (`~-165 KB` from `theme.*.js`)**:
     - `ReaderSettingsPanel.vue`: keep `<button data-lec-settings-btn>` (36x36 geometry preserved -> zero navbar CLS in `home-dash.spec.ts:255`, `mobile-nav.spec.ts:35`) + `syncCommittedToRoot()` synchronous; load `ReaderSettingsDialog.vue` (`1,400` lines + `byokClient` + `validateThemeImportJson`) via `defineAsyncComponent` on `v-if="isOpen"`.
     - `LectureExportButton.vue`: keep `v-if="isLecture"` `<button class="lecture-export-btn">` synchronous; load `LectureExportMenu.vue` (`@page` print CSS & `html-to-image` fallback) via `defineAsyncComponent` on `v-if="isOpen"`, and clean up `afterprint` + `60s` timer in `onBeforeUnmount`.
     - `ConceptHeaderBar` & `ConceptRelatedFooter`: gate in `Layout()` by synchronous `isConceptRoute` (`frontmatter.value?.conceptSlug || /(?:^|\/)concepts\/./.test(route.path)`), wrapping both in `defineAsyncComponent` participating in `beginBodyHydration()` / `endBodyHydration()` so non-concept pages (`99%` of routes) fetch neither chunk while `/concepts/<slug>` hydrates SSR `<h1>` cleanly before `data-hydrated="1"`.
     - `LectureProgressCard`: load via `defineAsyncComponent` only on lecture routes (`isMounted && isLecture` is already client-only post-mount at `LectureProgressCard.vue:224`, so zero SSR impact).

#### Work Package `W2` (`P0`): i18n Locale/Dashboard Split & Dashboard CSS Isolation
- **Exclusive File Ownership**:
  - `site/docs/.vitepress/i18n/index.ts`
  - `site/docs/.vitepress/i18n/useT.ts`
  - `site/docs/.vitepress/i18n/zh-CN.ts`
  - `site/docs/.vitepress/i18n/en.ts`
  - `site/docs/.vitepress/i18n/dashboard.zh-CN.ts`
  - `site/docs/.vitepress/i18n/dashboard.en.ts`
  - (new) `site/docs/.vitepress/i18n/loader.ts`
  - `site/docs/.vitepress/theme/dashboard/DashboardPage.vue`
  - `site/tests/unit/i18n-dict.test.ts`
- **Design Specification**:
  1. **Decouple `dashboard.*` (`-111,936 B` from `theme.*.js`)**: Remove static `...dashboardZhCN` / `...dashboardEn` spreads from `zh-CN.ts:940` and `en.ts:933`. Export `registerMessages(lang, dict)` and `ensureDashboardLocaleLoaded(lang)` from `i18n/loader.ts`. `DashboardPage.vue` loads `ensureDashboardLocaleLoaded(lang)` during setup/async-component resolution before rendering `dsh.*` keys.
  2. **Lazy Non-Root Locale (`-44,992 B` from `theme.*.js`, Zero `/en/` Hydration Mismatch)**:
     - Keep `zh-CN` core synchronous as fallback root dictionary; load `en.ts` core dynamically via `await ensureLocaleLoaded(initialLang)` inside `theme/index.ts` `async enhanceApp` (which VitePress 1.6.4 awaits **before** `router.go()` and `app.mount('#app')`, verified at `node_modules/vitepress/dist/client/app/index.js:77-83,129-135`) whenever initial route/lang is `en`, and inside `router.onBeforeRouteChange` / Settings language preview.
     - During SSR (`import.meta.env.SSR`) and Node unit tests (`typeof window === 'undefined'`), `en.ts` and `dashboard.*` are registered synchronously or tested via `i18n-dict.test.ts` so full compile-time `MessageKey` + `DashboardMessageKey` parity and `check_i18n_strings.mjs` remain 100% enforced.
  3. **Decouple `dashboard.css` from Global `style.*.css` (`-45,958 B` minified CSS)**:
     - Because VitePress hardcodes `cssCodeSplit: false`, replace `import './dashboard.css'` in `DashboardPage.vue` with `import dashboardCssUrl from './dashboard.css?url'` and await a `<link rel="stylesheet" data-lec-css="dashboard" href="...">` load helper before mounting `DashboardPage`, eliminating all `480` `.db-*` rules from global `assets/style.*.css` without FOUC on `/dashboard`.

#### Work Package `W4` (`P0/P1`): Central `ReclamationManager`, Search Memory/Abort & Cache Bounds
- **Exclusive File Ownership**:
  - (new) `site/docs/.vitepress/theme/core/reclamation.ts`
  - `site/docs/.vitepress/theme/core/lifecycle.ts`
  - `site/docs/.vitepress/theme/search/engine.ts`
  - `site/docs/.vitepress/theme/search/SearchHost.vue`
  - `site/docs/.vitepress/theme/charts/sidecar.ts`
  - `site/docs/.vitepress/theme/reading/concepts.ts`
  - `site/docs/.vitepress/theme/progress/progressStore.ts`
  - `site/docs/.vitepress/theme/components/ai/neonRepository.ts`
  - `site/docs/.vitepress/theme/components/ai/sessionStore.ts`
- **Design Specification**:
  1. Implement `core/reclamation.ts` (`ReclaimablePool`, `reclamationManager`, `__LECTURE_DEBUG__.panel('memory')`) and wire post-hydration `onRouteLeave` + `installApp` `visibilitychange` (`60s` hidden trim) in `core/lifecycle.ts`.
  2. **`search/engine.ts` & `SearchHost.vue`**:
     - Attach per-open `AbortController` to `pumpShards` so `closeSearch()` aborts in-flight shard requests immediately (`0` post-close shard completions) and requeues aborted keys cleanly as `pendingShards` (not `failedShardKeys`!) for the next open.
     - Bound `sectionsByShard` in `ReclaimablePool('search.shards', { maxEntries: 24, maxBytes: 4 * 1024 * 1024, idleTtlMs: 120_000 })`; evict non-active locales immediately on locale switch while pinning `titleDocs` (`<= 1 MiB`) per `(locale, accessVersion)` so `Ctrl+K` first results stay `<= 100ms` (`tests/e2e/search.spec.ts:32,44`).
     - Eliminate per-keystroke `combinedLower` string concatenation (`engine.ts:981`) and repeated `sec.crumb.toLowerCase()` (`engine.ts:996`) by precomputing `crumbLower` on section parse and `docMetaLower` once on `ClientTitleDoc`.
  3. **`charts/sidecar.ts`**: Key cache & inflight by `${prefix}::${lecture}` inside `ReclaimablePool('charts.sidecar', { maxEntries: 12 })` and clear synchronously on `accessVersion` change, keeping `SidecarLoader` interface (`load`, `url`, `has`, `clear`, `size`) 100% intact (`tests/unit/charts-sidecar.test.ts`).
  4. **`reading/concepts.ts`**: Version `hoverCache` by `accessVersion`, clear immediately on access change, and evict `5 min` after leaving lecture/concept routes.
  5. **`neonRepository.ts:212`, `sessionStore.ts:109-110`, `progressStore.ts:765`**: Move `this.memoryFallback.set(rawKey, jsonStr)` exclusively into the `catch` block / non-browser branch (`0` duplicate RAM entries when `localStorage` works); bound `sessionStore` Maps to LRU `50`; drop raw `baseSeedData` reference after `seedIndex()` populates `seed`.

---

### P1 — Bundle Splitting for Charts Modal, Slots & Data Loaders (`W3`)

#### Work Package `W3` (`P1`): Charts Viewer/`DOMPurify` Split, Coarse Deferred Slots & Dynamic `curriculum.data.mts`
- **Exclusive File Ownership**:
  - `site/docs/.vitepress/theme/charts/index.ts`
  - `site/docs/.vitepress/theme/charts/page.ts`
  - `site/docs/.vitepress/theme/charts/modal.ts`
  - `site/docs/.vitepress/plugins/lectureThemePlugin.mts`
  - `site/docs/.vitepress/theme/slots/contract.ts`
  - `site/docs/.vitepress/theme/slots/runtime.ts`
  - `site/docs/.vitepress/theme/slots/index.ts`
  - `site/docs/.vitepress/theme/curriculum/loader.ts`
  - `site/docs/.vitepress/theme/curriculum/canvasLoader.ts`
  - `site/tests/unit/slots-contract.test.ts`
- **Design Specification**:
  1. **Charts Modal, `DOMPurify` & PhotoSwipe Deferral (`~-54 KB` from `theme.*.js`, `-60.5 KB` cold `/mea/L01` JS, `-8.2 KB` global CSS)**:
     - Keep `chartsFeature` (`id: 'charts'`) and `registerDebugPanel('charts', ...)` synchronous so `lifecycle.spec.ts:91` (`mounted.includes('charts')`) and `charts-lifecycle.spec.ts:130` remain 100% satisfied.
     - Remove static `charts/modal.ts` import from `charts/index.ts:20` and `charts/page.ts:20`: dynamically `import('./modal')` only when opening the modal (or on `pointerenter`/`focusin` of `.chart-enlarge`), removing `preloadViewer()` from `page.ts:382`. Track a lightweight module-level `closeActiveModalHook` so page leave needs zero modal import when no modal was opened.
     - Inside `charts/modal.ts:13,88,580`, dynamically `await import('dompurify')` inside `sanitizeSvgMarkup()` (vector SVG slides only) and load `photoswipe/dist/photoswipe.css?url` via `<link rel="stylesheet" data-lec-css="photoswipe">` on first viewer load (removing all `75` `.pswp` rules from global `style.*.css`).
  2. **Coarse Domain Splitting of Non-SSR Slots & Non-Default Theme Fonts (`~-28 KB` `theme.*.js`, `-218.7 KB` CSS on `reader`-default sites)**:
     - Partition `SLOT_NAMES` (`slots/contract.ts`) into `SSR_STATIC_SLOTS` (`SidebarStatus`, `GroupCard`, `GroupMap`, `LectureTitleBlock`, `NavCourseMenu`, plus the 6 `Atlas*` slots `AtlasCenter`/`AtlasCategory`/`AtlasGroup`/`AtlasPhase`/`AtlasLecture`/`AtlasLink` — all 11 rendered in initial SSR HTML) and `DEFERRED_SLOTS` (`CanvasGroup`, `CanvasNode`, `CanvasEdge`, `CanvasBackdrop`, `FigureFrame`, `QuizHeader`, `SearchPanel` — 7 client-only/interactive slots loaded on demand). Keeping `Atlas*` in `SSR_STATIC_SLOTS` prevents `AtlasMap.vue` SSR/hydration mismatch on `/` and avoids extra cold-load requests (`<= 12` JS reqs). Note: `SearchHost.vue` keeps its outer dialog backdrop & preloads `SearchPanel` on search-button `pointerenter`/`focus` so `Ctrl+K` immediate `expect(input).toBeFocused()` (`tests/e2e/search.spec.ts:32`) passes without a frame delay.
     - Update `lectureThemePlugin.mts:335` so `virtual:lecture-theme` statically imports `@fontsource` CSS **only** for `result.defaultTheme` (preserving `datasheet` first-paint fonts & `visual-v2.spec.ts` snapshots on `.e2e-demo/dist`!), while emitting `?url` stylesheet loaders for non-default themes awaited inside `slotRuntime.whenSettled()` + `document.fonts.ready` on live theme switch. Update `tests/unit/slots-contract.test.ts:332-356` to assert exact `SSR_STATIC_SLOTS.length` static imports and async loaders for `DEFERRED_SLOTS`.
  3. **Fix `curriculum/loader.ts:62` & Wire `curriculum` / `canvas` Reclamation**:
     - Replace `import { data as inlineData } from './curriculum.data.mts'` (`curriculum/loader.ts:62`) with dynamic `inline: () => import('./curriculum.data.mts').then((m) => m.data)`, matching `curriculum.data.mts:7-9` and `canvasLoader.ts:53`.
     - Register `curriculum` (`maxEntries: 2`, keyed by `${accessEpoch}::${locale}`) and `canvas` (`maxEntries: 1`, `60s` off-home TTL + instant `onAccessChange` clear) with `core/reclamation.ts`.

---

### P2 — Build-Time Heap Reduction, Server Tool Cache Bounds & Inline `siteData` Non-Regression (`W5`)

#### Work Package `W5` (`P2`): Build-Scan Deduplication, Streamed `tools/lectures.json` & Server Cache Guard
- **Exclusive File Ownership**:
  - `site/docs/.vitepress/config.mts`
  - `site/docs/.vitepress/config.v2.mts`
  - `site/docs/.vitepress/concepts/toolFiles.mts`
  - `site/docs/.vitepress/plugins/conceptsPlugin.mts`
  - `server/src/tools/loader.ts`
- **Design Specification**:
  1. **Deduplicate Build-Time Lecture Scans & Release `raw` Strings**: In `config.mts:109-155,566-595`, reuse a single build-time lecture metadata index across `config.mts`, `writeConceptDistAssets`, and `writeConceptToolsDist`, and avoid capturing `initialLecturesScan` (which holds `raw: string` for all 400+ lectures) inside the long-lived `conceptGraphFor` closure (`config.mts:148-154`) once `conceptGraphAtConfig` is built. Update `config.mts:528` `optimizeDeps.include` from `'shiki'` to `['shiki/core', 'shiki/engine/javascript']`.
  2. **Streamed Per-Tier `writeToolFiles` (`concepts/toolFiles.mts:171-180`)**: Write each tier's `concepts.json` and `lectures.json` (`19–25+ MiB` on full corpora) sequentially to disk without retaining all tiers' serialized JSON strings simultaneously in a `Map<string, string>` during `buildEnd` (preserving `buildToolFiles()` export for unit test `tests/unit/concepts-graph.test.ts:419-532`).
  3. **Bounded `ToolDataStore.lecturesCache` (`server/src/tools/loader.ts:176,220-235`)**: Add bounded LRU (`maxEntries: 2` tiers) + `idleTtlMs` (`10 min`) eviction on `ToolDataStore.lecturesCache` so multi-tier `25+ MiB` `lectures.json` trees are released when idle in small Node containers.
  4. **HTML `__VP_SITE_DATA__` Non-Regression Policy**: Keep `themeConfig.groups` structure compatible with SSR `HomeBody`, `GroupIndex`, `NavCourseMenuHost`, and `access/siteData.ts` (`splitSiteData`/`mergeSiteData` inverse invariant), enforcing a hard non-regression ceiling (`__VP_SITE_DATA__ <= 18,643 B` on `.e2e-demo/dist`).

---

## 5. Staff Dissent & Challenge Resolution Matrix

Every upward challenge raised by `arch-staff-memory` (`#63`), `qa-staff-baseline` (`#64`), and `arch-staff-bundle` (`#65`) was adjudicated against primary source lines and E2E/unit suites:

| ID | Challenge Summary & Source | Verdict | Architectural Resolution & Primary Evidence |
|---|---|---|---|
| **C1** | Naive lazy loading of SSR-rendered components (`ConceptHeaderBar`, `HomeBody`, `GroupIndex`, `SidebarStatus`, `LectureTitleBlock`, `katex.min.css`) causes Vue hydration mismatches or premature `data-hydrated="1"` (`#63` §3a, `#65` §2a) | **ADOPTED** | `SSR_STATIC_SLOTS` and `katex/dist/katex.min.css` (`theme/index.ts:7`) stay synchronous; `ConceptHeaderBar`/`ConceptRelatedFooter` are route-gated synchronously in `Layout()` and register with `beginBodyHydration()`/`endBodyHydration()` (`core/bodyHydration.ts:13-54`); `ReclamationManager` runs strictly post-hydration (`initialHydrationPassed === true`). |
| **C2** | Unkeyed caches (`charts/sidecar.ts:59` ignoring `prefix()`, `reading/concepts.ts:38` `hoverCache`) leak restricted P3b tier data across auth changes, while careless chunking leaks restricted titles outside `/_access/<tier>/` (`#63` §3b, `#65` §2b) | **ADOPTED** | `sidecar.ts` keys by `${prefix}::${lecture}`; `ReclamationManager.onAccessChange` synchronously sweeps `sidecar`, `curriculum`, `canvas`, and `concepts.hover` on `accessVersion()` bump; `search/engine.ts` preserves `tierEpoch` (`search-index.test.ts:967`); `curriculum/loader.ts:62` switches to dynamic `import('./curriculum.data.mts')`; verified by `check_access_dist.mjs` & `test:e2e:access`. |
| **C3** | `0ms` eviction of `sectionsByShard` on `closeSearch()` or async waterfall on `SearchPanel` breaks `<= 100ms` search (`search.spec.ts:44`) and immediate `Ctrl+K` input focus (`search.spec.ts:32`) (`#63` §3c, `#65` §2c) | **ADOPTED** | `titleDocs` (`<= 1 MiB`) stays pinned per `(locale, accessVersion)`; active-locale `sectionsByShard` uses a `120s` grace TTL + `4 MiB` byte cap while `closeSearch()` aborts only *in-flight* `pumpShards`; per-keystroke `combinedLower` string allocations (`engine.ts:981`) are eliminated; `SearchHost` preloads `SearchPanel` on button hover/idle or keeps the input focus shell synchronous. |
| **C4** | Offscreen active-page chart disposal collapses `.chart-body` height (`<= 2px` concept scroll return in `concepts.spec.ts:534`) and breaks `charts-lifecycle.spec.ts:103` (`live.echarts === echartsFigs`) (`#63` §3d,f) | **ADOPTED** | Offscreen chart disposal on the *currently mounted* lecture page is **explicitly rejected/excluded**. Page-leave `ChartRegistry.close()` already disposes 100% of live ECharts/frame instances; reclamation targets cross-page `sidecarCache`, `modal.ts` lazy loading, and `photoswipe` preload deferral. No `unload` listener is added (preserving BFCache). |
| **C5** | Splitting all 18 slots + every UI button into micro-chunks creates 15–25 request waterfalls; clearing ESM dynamic-import promises (`echartsPromise`, `wavedromPromise`) cannot unload V8 modules and corrupts `window.WaveSkin` (`#63` §3e, `#65` §2e) | **ADOPTED** | ESM renderer promises remain cached once loaded; reclamation only evicts data/DOM/LRU pools. Non-SSR slots use coarse domain grouping (`map` slots vs `interactive` chrome) and route-leave caches use `60s–300s` grace TTLs to prevent back-nav thrashing. |
| **C6** | VitePress 1.6.4 `cssCodeSplit: false` (`chunk-D3CUZ4fa.js:45284`), `defaultTheme: 'datasheet'` (`e2e/site.config.ts:13`), `slots-contract.test.ts:342`, `i18n-dict.test.ts:18`, and `lifecycle.spec.ts:108` (`__LISTENER_COUNT__`) will fail naive splits (`#63` §3f, `#64`, `#65` §2d,f) | **BOUNDED & ADOPTED** | `dashboard.css` & `photoswipe.css` bypass `cssCodeSplit: false` via `?url` `<link rel="stylesheet">`; `datasheet` default fonts stay synchronous on `datasheet`-default builds (`visual-v2.spec.ts` safe) while non-default theme fonts load via `?url` + `document.fonts.ready`; `async enhanceApp` loads non-root `en` before `app.mount`; `ReclamationManager` installs 1 `visibilitychange` listener in `installApp`; `slots-contract.test.ts` & `i18n-dict.test.ts` co-evolve cleanly. |
| **C7** | Raw ms timings & unnormalized heap deltas are noisy across OS/JIT/GC, and `sessions.get.json` fixture hides empty-DB vs populated-DB divergence (`#64` Dissent) | **ADOPTED** | Phase 2 CI acceptance gates rely strictly on **deterministic** byte/chunk budgets (`check_perf_dist.mjs`), deterministic Playwright request counts under **both** populated and `[]` session mocks, and deterministic `__LECTURE_DEBUG__.panel('memory')` `entries`/`evictions`/`accessEpoch` counters. |

---

## 6. Aligned Pre-Registered Phase 2 Acceptance Gates & Invariants Checklist

Aligned 1:1 with `@perf-qa-head` (`Stage-ID: Phase1-Design`, `docs-dev/PERF_BASELINE_REPORT.md`):

### 6.1 Deterministic Static Dist Gates (`site/.e2e-demo/dist`, gzip level 9)
- **G1 (`theme.*.js` Global Entry)**: `<= 420,000 B` raw (down `>= 40.9%` from `710,728 B`) AND `<= 145,000 B` gz9 (down `>= 37.3%` from `231,178 B`); stretch target `<= 360,000 B` raw / `<= 125,000 B` gz9.
- **G2 (Shiki Core & Total JS Chunks)**: `0` unused Shiki grammar chunks (`emacs-lisp`, `wolfram`, `objective-cpp`, `angular-ts` absent), `0` `wasm.*.js` Oniguruma chunk, JS chunk count `<= 200` (from `371`), total dist JS raw `<= 9,500,000 B` (from `16,233,797 B`).
- **G3 (Module Split Invariants)**: `curriculum/loader.ts` uses dynamic `import('./curriculum.data.mts')` (never in `theme.*.js`); `canvas.data` & `seed.data` remain separate async chunks; `dashboard.zh-CN` / `dashboard.en` (`111,936 B`) and non-root `en` core (`44,992 B`) absent from `theme.*.js`; zero `DOMPurify`, `MarkdownRenderer`, `shiki`, `katex` JS, `echartsDeps`, `mermaid.core`, `wavedrom`, or `photoswipe` in HTML `<link rel="modulepreload">`.
- **G4 (Global CSS `style.*.css`)**: On `.e2e-demo/dist` (`defaultTheme: 'datasheet'`), `style.*.css <= 635,000 B` raw (from `685,615 B`) AND `<= 156,000 B` gz9 (from `166,055 B`), with **`0` `.db-` Dashboard rules and `0` `.pswp` PhotoSwipe rules** in `style.*.css` (and `<= 420,000 B` raw on `defaultTheme: 'reader'` builds).
- **G5 (HTML `__VP_SITE_DATA__` Non-Regression)**: `<= 18,643 B` on `.e2e-demo/dist` (zero growth).

### 6.2 Deterministic Cold-Load & Reclamation Runtime Gates
- **R1 (Zero Closed-State Leaks under BOTH Populated & `[]` AI Session Mocks)**: Fresh `/`, `/mea/`, `/mea/L01` with AI Sidebar closed -> **`0`** `/api/db/sessions` & `/api/db/messages` requests, **`0`** `MarkdownRenderer`/`shiki`/`katex`/`marked`/`wasm` JS requests, and **`0`** `photoswipe` JS requests on `/mea/L01` prior to modal open/hover.
- **R2 (Cold Decoded JS Caps)**: Fresh `/` decoded JS `<= 650,000 B` (`>= 81.9%` cut from `3,598,878 B`) & JS requests `<= 12` (from `30`); fresh `/mea/L01` decoded JS `<= 1,450,000 B` (`>= 66.6%` cut from `4,339,680 B`).
- **M1–M3 (Deterministic Reclamation & Observability)**: `__LECTURE_DEBUG__.panel('memory')` exposes all `7` pools + `trim` / `evictPool` actions; `closeSearch()` aborts in-flight `pumpShards` (`0` post-close completions); `charts.sidecar` keys by `${prefix}::${lecture}` (`maxEntries: 12`); `neonRepository.memoryFallback` size stays `0` when `localStorage` succeeds; `trim('idle')` and `accessVersion` change produce deterministic `evictions > 0` across unit and E2E tests; `lifecycle.spec.ts` `__LISTENER_COUNT__` delta remains `0` across 10 SPA laps (and 12-checkpoint SPA loop total listener delta `<= +15`, down from `+26`).

### 6.3 Mandatory Non-Regression Invariants Checklist
- [ ] **SSR Hydration & `data-hydrated="1"`**: Zero Vue hydration mismatch warnings on `/`, `/en/`, `/mea/`, `/mea/L01`, `/concepts/*`; `document.documentElement.dataset.hydrated === '1'` settles only after `waitForBodyHydration()` and `slotRuntime.whenSettled()`.
- [ ] **First-Paint Head Scripts**: Inline `<script id="lecture-theme-prefs">`, `<script id="lecture-home-map">`, and `reading-mode` `<head>` scripts execute synchronously before first paint with zero theme/mode flash and zero navbar button CLS.
- [ ] **P3b Access-Tier Isolation (`_access/<tier>/`)**: `npm run check:access:dist` and `npm run test:e2e:access` pass (`0` restricted title/snippet leaks into shared chunks; `0` `/_access/` requests on sites without restricted tiers per `no-access-requests.spec.ts`).
- [ ] **Search & Navigation UX**: `Ctrl+K` focuses `.sp-input` immediately; title + body query latency stays `<= 100ms` (`search.spec.ts`); concept round-trip back-navigation restores `window.scrollY` within `<= 2px` (`concepts.spec.ts:534`); `charts-lifecycle.spec.ts` keeps `live.echarts === echartsFigs` across 10 SPA rounds.
- [ ] **Full Quality & Privacy Gates**: `npm run check` (typecheck, legacy typecheck, ESLint, `check:theme`, `check:i18n`, `check:figures`, `check:content`, Vitest), `check:i18n:dist`, `check:search:dist`, `check:access:dist`, `test:e2e:prod` (incl. `@visual` snapshots), `test:e2e:access`, and `node scripts/privacy/scan.mjs` all exit `0`.

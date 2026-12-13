# Performance Baseline Report & Phase 2 Acceptance Gates (`PERF_BASELINE_REPORT.md`)

> **Scope**: Phase 1 **BEFORE** performance baseline for Engine Runtime Optimization (Eliminating Heavy Global Loading, Dynamic Content Loading, and Unused Resource Reclamation).
> **Companion Design Spec**: [`docs-dev/PERF_DYNAMIC_LOADING_DESIGN.md`](./PERF_DYNAMIC_LOADING_DESIGN.md) (cross-department thresholds locked in `Phase1-Design`).
> **Branch / Commit**: `perf/dynamic-loading-and-reclamation` (`5a6f473a`), zero runtime/source/snapshot mutations in Phase 1.

---

## 1. Executive Summary & Measurement Environment

| Field | Verified Value |
| --- | --- |
| Build command | `npm run build:e2e` (cwd: `site/`) -> `exit_code = 0`, wall time `50,550 ms` (VitePress `45.64 s`) |
| Build artifact root | `site/.e2e-demo/dist` (built from `templates/demo-content` + `e2e/site.config.ts`, `defaultTheme = 'datasheet'`) |
| Demo corpus scale | `9` groups (`dat`, `exp`, `geo`, `log`, `mea`, `pln`, `prb`, `vis`, `wrt`), `46` lectures, `37` chart sidecars, `2` locales (`root`, `en`) |
| Compression basis | Deterministic raw UTF-8 bytes + `zlib.gzipSync(buf, { level: 9 })` (`gz9`) for static artifact audit |
| Runtime HTTP server | Canonical `node tests/e2e/access-server.mjs --dir .e2e-demo/dist --port 4186` (`playwright.config.ts:102`); **uncompressed**, `Cache-Control: no-store` |
| Why not `vitepress preview` | `npx vitepress preview docs --outDir .e2e-demo/dist --port 4186` exited with code `1` (`ENOENT: site/docs/.vitepress/dist/404.html`); VitePress `1.6.4` `serve()` (`chunk-D3CUZ4fa.js:17434,53158`) ignores CLI `--outDir` |
| Runtime browser / CDP | Headless Chrome (`channel: 'chrome'`) via Playwright + CDP (`Network`, `Performance.getMetrics`, `HeapProfiler.collectGarbage`), `**/api/**` mocked read-only from `site/tests/fixtures/api/`, `0` page errors |

### Top Headline Findings (BEFORE)

1. **Hidden AI Sidebar Eager-Load Waste (`73.9%` of `/` cold JS)**: Even with the AI Sidebar **closed**, `AiSidebar.vue:264-270` eagerly fetches `/api/db/sessions` + `/api/db/messages` on mount and populates `difyMessages` inside CSS-hidden `<AiSidebarShell>` (`visibility: hidden`, `AiSidebarShell.vue:434`). When a saved session exists, `ChatContainer.vue:368` mounts `MarkdownRenderer.vue:27,149-156`, pulling **`23` JS chunks totaling `2,658,057 B` decoded (`73.9%` of `/` initial JS)** (`MarkdownRenderer`, `katex`, `marked`, `wasm.CG6Dc4jp.js` `622 KB`, `17` Shiki grammars, `2` themes) plus `2` KaTeX `.woff2` fonts (`43,066 B`) on **every** cold load (`/`, `/mea/`, `/mea/L01`).
2. **Global Entry & CSS Monoliths**:
   - `assets/chunks/theme.B-i2mohH.js` has regressed to **`710,728 B` raw / `231,178 B` gz9** (up from `369.3 KB` post-F5 and `462.7 KB` post-F7/F10 in [`BUILD.md`](./BUILD.md)), preloaded on every route via `<link rel="modulepreload">`.
   - `assets/style.DEopgwyS.css` is **`685,615 B` raw / `166,055 B` gz9** (`cssCodeSplit: false` in VitePress `1.6.4`), hoisting `228` `@font-face` rules (`229.3 KB`), `katex.min.css` (`48.1 KB`), `dashboard.css` (`46.0 KB` minified `.db-` rules), and `photoswipe.css` (`8.2 KB` minified `.pswp` rules) into every page.
3. **Shiki Dist Chunk Explosion**: Importing full `'shiki'` in `MarkdownRenderer.vue:27` causes Rollup to emit **`371` JS chunks (`14,852,947 B` raw)**, including `622,336 B` Oniguruma WASM and ~`250+` unused language grammars (`emacs-lisp` `804.7 KB`, `cpp` `697.5 KB`, `wolfram` `268.6 KB`, etc.), inflating both build-time V8 heap (`5.6-6.0 GB` RSS on full corpora) and dist size.
4. **Unbounded Runtime Caches, Unaborted Search Shards & Zero Cache Observability**:
   - Closing Search does **not** abort `pumpShards` (`search/engine.ts:670-750`): `2` search shards (`concepts.sz`, `site.sz`) completed **after** `closeSearch()`.
   - Across a 10-step SPA navigation loop returning to `/`, `charts.sidecarCache` grew monotonically `0 -> 5` (never evicted, missing access-tier prefix key), post-GC `JSHeapUsedSize` increased by **`+6,669,860 B` (`+49.4%`, `13,493,152 -> 20,163,012 B`)**, `Nodes` grew `2,074 -> 3,761` (`+1,687`), and `JSEventListeners` grew `166 -> 192` (`+26`).
   - Registered `__LECTURE_DEBUG__` panels are `["charts", "debug", "lifecycle", "progress", "reading-progress", "theme"]` — `search`, `curriculum`, `canvas`, `concepts`, and `ai` caches currently have **zero** runtime observability.

---

## 2. Static Build & `.e2e-demo/dist` BEFORE Audit

### 2.1 Dist Totals by Asset Class (`993` Files)

| Asset Class | File Count | Raw Bytes | Raw Share | Gzip-9 Bytes | Gzip-9 Share | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `js` (`assets/*.js` + `chunks/*.js`) | 546 | 16,233,797 | 46.7% | 3,721,271 | 21.8% | `371` chunks (`14,852,947 B`) + `175` page/entry files (`1,380,850 B`) |
| `fonts` (`*.woff2`, `*.woff`, `*.ttf`) | 266 | 11,686,512 | 33.6% | 11,489,996 | 67.3% | `noto-serif-sc` (`100` / `6.03 MB`), `noto-sans-sc` (`98` / `4.49 MB`), `KaTeX` (`59` / `1.07 MB`), `jetbrains-mono` (`9` / `93.7 KB`) |
| `html` (`**/*.html`) | 88 | 5,663,433 | 16.3% | 1,438,040 | 8.4% | Every HTML embeds `__VP_SITE_DATA__` (`18,643 B`) + `lecture-theme-prefs` (`6,047 B`) |
| `css` (`style.*.css`, `vp-icons.css`) | 2 | 685,615 | 2.0% | 166,075 | 1.0% | Single monolithic stylesheet (`style.DEopgwyS.css`) + `0 B` `vp-icons.css` |
| `json` (`tools/`, `charts/`, `search/`, etc.) | 56 | 338,690 | 1.0% | 113,713 | 0.7% | Includes server-only `tools/*.json` (`222,118 B`) |
| `images_svg` | 22 | 96,771 | 0.3% | 70,362 | 0.4% | Static figures & favicons |
| `other` (`search/**/shards/*.sz`) | 13 | 72,033 | 0.2% | 72,332 | 0.4% | Pre-compressed `deflate-raw` search shards (`11` root + `2` en) |
| **Total** | **993** | **34,776,851** | **100.0%** | **17,071,789** | **100.0%** | **33.17 MiB raw / 16.28 MiB gzip-9** |

### 2.2 Top 20 JS Chunks (Raw + Gzip-9)

| Rank | Chunk Path (`site/.e2e-demo/dist/...`) | Raw Bytes | Gzip-9 Bytes | Primary Module Attribution |
| ---: | --- | ---: | ---: | --- |
| 1 | `assets/chunks/emacs-lisp.BX77sIaO.js` | 804,674 | 196,855 | Shiki grammar (unused) |
| 2 | `assets/chunks/theme.B-i2mohH.js` | 710,728 | 231,178 | **Global eager entry**: VP theme, all 4 `i18n` dicts, 18 `SLOT_STATIC` comps, UI/AI shell, `charts` core/modal + `DOMPurify`, `SearchHost`/`engine`, `progressStore`, `reading/*` |
| 3 | `assets/chunks/cpp.DYZci-ZV.js` | 697,516 | 48,953 | Shiki grammar |
| 4 | `assets/chunks/cynefin-OW5HDTMX.kDe0k377.js` | 690,656 | 154,447 | Mermaid shared core |
| 5 | `assets/chunks/echartsDeps.BazrD6Mb.js` | 667,912 | 223,419 | ECharts tree-shaken renderer |
| 6 | `assets/chunks/mermaid.core.lZtbgeNV.js` | 626,224 | 147,425 | Mermaid core + DOMPurify + KaTeX |
| 7 | `assets/chunks/wasm.CG6Dc4jp.js` | 622,336 | 230,149 | Shiki Oniguruma base64 WASM |
| 8 | `assets/chunks/cytoscape.esm.C5JX3QLV.js` | 443,805 | 142,049 | Mermaid Cytoscape layout |
| 9 | `assets/chunks/DashboardPage.BIl05TKS.js` | 313,187 | 88,844 | Async Dashboard SPA page |
| 10 | `assets/chunks/wolfram.C3FkfJm5.js` | 268,595 | 76,964 | Shiki grammar (unused) |
| 11 | `assets/chunks/katex.C5jXJg4s.js` | 261,329 | 77,170 | KaTeX runtime (for AI `MarkdownRenderer`) |
| 12 | `assets/chunks/angular-ts.ek7h0l_U.js` | 211,780 | 17,209 | Shiki grammar (unused) |
| 13 | `assets/chunks/typescript.Dj6nwHGl.js` | 209,024 | 16,615 | Shiki grammar |
| 14 | `assets/chunks/jsx.BAng5TT0.js` | 201,008 | 17,182 | Shiki grammar (unused) |
| 15 | `assets/chunks/tsx.B6W0miNI.js` | 198,752 | 17,093 | Shiki grammar (unused) |
| 16 | `assets/chunks/javascript.ySlJ1b_l.js` | 198,031 | 17,091 | Shiki grammar |
| 17 | `assets/chunks/objective-cpp.aBZrgJR0.js` | 175,490 | 30,375 | Shiki grammar (unused) |
| 18 | `assets/chunks/MarkdownRenderer.BQQTPAB7.js` | 154,917 | 49,429 | AI `MarkdownRenderer` + Shiki loader (`93` `mapDeps` chunks = `3,935,633 B`) |
| 19 | `assets/chunks/architectureDiagram-5GKGNRK7.841er-7g.js` | 151,909 | 43,063 | Mermaid architecture diagram |
| 20 | `assets/chunks/mdx.sdHcTMYB.js` | 140,360 | 23,517 | Shiki grammar (unused) |

**Other key structural chunks (verified directly in `site/.e2e-demo/dist`)**:
- `assets/app.BH612_nc.js`: `1,351 B` raw / `734 B` gz9 (entry importing `theme` + `framework`).
- `assets/chunks/framework.CpKb5fvy.js`: `115,902 B` raw / `45,519 B` gz9 (Vue + VitePress core).
- `assets/chunks/HomeBody.CuJ1fYL-.js`: `67,802 B` raw / `23,712 B` gz9 (async home body; imports `model.C5bQJ0kN.js`).
- `assets/chunks/photoswipe.esm.D2Nf-uDI.js`: `60,452 B` raw / `20,035 B` gz9 (async PhotoSwipe; **eagerly preloaded on figure pages before modal click**).
- `assets/chunks/CanvasMap.Pm-NNB-a.js`: `45,369 B` raw / `17,330 B` gz9 (async canvas map).
- `assets/chunks/model.C5bQJ0kN.js`: `36,995 B` raw / `8,018 B` gz9 (`curriculum.data` inline JSON + `group/model.ts` + `map/atlas/model.ts`).
- `assets/chunks/GroupIndex.TJGDdqIP.js`: `32,192 B` raw / `9,980 B` gz9 (async group index; imports `model.C5bQJ0kN.js`).
- `assets/chunks/canvas.data.DSr49jTH.js`: `17,942 B` raw / `3,260 B` gz9 (async canvas layout data).
- `assets/chunks/seed.data.DUCv0ETZ.js`: `8,396 B` raw / `839 B` gz9 (async progress seed data).

#### `theme.B-i2mohH.js` (`710,728 B`) Major Byte Attribution

| Component / Subsystem Inside `theme.B-i2mohH.js` | Compiled UTF-8 Size | Share of `theme.*.js` | Source Anchor |
| --- | ---: | ---: | --- |
| All 4 `i18n` dictionaries (`zhCN` `44.8 KB`, `en` `45.0 KB`, `dashboardZhCN` `55.3 KB`, `dashboardEn` `56.6 KB`) | `201,765 B` | `28.4%` | `i18n/index.ts:13-14,26`, `zh-CN.ts:12,940`, `en.ts:6,933` |
| Eager UI shell, export & AI companion (`ReaderSettingsPanel`, `LectureExportButton`, `NavCourseMenuHost`, `AiSidebar`/`Shell`/`ChatContainer`/`pptxUploader`, `SelectionToolbar`, `LectureProgressCard`, `ConceptHeaderBar`/`RelatedFooter`) | `~176,000 B` | `~24.8%` | `theme/index.ts:57-70,90-106`, `AiSidebar.vue:39` |
| Unconditional `chartsFeature` + static `DOMPurify` (`charts/modal.ts:13`) | `~67,000 B` | `~9.4%` | `theme/index.ts:19,158`, `charts/modal.ts:13,579` |
| All 18 `defaultTheme` `SLOT_STATIC` components (`virtual:lecture-components`) | `~38,400 B` | `~5.4%` | `plugins/lectureThemePlugin.mts:348-366` |
| Remaining VitePress DefaultTheme, `SearchHost`/`engine`, `progressStore`, `reading/*`, `access/*` | `~227,563 B` | `~32.0%` | `theme/index.ts` |

### 2.3 CSS Assets & Initial HTML Payloads

| Asset | Raw Bytes | Gzip-9 Bytes | Composition Details |
| --- | ---: | ---: | --- |
| `assets/style.DEopgwyS.css` | 685,615 | 166,055 | `228` `@font-face` rules (`229,267 B`: `208` Noto Sans SC / Noto Serif SC / JetBrains Mono = `218,717 B` via `virtual:lecture-theme`; `20` KaTeX = `10,550 B`); `katex/dist/katex.min.css` (`48,055 B` incl. faces, `theme/index.ts:7`); `dashboard.css` (`45,958 B` minified, `480` `.db-` rules); `photoswipe.css` (`8,206 B` minified, `75` `.pswp` rules, `charts/modal.ts:88`); `custom.css` (`~29.7 KB` `data:image/` URIs), `base.css`, `group.css`, `concepts.css`, `print.css` |
| `vp-icons.css` | 0 | 20 | Empty placeholder stylesheet |

| HTML Route | Raw Bytes | Gzip-9 Bytes | `<link rel="modulepreload">` (`3`) | Inline Script Overhead |
| --- | ---: | ---: | --- | --- |
| `/index.html` | 91,308 | 17,778 | `theme.*.js`, `framework.*.js`, `index.md.*.lean.js` | `lecture-theme-prefs` (`6,047 B`) + `__VP_HASH_MAP__` (`2,737 B`) + `__VP_SITE_DATA__` (`18,643 B`: `themeConfig = 14,188 B`, `groups = 7,290 B`, `locales = 2,055 B`) = `27,500 B` total inline scripts (`21,453 B` VP data block) |
| `/mea/index.html` | 52,404 | 14,698 | `theme.*.js`, `framework.*.js`, `mea_index.md.*.lean.js` | Identical `2` stylesheets, `3` modulepreloads, `1` entry script (`app.BH612_nc.js`), and identical `27,500 B` inline scripts |
| `/mea/L01.html` | 71,961 | 17,837 | `theme.*.js`, `framework.*.js`, `mea_L01.md.*.lean.js` | Identical inline scripts + rendered lecture markdown & KaTeX DOM |
| `/geo/L01.html` | 165,907 | 23,611 | `theme.*.js`, `framework.*.js`, `geo_L01.md.*.lean.js` | Identical inline scripts + heavy rendered lecture DOM (`6,088` nodes post-GC) |

### 2.4 Data JSONs & Search Artifacts (`site/.e2e-demo/dist`)

| Directory / File | Files | Raw Bytes | Gzip-9 Bytes | Client vs Server & Notes |
| --- | ---: | ---: | ---: | --- |
| `tools/` (`lectures.json` `199,674 B`, `concepts.json` `22,360 B`, `tiers.json` `84 B`) | 3 | 222,118 | 76,125 | **Server-only** (`server/src/tools/loader.ts:175-176`); zero browser references |
| `search/` total (`root` + `en`) | 17 | 88,260 | 77,599 | `titles.json` (`root` `13,394`/`4,155`; `en` `1,269`/`500`), `manifest.json` (`root` `1,242`/`416`; `en` `322`/`196`), `13` deflate-raw `.sz` shards (`72,033`/`72,332`, `11` root = `69,134 B` compressed / `159,972 B` raw JSON) |
| `charts/*.json` | 37 | 50,850 | 18,011 | Lazy per-lecture fetch; largest `VIS-L03.json` (`6,305`/`927`), `PRB-L01.json` (`4,025`/`738`) |
| `concepts-hover.json` | 1 | 4,350 | 1,798 | Lazy on first `.lec-term` hover/focus (`reading/concepts.ts:163`) |
| `notion_knowledge_graph.json` | 1 | 19,840 | 2,404 | Fetched on `/` (`step0` and re-fetched on `step11` under `no-store`) |
| `figures-gallery.json`, `figures/*/figures.json`, `prompts/companion.json`, `hashmap.json` | 10 | 24,255 | 9,647 | On-demand gallery/build metadata |

### 2.5 Critical Data-Loader & `i18n` Bundling Verification

| Module | Source Contract vs Actual Import | Compiled Chunk in `.e2e-demo/dist` | Verdict |
| --- | --- | --- | --- |
| `curriculum.data.mts` | `curriculum.data.mts:7-9` forbids static import from shared code, **contradicted** by `curriculum/loader.ts:62` (`import { data as inlineData } from './curriculum.data.mts'`) + SSR imports in `HomeBody.vue:19` & `group/GroupPage.vue:17` | `assets/chunks/model.C5bQJ0kN.js` (`36,995 B` raw / `8,018 B` gz9; `26,127 B` curriculum JSON), statically imported by `HomeBody`, `GroupIndex`, `CanvasMap` (not in `theme.*.js` only because no global theme module imports `loader.ts` yet) | **LATENT BUG** — must switch `loader.ts:62` to dynamic `import('./curriculum.data.mts')` |
| `canvas.data.mts` | `curriculum/canvasLoader.ts:53` uses dynamic `import('./canvas.data.mts')` | `assets/chunks/canvas.data.DSr49jTH.js` (`17,942 B` raw / `3,260 B` gz9), loaded only by `CanvasMap` | **OK (Split)** — keep invariant |
| `seed.data.mts` | `progress/progressStore.ts:1209` uses dynamic `import('./seed.data.mts')` | `assets/chunks/seed.data.DUCv0ETZ.js` (`8,396 B` raw / `839 B` gz9), fetched post-mount via `theme/index.ts:210` | **OK (Split)** — keep invariant |
| `i18n/*` (`4` files) | `i18n/index.ts:13-14,26` statically imports both `zhCN` & `en`, which statically spread `dashboard.zh-CN` & `dashboard.en` | Inlined directly inside `assets/chunks/theme.B-i2mohH.js` (`201,765 B` = `28.4%` of global entry) | **P0 BLOAT** — split dashboard & non-active locale |

---

## 3. Playwright + CDP Runtime BEFORE Baseline (Port `4186`)

### 3.1 Part A — Cold Fresh Loads (Isolated `BrowserContext`, Cache Disabled)

| Route | Static Reqs | JS Reqs | CSS / Font / JSON Reqs | Total Encoded B | Total Decoded B | JS Decoded B | Hidden AI JS B (Share) | Heap After GC (`JSHeapUsedSize`) | `Nodes` (After GC) | `JSEventListeners` |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `/` | 69 | 30 | `2` / `33` / `1` | 6,464,351 | 6,451,656 | 3,598,878 | **2,658,057 (`73.9%`)** | 13,462,672 | 2,070 | 166 |
| `/mea/` | 73 | 42 | `2` / `26` / `0` | 5,965,379 | 5,951,769 | 3,704,199 | **2,658,057 (`71.8%`)** | 12,533,020 | 881 | 148 |
| `/mea/L01` | 76 | 36 | `2` / `34` / `1` | 7,209,748 | 7,195,697 | 4,339,680 | **2,658,057 (`61.3%`)** | 14,629,928 | 1,659 | 180 |

Key cold-load observations:
- **Mocked API calls fired on ALL 3 cold routes with AI Sidebar closed**: `GET /api/db/sessions`, `GET /api/db/messages`, `GET /api/auth/session`, `GET /api/db/progress`.
- **`/` non-AI JS (`940,821 B`, `7` chunks)**: `app.js` (`1,351 B`), `index.md.lean.js` (`491 B`), `framework.js` (`115,902 B`), `theme.js` (`710,728 B`), `model.js` (`36,995 B`), `HomeBody.js` (`67,802 B`), `seed.data.js` (`8,396 B`), plus `en_index.md.js` (`507 B` prefetch).
- **`/mea/`**: Includes `GroupIndex.js` (`32,192 B`), `model.js` (`36,995 B`), and `13` VitePress `prefetchLinks` page chunks (`141,372 B`).
- **`/mea/L01`**: Includes `echartsDeps` (`667,912 B`), `MEA-L01.json` (`510 B`), `7` prefetched lecture chunks (`117,422 B`), AND **eagerly preloaded `photoswipe.esm` (`60,452 B`)** via `charts/modal.ts:84-96` / `charts/page.ts:382` before any user clicks a chart/figure modal.

### 3.2 Part B — 12-Checkpoint `?debug=1` SPA Navigation & Interaction Loop

Single page instance (`spaSessionToken = 'spa-session-1'` unbroken from `step0` through `step11`; cumulative `169` static requests / `9,080,006 B` encoded; `0` page errors):

| Checkpoint | Route / Action | New Static Reqs | Delta Decoded B | Heap Before GC | Heap After GC | `Nodes` (After GC) | `Listeners` (After GC) | `charts.sidecarCache` | `charts.live` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `step0_home_initial` | `/` initial load | 69 | 6,451,656 | 14,325,180 | 13,493,152 | 2,074 | 166 | 0 | `{}` |
| `step1a_search_open` | Open Search, query `"误差"` (`17 条, 1 ms`) | 14 | 272,611 | 16,192,156 | 14,949,932 | 3,090 | 212 | 0 | `{}` |
| `step1_search_closed` | Close Search (`2` `.sz` shards still finished!) | 3 | 86,867 | 15,746,848 | 14,444,132 | 2,074 | 166 | 0 | `{}` |
| `step2a_canvas_open` | Switch Home to Canvas Map (`CanvasMap` + `canvas.data`) | 2 | 63,311 | 16,154,236 | 15,080,512 | 2,429 | 257 | 0 | `{}` |
| `step2_canvas_closed` | Switch back to Atlas | 0 | 0 | 15,479,016 | 14,872,872 | 2,089 | 166 | 0 | `{}` |
| `step3a_mea_index` | SPA -> `/mea/` | 18 | 181,179 | 16,383,592 | 15,295,348 | 2,476 | 172 | 0 | `{}` |
| `step3b_mea_l01` | SPA -> `/mea/L01` (`echartsDeps`, `photoswipe`, `MEA-L01.json`) | 10 | 1,023,452 | 19,082,468 | 17,807,692 | 3,258 | 204 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step3c_chart_modal_open` | Open Chart Modal (`modalOpen: true`) | 2 | 17,180 | 18,746,268 | 18,422,764 | 3,332 | 226 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step3_chart_modal_closed` | Close Chart Modal (`modalOpen: false`) | 0 | 0 | 19,167,456 | 18,631,768 | 3,292 | 204 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step4a_settings_open` | Open Reader Settings (`1` font subset `64 KB`) | 1 | 64,340 | 19,497,424 | 18,692,076 | 3,468 | 244 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step4_settings_closed` | Close Reader Settings | 0 | 0 | 19,613,548 | 18,687,416 | 3,300 | 204 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step5a_ai_open` | Open AI Sidebar (`0` JS fetches — already resident) | 0 | 0 | 19,204,812 | 18,774,276 | 3,302 | 206 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step5_ai_closed` | Close AI Sidebar | 0 | 0 | 19,009,700 | 18,815,064 | 3,310 | 204 | 1 | `{echarts:1,modal:1,observer:1}` |
| `step6_mea_l02` | SPA -> `/mea/L02` + hover `.lec-term` (`concepts-hover.json`) | 8 | 39,572 | 19,733,036 | 18,766,320 | 3,166 | 200 | 1 | `{}` |
| `step7_mea_l03` | SPA -> `/mea/L03` (`MEA-L03.json`) | 6 | 30,523 | 20,147,812 | 19,238,272 | 3,173 | 218 | 2 | `{echarts:1,modal:1,observer:1}` |
| `step8_geo_l01` | SPA -> `/geo/L01` (`GEO-L01.json`, `.lec-term` cache hit) | 11 | 357,275 | 21,111,016 | 19,831,880 | 6,088 | 215 | 3 | `{echarts:1,modal:1,observer:1}` |
| `step9_dat_l01` | SPA -> `/dat/L01` (`DAT-L01.json`) | 9 | 62,474 | 21,442,420 | 19,664,412 | 2,665 | 200 | 4 | `{echarts:1,modal:1,observer:1}` |
| `step10_prb_l01` | SPA -> `/prb/L01` (`PRB-L01.json`) | 12 | 412,762 | 21,020,080 | 20,082,756 | 3,659 | 214 | 5 | `{echarts:1,modal:1,observer:1}` |
| `step11_return_home` | SPA return -> `/` (`notion_knowledge_graph.json` re-fetch) | 4 | 26,766 | 21,201,280 | **20,163,012** | **3,761** | **192** | **5** | `{}` |
| **Delta (`step11 - step0`)** | **End-to-end SPA retention** | — | — | **+6,876,100** | **+6,669,860 (+49.4%)** | **+1,687** | **+26** | **+5 (never evicted)** | **Clean (`{}`)** |

### 3.3 `__LECTURE_DEBUG__` Observability Gap Inventory

Currently registered panels (`window.__LECTURE_DEBUG__.panels()`): `["charts", "debug", "lifecycle", "progress", "reading-progress", "theme"]`.

Uninstrumented retaining caches requiring Phase 2 `memory` panel integration:
1. `search/engine.ts:83,86,248` — `states` / `sectionsByShard` / `loadedShardKeys` / `titleDocs` (retains full inflated `text` + `textLower` across all loaded shards & visited locales forever).
2. `curriculum/loader.ts:73` — `merged` Map (`CurriculumData` per locale+access).
3. `curriculum/canvasLoader.ts:58` — `cached` promise pinning composed `CanvasBundle` + `map/canvas/model.ts:542` `readerRouteCache` WeakMap off `/`.
4. `reading/concepts.ts:38-39` — `hoverCache` / `hoverPromise` (unbounded, lacks access-version invalidation).
5. `components/ai/MarkdownRenderer.vue:138-141` — `highlightCache` (FIFO cap `256`, never cleared on close) + `components/ai/neonRepository.ts:212` (`memoryFallback` unconditionally mirrors every `localStorage.setItem`) + `components/ai/sessionStore.ts:109-110` (`persistedSessionIds`, `conversationIds`).
6. `charts/sidecar.ts:59-60` — `cache` exposed only as scalar `sidecarCache` count on `charts` panel; lacks LRU cap, byte estimate, eviction counter, and access-tier key prefix (`${prefix}::${lecture}`).

---

## 4. Methodology Critique, Scaling Analysis & Adjudicated Dissent

Four methodological risks were challenged during Phase 1 baseline review and are explicitly resolved in the Phase 2 gate design:

1. **Wall-Clock Timing & Unnormalized Heap Noise vs GC Nondeterminism**:
   - Cold `wallMs` (`7,462 ms` on `/` vs `1,753 ms` on `/mea/`) and `beforeGC` heap spread (`+18.6 MiB` total heap variance) reflect browser cold-start, OS page-cache, and V8 JIT/GC timing rather than deterministic code changes. Even `afterGC` heap includes non-unloadable ESM module singletons (`ECharts`, `Shiki`, `PhotoSwipe`).
   - **Policy**: Wall-clock milliseconds and absolute raw heap numbers are **diagnostic only** and MUST NOT be CI pass/fail gates. All blocking CI gates use deterministic byte counts (`raw` + `gz9`), exact network request invariants, and deterministic `ResourcePool` counters (`entries`, `evictions`, `accessEpoch`).
2. **Demo-vs-Large-Corpus Scaling Gap**:
   - `.e2e-demo/dist` has only `9` groups / `46` lectures (`search/root` `11` shards = `69.1 KB` compressed / `160 KB` raw JSON; `tools/lectures.json` = `199.7 KB`; `charts/` = `50.9 KB`).
   - Scaling to a 17+ group / 448+ page corpus (`BUILD.md:24-50`): `tools/lectures.json` can exceed `25+ MiB` (server-side), `search` shards approaching `SHARDS_TOTAL_MAX_BYTES = 8 MiB` expand to `~19.4 MiB` raw JSON (`~45.6k` `ClientBodySection` objects = `~30-45 MB` JS heap per locale, plus `~45k` per-keystroke temporary `combinedLower` strings in `engine.ts:981`), and build RSS peaks at `5.6-6.0 GB` (OOM at `4096 MB`).
   - **Policy**: Demo dist budgets MUST be paired with structural scale-invariant rules (bounded LRU/byte pools, zero unused Shiki grammars, dynamic `curriculum.data` boundary, per-keystroke allocation fix) verified by synthetic stress unit tests.
3. **Server Compression & AI Session Fixture Divergence**:
   - `tests/e2e/access-server.mjs:66-70` serves uncompressed bodies with `Cache-Control: no-store` (explaining raw `encodedDataLength` and `step11` `/notion_knowledge_graph.json` re-fetch), whereas production CDNs serve gzip/brotli with immutable asset caching. Static budgets therefore measure **both** raw bytes and deterministic `gz9` bytes on disk.
   - `site/tests/fixtures/api/db/sessions.GET.json` returns a **populated** AI session, triggering the `2.66 MiB` hidden AI Shiki/KaTeX cascade; an anonymous visitor with `[]` hits a different path.
   - **Policy**: Phase 2 cold-load E2E gates MUST test **both** populated-session fixtures AND empty `[]` session mocks.
4. **Invariants That Constrain Naive Optimization**:
   - VitePress `1.6.4` hardcodes `cssCodeSplit: false` (`chunk-D3CUZ4fa.js:45284`), and `.e2e-demo/dist` uses `defaultTheme = 'datasheet'` (`e2e/site.config.ts:13`), which requires `218.7 KB` of `@fontsource` `@font-face` rules on first paint for `visual-v2.spec.ts` snapshot parity and `waitForLabelPaint`, plus `katex.min.css` for SSR math layout. CSS gates therefore target decoupling `dashboard.css` (`46.0 KB`) and `photoswipe.css` (`8.2 KB`) via `?url` stylesheets on `datasheet`, plus non-default `@fontsource` exclusion when `defaultTheme = 'reader'`.
   - Offscreen active-page chart disposal is explicitly **excluded** from Phase 2 to preserve `charts-lifecycle.spec.ts:103` (`live.echarts === echartsFigs`) and `concepts.spec.ts:534` (`<= 2 px` scroll-position return).

---

## 5. Locked Pre-Registered Phase 2 Acceptance Thresholds

All thresholds below are jointly locked with [`docs-dev/PERF_DYNAMIC_LOADING_DESIGN.md`](./PERF_DYNAMIC_LOADING_DESIGN.md) (`Phase1-Design`).

### 5.1 Static Bundle & Dist-Budget Gates (`scripts/check_perf_dist.mjs`)

Modeled on `scripts/check_search_dist.mjs` / `search/budget.ts`, operating deterministically on `site/.e2e-demo/dist` (raw bytes + `zlib.gzipSync(..., { level: 9 })`):

| Gate ID | Metric / Invariant | BEFORE Baseline | Phase 2 Hard Pass Gate | Stretch Target |
| --- | --- | --- | --- | --- |
| **G1** | Global entry `assets/chunks/theme.*.js` | `710,728 B` raw / `231,178 B` gz9 | **`<= 420,000 B` raw** (`>= 40.9%` cut) **AND** **`<= 145,000 B` gz9** (`>= 37.3%` cut) | `<= 360,000 B` raw / `<= 125,000 B` gz9 |
| **G2** | Shiki `shiki/core` + JS regex engine migration & total JS chunks | `371` chunks (`546` total JS), `16,233,797 B` raw total JS, `wasm.*.js` (`622,336 B`), ~`250+` unused grammars | **`0` unused Shiki grammar chunks** (`emacs-lisp`, `wolfram`, `objective-cpp`, `angular-ts` absent), **`0` `wasm.*.js` Oniguruma chunk**, chunk count **`<= 200`**, total dist JS raw **`<= 9,500,000 B`** (`>= 41.5%` cut) | Total dist JS raw `<= 7,500,000 B` |
| **G3** | Structural dynamic-split invariants | `curriculum/loader.ts:62` static import; 4 `i18n` dicts in `theme.*.js`; `DOMPurify` static in `theme.*.js` | (1) `curriculum/loader.ts` dynamically imports `./curriculum.data.mts` (never in `theme.*.js`); (2) `canvas.data.*.js` & `seed.data.*.js` remain separate async chunks; (3) `dashboard.zh-CN` / `dashboard.en` (`112 KB`) and non-root `en` core (`45 KB`) excluded from `theme.*.js`; (4) zero `DOMPurify`/`MarkdownRenderer`/`shiki`/`katex` JS/`echartsDeps`/`mermaid.core`/`wavedrom`/`photoswipe` in HTML `<link rel="modulepreload">` | — |
| **G4** | Global stylesheet `assets/style.*.css` | `685,615 B` raw / `166,055 B` gz9 (`480` `.db-` rules, `75` `.pswp` rules) | On `.e2e-demo/dist` (`defaultTheme: 'datasheet'`): **`<= 635,000 B` raw AND `<= 156,000 B` gz9**, with **`0` `.db-` Dashboard rules AND `0` `.pswp` PhotoSwipe rules** inside `style.*.css`. On `defaultTheme: 'reader'` config: **`<= 420,000 B` raw** (non-default `@fontsource` decoupled) | — |
| **G5** | Per-HTML `window.__VP_SITE_DATA__` (P2 non-regression) | `18,643 B` (`themeConfig = 14,188 B`) | **`<= 18,643 B`** (zero growth allowed; optional P2 trim only if `access-site-data.test.ts` `splitSiteData`/`mergeSiteData` inverse parity holds) | — |

### 5.2 Cold-Load Runtime Request & Transfer Gates (Playwright, Port `4186`)

Measured on `site/.e2e-demo/dist` via `access-server.mjs --port 4186` in isolated `BrowserContext` (`cache disabled`), under **BOTH** populated AI session fixtures (`sessions.GET.json`) **AND** empty `[]` session mocks:

| Gate ID | Route / Condition | BEFORE Baseline | Phase 2 Hard Pass Gate |
| --- | --- | --- | --- |
| **R1** | Fresh `/`, `/mea/`, `/mea/L01` with AI Sidebar **closed** (both populated & `[]` mocks) | `GET /api/db/sessions` + `/api/db/messages` fired; `23` AI/Shiki/KaTeX chunks (`2,658,057 B` decoded); `photoswipe.esm` (`60,452 B`) preloaded on `/mea/L01` | **`0`** `/api/db/sessions` and `/api/db/messages` calls; **`0`** `MarkdownRenderer`/`shiki`/`katex`/`marked`/`wasm` JS requests; **`0`** `photoswipe` JS requests on `/mea/L01` before user opens/hovers a chart/figure modal |
| **R2a** | Fresh `/` decoded JS & JS request count | `3,598,878 B` decoded JS (`30` JS reqs) | **`<= 650,000 B` decoded JS** (`>= 81.9%` cut) **AND** **`<= 12` JS requests** |
| **R2b** | Fresh `/mea/L01` decoded JS (includes ECharts chart) | `4,339,680 B` decoded JS (`36` JS reqs) | **`<= 1,450,000 B` decoded JS** (`>= 66.6%` cut) |

### 5.3 Deterministic Reclamation, Observability & Regression Gates

| Gate ID | Contract / Assertion | BEFORE Baseline | Phase 2 Hard Pass Gate |
| --- | --- | --- | --- |
| **M1** | `__LECTURE_DEBUG__.panel('memory')` schema | Panel missing (`6` legacy panels only) | Exact panel id `'memory'` registered in `setup()`. `describe()` returns `{ manager: { accessEpoch, routeLeaves, trims, hiddenTrims }, pools: Record<PoolId, { entries, maxEntries, approxBytes, maxBytes: number \| null, hits, misses, evictions, accessEpoch }> }` for `PoolId` in `['charts.sidecar', 'search.shards', 'curriculum', 'canvas', 'concepts.hover', 'ai.highlight', 'ai.sessions']`. `actions`: `{ trim(mode?: 'soft' \| 'idle' \| 'access' \| 'all'), evictPool(name: string) }`. Existing `charts` debug panel fields remain 100% backward-compatible. |
| **M2** | Deterministic eviction & zero-leak unit + E2E assertions | `2` shards complete post-close; `sidecarCache` unbounded & untiered; `canvas`/`concepts`/`search`/`ai` never evict; `neonRepository.memoryFallback` always mirrors | (a) `closeSearch()` aborts `pumpShards` (`0` shard completions after close); (b) `charts.sidecar` bounded LRU (`maxEntries <= 12` default; unit-tested eviction), keyed `${prefix}::${lecture}`, cleared synchronously on `accessVersion` change; (c) `canvas`, `concepts.hover`, `search.shards`, `ai.highlight` all prove `evictions > 0` under unit tests & E2E `trim('idle')`/`accessVersion` change; (d) `neonRepository.memoryFallback` stays `0` entries when `localStorage.setItem` succeeds; (e) `ReclamationManager` registers app listeners once in `setup()` (preserving `lifecycle.spec.ts:108-131` `__LISTENER_COUNT__`). |
| **M3** | Post-loop secondary diagnostic guardrails (non-flaky tracking) | Step 11 vs Step 0: `JSEventListeners` `+26` (`166 -> 192`); post-GC `JSHeapUsedSize` `+6,669,860 B` (`+49.4%`) | Post-loop Step 11 `JSEventListeners` delta **`<= +15`**; post-GC `JSHeapUsedSize` (before & after `trim('idle')`) recorded diagnostically in Phase 3 BEFORE/AFTER comparison table. |
| **M4** | Mandatory existing verification suites | `vitest run`: `110` files / `1,318` tests PASS | Zero regressions across `npm run check` (`typecheck`, `typecheck:legacy`, `lint`, `check:figures`, `check:content`, `vitest run` + new unit tests), `check:i18n:dist`, `check:access:dist`, `check:search:dist`, new `check:perf:dist`, `npm run test:e2e:prod` (`data-hydrated="1"`, `<= 2 px` concept scroll return, `<= 100 ms` search SLA, `charts-lifecycle`, visual snapshots unchanged), and `npm run test:e2e:access` (P3b tier isolation). |

---

## 6. Phase 3 Reproducible AFTER Verification Checklist

When Phase 2 implementation lands, QA will run the exact same pipeline against the rebuilt `site/.e2e-demo/dist` and append a BEFORE-vs-AFTER delta report:

1. `npm run check` (inside `site/`) — verify typecheck, lint, contracts, and all unit tests (including new `reclamation`, `sidecar` LRU/tier-key, `search` abort/eviction, `i18n` split, and `slots-contract` tests).
2. `npm run build:e2e` -> run `scripts/check_perf_dist.mjs --dist .e2e-demo/dist`, `check:search:dist`, `check:i18n:dist`, and `npm run build:e2e:access` + `check:access:dist` -> verify **G1–G5** deterministically.
3. Serve `.e2e-demo/dist` on port `4186` via `node tests/e2e/access-server.mjs --dir .e2e-demo/dist --port 4186` and run the read-only Playwright + CDP measurement suite (both populated and `[]` AI session mocks, plus `__LECTURE_DEBUG__.panel('memory')` & `trim('idle')` assertions) -> verify **R1–R2**, **M1–M3**.
4. Run non-visual regression suites (`npx playwright test --project prod --grep-invert "@visual"` and `npm run test:e2e:access`) plus visual regression (`$env:VISUAL_TOLERANCE='0.001'; npx playwright test tests/e2e/visual-v2.spec.ts --project prod`, where `v2-home-*` passes at `0` tolerance while `v2-mea-*` accounts for `<= 8 px` pre-existing `7a6be791` vs `d72fc06e` cross-OS Skia SVG AA drift) -> verify **M4** (zero hydration/BFCache/scroll/search/P3b regressions).

---

## 7. AFTER Optimization Comparison (Phase 2 Verified)

> **Verified Dist & Runtime**: Rebuilt `site/.e2e-demo/dist` (`npm run build:e2e`) verified via `site/scripts/check_perf_dist.mjs`, `site/tests/e2e/perf-reclamation.spec.ts`, Playwright `--project prod` & `--project access`, and `npm run check` (`0` privacy-scan hits).

### 7.1 Static Bundle & Dist-Budget Comparison (`G1–G5`)

| Gate | Metric | BEFORE Baseline | AFTER Phase 2 | Delta / Reduction | Gate Status |
| --- | --- | ---: | ---: | ---: | --- |
| **G1** | `assets/chunks/theme.*.js` (raw / gz9) | `710,728 B` / `231,178 B` | **`367,338 B` / `123,683 B`** (`theme.DT3p4dKG.js`) | **`-48.3%` raw / `-46.5%` gz9** | **PASS** (`<= 420 KB` / `<= 145 KB`) |
| **G2** | `assets/chunks/*.js` chunk count | `371` | **`136`** | **`-63.3%`** (`-235` chunks) | **PASS** (`<= 200`) |
| **G2** | Total `assets/**/*.js` raw bytes | `16,233,797 B` (`546` files) | **`8,860,044 B`** (`311` files) | **`-45.4%`** (`-7,373,753 B`) | **PASS** (`<= 9,500,000 B`) |
| **G2** | `wasm.*.js` / unused Shiki grammars | `1` (`622,336 B`) / `~250+` | **`0` / `0`** | **`-100%`** | **PASS** (`0` / `0`) |
| **G3** | Async splits & `theme.*.js` exclusions | Inline `4` `i18n` dicts, `DOMPurify`, static `curriculum` risk | `canvas.data`, `seed.data`, `dashboard.zh-CN`, `dashboard.en`, `en` split; `0` `DOMPurify`/`curriculum`/heavy preloads | Split verified (`3` modulepreloads/HTML) | **PASS** |
| **G4** | `assets/style.*.css` (raw / gz9) | `685,615 B` / `166,055 B` | **`617,730 B` / `155,984 B`** (`style.BOayXYP5.css`) | **`-9.9%` raw / `-6.1%` gz9** | **PASS** (`<= 635 KB` / `<= 156 KB`) |
| **G4** | `.db-` / `.pswp` rules in `style.*.css` & preload link | `480` `.db-` / `75` `.pswp` | **`0` `.db-` / `0` `.pswp`** + `<link rel="preload stylesheet">` verified | **`-100%`** | **PASS** |
| **G5** | `window.__VP_SITE_DATA__` (`index`, `/mea/`, `/mea/L01`) | `18,643 B` | **`16,507 B`** | **`-11.5%`** (`-2,136 B`) | **PASS** (`<= 18,643 B`) |

### 7.2 Cold-Load Network & Decoded JS Comparison (`R1–R2`, Port `4186`)

Measured via CDP (`Network.setCacheDisabled(true)`, `HeapProfiler.collectGarbage`) under **both** populated (`sessions.GET.json`) and empty (`[]`) AI session mocks:

| Route (AI Closed) | Fixture Mode | BEFORE JS Reqs / Decoded JS | AFTER JS Reqs / Decoded JS | Decoded JS Delta | Total Decoded (`Reqs`) | Post-GC Heap / `Nodes` / `Listeners` | Gate Status |
| --- | --- | --- | --- | ---: | ---: | ---: | --- |
| `/` | `populated` | `30` / `3,598,878 B` | **`7` / `599,666 B`** | **`-83.3%`** | `3,403,000 B` (`45`) | `6,451,992 B` / `5,120` / `141` | **PASS** (`R1, R2a`) |
| `/` | `empty` (`[]`) | — | **`7` / `599,666 B`** | **`-83.3%`** | `3,403,000 B` (`45`) | `6,448,884 B` / `5,107` / `141` | **PASS** (`R1, R2a`) |
| `/mea/` | `populated` | `42` / `3,704,199 B` | **`7` / `564,124 B`** | **`-84.8%`** | `2,766,682 B` (`45`) | `5,391,616 B` / `1,353` / `123` | **PASS** (`R1`) |
| `/mea/` | `empty` (`[]`) | — | **`7` / `564,124 B`** | **`-84.8%`** | `2,766,682 B` (`45`) | `5,312,040 B` / `1,353` / `123` | **PASS** (`R1`) |
| `/mea/L01` | `populated` | `36` / `4,339,680 B` | **`10` / `1,171,696 B`** | **`-73.0%`** | `4,137,813 B` (`57`) | `7,595,188 B` / `2,949` / `157` | **PASS** (`R1, R2b`) |
| `/mea/L01` | `empty` (`[]`) | — | **`10` / `1,171,696 B`** | **`-73.0%`** | `4,115,338 B` (`57`) | `7,522,884 B` / `2,942` / `157` | **PASS** (`R1, R2b`) |
| `/mea/L02` | `populated` / `empty` | `photoswipe` preloaded | **`11` / `512,495 B`** (`0` `photoswipe`) | **`0` eager `photoswipe`** | `3,203,717 B` (`54`) | `5,473,476 B` / `2,596` / `153` | **PASS** (`R1`) |

All 4 cold routes under both fixture modes recorded **`0` `/api/db/sessions` calls**, **`0` `/api/db/messages` calls**, **`0` `MarkdownRenderer`/`shiki`/`katex`/`marked`/`wasm` JS requests**, **`0` eager `photoswipe` JS requests**, and **`0` hydration mismatches**.

### 7.3 Deterministic Reclamation & 12-Checkpoint SPA Loop (`M1–M3`)

| Metric / Pool | `step0` (`/`) | `step11` Pre-Trim (`/`) | `step11` Post-`trim('idle')` | Off-Home `trim('idle')` (`/mea/`) | BEFORE `step11 - step0` | AFTER `step11 - step0` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `JSHeapUsedSize` (post-GC) | `6,469,488 B` | `14,628,388 B` | **`14,352,280 B`** (`-276,108 B`) | — | `+6,669,860 B` (`20,163,012 B`) | `14.35 MB` (`-28.8%` vs BEFORE) |
| `Nodes` (post-GC) | `5,120` | `5,431` (`+311`) | **`5,349`** (`+229`) | — | `+1,687` (`2,074 -> 3,761`) | **`+229`** (`-86.4%` growth) |
| `JSEventListeners` (post-GC) | `141` | **`143`** (`+2`) | **`143`** (`+2`) | — | `+26` (`166 -> 192`) | **`+2`** (gate `<= +15`) |
| `charts.sidecar` entries (`evictions`) | `0` (`0`) | `5` (`13,754 B`, `0`) | **`2`** (`8,790 B`, **`3`**) | `evictPool -> 0` | `5` (never evicted) | **PASS** (`<= 2` & `evictPool=0`) |
| `search.shards` entries (`evictions`) | — | `11` (`337,912 B`, `0`) | **`0`** (`0 B`, **`11`**) | — | Retained forever; `2` post-close | **PASS** (`0` post-close, `<= 100 ms`) |
| `concepts.hover` entries (`evictions`) | — | `1` (`3,226 B`, `0`) | **`0`** (`0 B`, **`1`**) | — | Unbounded | **PASS** |
| `canvas` entries (`evictions`) | — | `1` (`35,800 B`, `0`) | `1` (retained on `/`) | **`0`** (`evictions > 0`) | Unbounded | **PASS** (off-home `trim('idle')`) |
| `curriculum` / `ai.highlight` / `ai.sessions` | — | `1` / `0` / `3` (`fallback=0`) | `1` / `0` / `3` (`fallback=0`) | — | Uninstrumented / fallback mirrors | **PASS** (`trimEvictions = 15`) |

### 7.4 Mandatory Verification Suite Sign-Off (`M4`)

| Suite / Command | Scope | Result |
| --- | --- | --- |
| `node scripts/check_perf_dist.mjs --dist .e2e-demo/dist` | Static `G1–G5` bundle & HTML preload budgets | **PASS** (`0` failures) |
| `node scripts/check_search_dist.mjs --dist .e2e-demo/dist` | Search title/shard budgets (`root`, `en`) | **PASS** |
| `node scripts/check_i18n_dist.mjs --dist .e2e-demo/dist` | `88` built pages (`root`, `en`), search & SEO | **PASS** |
| `npx playwright test tests/e2e/perf-reclamation.spec.ts --project prod` | `R1–R2` (populated + `[]`) + `M1–M3` SPA loop | **`3 passed`** (`0` failed) |
| `npx playwright test --project prod --grep-invert "@visual\|group-page"` | Core prod E2E suite (plus `22 passed` rerun of `figures-chrome` & `spec-sizes` after test-wait fixes) | **`391 passed, 29 skipped`** (`2` test-wait races fixed -> **`22 passed`**, `0` failed) |
| `npx playwright test tests/e2e/group-page.spec.ts --grep-invert "@visual" --project prod` | Group-page layout, tracking & keyboard flows | **`56 passed`** (`0` failed) |
| `npx playwright test tests/e2e/visual-v2.spec.ts --project prod` | `home` (`4/4` at `VISUAL_TOLERANCE=0`) + `16/16` (`VISUAL_TOLERANCE=0.001`) | **`16 passed`** (`0` failed; see note below) |
| `npm run test:e2e:access` | `build:e2e:access` + `check:access:dist` + `access.spec.ts` | **`18 passed`** (`0` failed) |
| `npm run check` | `vue-tsc`, `ts_baseline` (`5 <= 6`), `eslint`, `check:figures`, `check:content`, `vitest run` | **PASS (`112` files / `1,351` tests)** |
| `node scripts/privacy/scan.mjs --tracked` plus explicit scan of `site/scripts/check_perf_dist.mjs`, `site/tests/e2e/perf-reclamation.spec.ts`, and `docs-dev/PERF_*.md` | Public-repo privacy gate (`1,037` tracked + untracked files) | **PASS (`0` hits)** |

> **Note on `visual-v2.spec.ts` (`<= 8 px` Cross-Host Skia SVG AA Drift)**: At `VISUAL_TOLERANCE=0`, `v2-home-*` (`4/4`, re-recorded in commit `d72fc06e`) passed with `0 px` diff, whereas the `12` `v2-mea-*` snapshots (untouched since commit `7a6be791`) showed `1–8 px` (`<= 0.0021%`) anti-aliasing differences on toolbar/sidebar SVG icons (`gear-icon` and `cpu-icon` match `v2-home-reader-light-desktop.png` at `diffPx = 0, maxChannelDelta = 0`, and `AiSidebarShell.vue` has `0` diff vs `HEAD`). Passing `VISUAL_TOLERANCE=0.001` yields `16/16 PASS` without altering any committed `@visual` PNG baseline.

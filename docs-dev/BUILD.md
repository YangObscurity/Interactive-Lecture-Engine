# Build pipeline & memory guide (BUILD.md)

Entry point: [`site/scripts/build.mjs`](../site/scripts/build.mjs) (`npm run build` in `site/`).

## 1. Heap limit & environment variables

By default (`DEFAULT_BUILD_HEAP_MB = 16384`), `scripts/build.mjs` launches VitePress with `--max-old-space-size=16384`. This is a configurable heap ceiling, not a memory requirement or a guarantee that a particular content set fits; the historical measurements in section 2 used different limits.

You can override or inspect this behaviour with:

| Variable | Effect |
| --- | --- |
| `LECTURE_BUILD_HEAP_MB` | Integer `>= 256` sets `--max-old-space-size=<N>`; `0`, `off`, or `auto` omits the flag and uses Node's default heap sizing. Ignored if `NODE_OPTIONS` already contains `--max-old-space-size=...`. |
| `NODE_OPTIONS` | Standard Node flag mechanism; if `--max-old-space-size=...` is set there, `build.mjs` preserves the caller's setting. |
| `LECTURE_PROFILE_MEM=1` | Samples the build child's working set (RSS on Linux, `WorkingSet64` on Windows) every 5 s and prints `[build-mem] FINAL peakWorkingSet=...MB`. |
| `LECTURE_BUILD_GROUPS=G01` | Restricts curriculum and page build to a comma-separated list of groups (fast local iteration). |
| `--audience public` | CLI switch (`npm run build -- --audience public`) setting `LECTURE_AUDIENCE=public` to exclude restricted tiers. |
| `CONTENT_DIR` / `LECTURE_CONTENT_DIR` | Selects the content folder; `CONTENT_DIR` takes precedence over the compatibility alias. Relative paths resolve from the repository root. `prebuild` runs `content:sync`, which copies the selected lectures, charts and figures into `site/docs/`. |
| `LECTURE_DEMO` | `1` forces the complete bundled demo, overriding other content selections; `0` disables only automatic demo fallback. |

Content selection is defined by [`paths.mts`](../site/docs/.vitepress/content/paths.mts): unless `LECTURE_DEMO=1`, the order is `CONTENT_DIR`, `LECTURE_CONTENT_DIR`, `<repo>/user-content/`, legacy `<repo>/content/`, then `templates/demo-content/`. Automatically discovered content directories must contain `site.config.ts` or `groups.ts`. A nonempty explicit directory that is missing or is not a directory fails during sync/build instead of silently selecting another root. An explicitly empty `CONTENT_DIR` shadows `LECTURE_CONTENT_DIR` and disables authoring, but reads still follow the automatic fallback order.

Without a selected user content root, ordinary `npm run build` uses the **complete** bundled demo. If demo fallback is disabled or unavailable and no content root is selected, the legacy in-place layout reads lectures from `site/docs` and groups from `site/docs/.vitepress/groups.mts` (the layout consumed by `content:migrate`); without those inputs the site is empty. See [content and contribution boundaries](./CONTENT_ISOLATION.md) for writable roots, UI overrides, and private content handling.

Before building content changes, run `npm run check:content` (the lecture contract, links, figures, graph, site texts; `docs/authoring/lecture-contract.md`); it is also part of `npm run check`.

When `os.totalmem()` is smaller than the configured `--max-old-space-size` limit (or `< 6144 MB`), `build.mjs` prints a warning reminding operators not to run full builds on small deploy hosts. If the child process is terminated by a signal (such as `SIGKILL` / `SIGABRT` under OOM), `build.mjs` prints the signal and small-host workarounds.

## 2. Historical measured memory profile (448 pages, 17 groups)

These measurements describe the historical 17-group, 448-page bilingual corpus, not the current bundled demo or every owner's site. The `8192 MB` and `5120 MB` values below are the limits used for those runs; they are not the current default.

Measured with `LECTURE_PROFILE_MEM=1` on Linux x64 (`7964 MB` container RAM):

| Phase / elapsed | Working set (before F5, `8192 MB` heap) | Working set (after F5, `5120 MB` heap) | Main allocations |
| --- | --- | --- | --- |
| Startup, curriculum & canvas layout (`+5s..+15s`) | `426 -> 790 MB` | `439 -> 740 MB` | Group scan, knowledge graph merge, child `canvasWorker.mjs` (ELK + libavoid WASM) |
| Client Vite / Rollup bundle (`+20s..+75s`) | `1416 -> 3698 MB` | `1727 -> 3669 MB` | Markdown ASTs, Shiki language grammars (~250 chunks), chart dependencies |
| Server SSR bundle + search index (`+80s..+130s`) | **`5667 MB` peak** (`+140s`) | **`5650 MB` peak** (`+130s`) | SSR module graph + `@localSearchIndexroot` (`~27.7 MB` serialized full-text index) |
| Render about 450 static HTML pages (`+135s..+150s`) | `5048 -> 5148 MB` | `5448 -> 4175 MB` | Per-route SSR `renderToString` + HTML/meta injection |
| Total wall time / theme chunk | `150.12s`, `theme.*.js = 839.5 KB` | `141.10s`, `theme.*.js = 369.3 KB` | Lazy-loading `MarkdownRenderer` (`marked`/`katex`/`DOMPurify`/`shiki`) removed ~470 KB from `theme.*.js` |

### Windows row (a development PC)

Measured on Windows 11, 30 GB RAM, `LECTURE_PROFILE_MEM=1`, default `8192 MB` heap, same site of about 450 pages. The sampler reads `WorkingSet64`, which counts a little more than the Linux RSS.

| Host | Peak working set | Wall time | `theme.*.js` | Canvas layout |
| --- | --- | --- | --- | --- |
| Linux x64, 7964 MB container (rows above) | `5650 - 5667 MB` | `141 - 150s` | `369.3 KB` (before F7/F10 merged) | worker, about `3.5s` |
| Windows 11, 30 GB | **`6023 MB`** (`+121s`, during page rendering) | `125.8s` | `462,658 B` (about `452 KB`, with F7/F10 merged) | `3 ms` (disk cache hit) |

The numbers in the Linux tables above are Linux numbers only; do not read them as Windows numbers.

### Heap-limit boundary measurements (Linux host, 7964 MB container)

- **`LECTURE_BUILD_HEAP_MB=4096`**: Failed at `+125s` during SSR bundling (`FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory`, last `Mark-Compact 4025.7 (4143.9) -> 4023.8 (4145.9) MB`, peak RSS `4939 MB`). Live old-space objects genuinely exceed `4.0 GB` on the full 448-page build until the search index (WP-F3) is trimmed.
- **`LECTURE_BUILD_HEAP_MB=5120`**: Completed cleanly in `141.10s` (`peakWorkingSet=5650MB`) and constrains V8 heap growth tighter than `8192 MB` on ~8 GB hosts.
- **Partial subset (`LECTURE_BUILD_GROUPS=G01`)**: Completed in `20.84s` with a fraction of the full-site module graph.

## 3. Canvas layout worker caching & robustness

`site/docs/.vitepress/curriculum/canvasNode.mts` hashes both `canvasWorker.mjs` contents and the serialized `CanvasWorkerInput` payload (`SHA-256`) and caches validated `CanvasBundle` JSON under `site/docs/.vitepress/cache/canvas/` (gitignored via `.vitepress/cache/`). On a warm cache, layout drops from `~3.5s` to `1-12 ms`, forwards child `stderr`, and retries once automatically on worker failure.

## 4. Building for small deploy hosts (< 8 GB RAM)

Do **not** run full `npm run build` directly on small VPS / deploy hosts (such as 2-4 GB instances; the default `--max-old-space-size=16384` does not protect a smaller host from memory exhaustion or an OOM kill):

1. **Recommended (CI + upload `dist/`)**: Run `npm run build` in GitHub Actions (`.github/workflows/v2-ci.yml`) or on a workstation with `>= 8 GB` free RAM, then sync `site/docs/.vitepress/dist/` to the deploy host.
2. **8 GB shared hosts**: Ensure swap or free RAM `>= 6 GB` (or run under a lock without parallel heavy tasks) and optionally pass `LECTURE_BUILD_HEAP_MB=5120`.
3. **Local partial iteration**: Use `LECTURE_BUILD_GROUPS=G01,G05 npm run build` or `npm run dev` when working on specific groups.
4. **Public-only tier builds**: `npm run build -- --audience public` omits restricted-tier pages and assets.


## 5. Tests run on the demo content

Engine regression suites use the bundled [`templates/demo-content/`](../templates/demo-content/ABOUT.md) and synthetic fixtures. The current [group definitions](../templates/demo-content/groups.ts) contain **9 groups and 46 lectures**, with all 46 English counterparts in [`lectures/en/`](../templates/demo-content/lectures/en/); the demo also includes charts, figures, concepts, a knowledge graph, a progress seed and `access.e2e.json`. These source inventories define the corpus as it evolves.

The ordinary demo build includes all of that bilingual content with its backend-free [site configuration](../templates/demo-content/site.config.ts). The fixed E2E copy retains the 46 root-language lectures but **only LOG's five English translations (`en/log/L01.md` through `L05.md`)**, and uses the [E2E configuration](../templates/demo-content/e2e/site.config.ts). This reduced copy is the G1-G5 regression corpus; it is not the complete default demo. E2E restoration can read the caller's selected content root, and CI owner-content gates are a separate opt-in described below.

| Command (in `site/`) | What it does | Port |
|---|---|---|
| `npx vitest run` (`npm test`) | unit tests; whole-site fixtures use the demo in their own temporary docs folder (`tests/unit/demo-content.ts`: `syncDemoDocs`, `DEMO_ENV`, `DEMO_ACCESS_JSON`), independent of the last projection in `site/docs` | none |
| `npm run build:e2e` | the fixed demo build for Playwright: [`build_e2e.mjs`](../site/scripts/build_e2e.mjs) copies the demo to `site/.e2e-demo/content`, installs the E2E config (progress `rest`, auth `trusted-header`, companion `proxy`), removes non-LOG English translations from the copy, and builds into `site/.e2e-demo/dist`; both content-directory variables point at the copy and `LECTURE_DEMO=0`; finally it restores the caller's content projection | none |
| `npm run test:e2e:prod` | `build:e2e`, then the `prod` project against `site/.e2e-demo/dist` (served by `tests/e2e/access-server.mjs`) | `E2E_PROD_PORT`, default 4174 |
| `npx playwright test --project dev` | `scripts/dev_e2e.mjs` (the dev web server): a fresh copy of the demo in `site/.e2e-demo/content` with the e2e site config, `content:sync --drafts` of the same fixed copy into `site/docs`, then `vitepress dev docs` with both content-directory variables at the copy and `LECTURE_DEMO=0`; tests that write (Dashboard site texts, concept drafts) write into the copy. Afterwards `tests/e2e/dev-teardown.ts` puts `site/docs` back for the site's own content | `E2E_DEV_PORT`, default 5174 |
| `npm run test:e2e:access` | `build:e2e:access` (demo with the tiers of `access.e2e.json`: MEA and LOG inline, PLN `authenticated`, DAT the gateway group `staff`, into `site/.access-e2e/dist`, then `check:access:dist`), then the `access` project | `E2E_ACCESS_PORT`, default 4374 |

- `assertE2eOutDir` restricts E2E dist and output-manifest paths to subdirectories of the git-ignored `site/.e2e-demo/` or `site/.access-e2e/`; it does not restrict every intermediate write. The scripts temporarily sync `site/docs` and use `site/.lecture-build/access-manifest.json`, then restore the caller's projection and previous manifest. The ordinary `docs/.vitepress/dist` is not overwritten by these E2E builds.
- `templates/demo-content` itself is only read. Its `site.config.ts` works without a backend (the default site of a
  fresh clone); the e2e backend settings live in `templates/demo-content/e2e/site.config.ts` and reach only the copy.
- The bundled demo is read-only (`resolveContent` reports `demo: true`), including explicit content-directory settings that resolve to the bundled directory or its descendants. The Dashboard's write endpoints, concept drafting and `new:group` / `new:lecture` refuse authoring there and ask for `npm run init`, whose default target is the separate `user-content/` directory. The engine has no example pages of its own besides the demo content (`site/docs/examples/` was removed in S6).
- The dev project's isolated copy is an explicitly selected writable content folder, so its Dashboard and concept tests change that copy (`tests/unit/dev-e2e.test.ts`). Pointing either content-directory variable at `templates/demo-content` itself does not make the bundled content writable.
- Putting `site/docs` back after the dev project (`restoreOwnContent`, also used after `build:e2e`) restores
  the caller's resolved content selection: `content:sync` of the selected root, including complete bundled-demo
  fallback, or `content:sync --clean` only when the caller's original environment resolves to in-place mode:
  - normally `tests/e2e/dev-teardown.ts`, the global teardown Playwright registers only when the dev project is
    selected. It runs before Playwright stops its web servers, stops the dev server itself (on Windows Playwright ends
    web servers with `taskkill /T /F`, which no signal handler of the server script survives) and then restores.
    Ctrl-C of `playwright test` still runs it.
  - `scripts/dev_e2e.mjs` records its run in `site/.e2e-demo/dev-server.json` and restores by itself when vitepress
    exits or it gets Ctrl-C / SIGTERM when run on its own (`node scripts/dev_e2e.mjs --port 5174`).
  - a run killed outright (the process tree ended, no teardown) leaves the demo in `site/docs` and the state file
    behind. The next dev e2e start cleans up first ("leftover of an interrupted run"); `node scripts/dev_e2e.mjs
    --restore` does it by hand; the site's own `npm run dev` / `npm run build` repair `site/docs` anyway with their
    own `content:sync`. The leftover files are git-ignored synced copies, so `git status` stays clean meanwhile.
  - the dev web server never reuses a server already on `E2E_DEV_PORT` (it could be `npm run dev` on the site's own
    lectures): free the port first. Run one `build:e2e` / dev e2e at a time per checkout: both rewrite `site/docs` and
    the copy.
- Two checkouts can run e2e at once with different ports, e.g.
  `E2E_PROD_PORT=5794 E2E_DEV_PORT=6794 E2E_ACCESS_PORT=4894`. Put a spec path before `--project`
  (`npx playwright test tests/e2e/group-page.spec.ts --project prod`): `--project` takes several values.
- New tests take their expectations from the demo content (or from the curriculum built from it), never from a
  site's own lectures; a unit test of a pure function may use synthetic ids such as `g01` / `L02`.
- Screenshot baselines (`site/tests/e2e/__screenshots__/<spec>/prod/`) are pictures of the demo build and ship with
  the engine. They are recorded for the `prod` project only (the visual tests skip on `dev`): `visual-v2.spec.ts`
  (home, `/mea/L04`, `/mea/` in both skins and modes, desktop and mobile) and the `@visual` / `@visual-v2` tests of
  `atlas`, `canvas`, `group-page` and `slots-contract`; `visual-baseline.spec.ts` (the P0 set) only runs with
  `VISUAL_V1=1` and has no committed baselines. Re-record them only after a deliberate change of the look or of the
  demo content, and look at every new picture before committing it:
  `npm run build:e2e`, then `npx playwright test tests/e2e/visual-v2.spec.ts tests/e2e/atlas.spec.ts tests/e2e/canvas.spec.ts tests/e2e/group-page.spec.ts tests/e2e/slots-contract.spec.ts --project prod --grep "@visual" --update-snapshots`.
  A failing visual test without such a change is a regression (the diff is in `site/test-results/`), not a reason to
  update.
- CI ([`v2-ci.yml`](../.github/workflows/v2-ci.yml)) runs static checks and selects full or incremental build gates plus E2E jobs according to its change detector. It defaults to demo content on pushes and pull requests to `main` / `v2` and on manual runs. Selecting tracked `content/` requires manual `build_owner_content=true`, or `V2_CI_OWNER_CONTENT=true` on a push; the directory's existence alone does not opt it in. Full `build-and-gates` runs `build`, `check:content`, and the i18n/access/search dist checks, with the legacy lecture gates only for selected owner content. E2E jobs continue to use the fixed demo: `e2e-prod` shards, a separate `e2e-perf` job and `e2e-access`. Linux CI omits the Windows-recorded `@visual` screenshots; run those locally as above.
- `v2-ci` dist and failed-browser artifact uploads are independently opt-in (`upload_dist` and `upload_debug_artifacts` on a manual run), both off by default. Owner-content validation does not enable upload. A private-repository runner still receives its checkout, and other workflows have separate controls; see [CONTENT_ISOLATION.md](./CONTENT_ISOLATION.md). Existing private repositories retain tracked `content/` and their original Git behavior; automatic privacy hooks require the engine marker. These build/test choices do not promise that private content is never read or transmitted.
- `npm run screenshots:readme` (`scripts/readme_screenshots.mjs`) writes the README pictures to `<repo>/docs/screenshots/`:
  home atlas (reader light and datasheet dark), the MEA group page, a lecture with a chart and a formula, the
  dependency canvas, a concept hover card, the AI companion with one canned exchange, the Dashboard overview and a
  lecture at 390 x 844. It serves `site/.e2e-demo/dist` (and runs `build:e2e` first when there is none; `--build`
  forces it) on a free local port and answers every `/api/` request itself (no network; the Dashboard is the built
  site's read-only overview with a mocked admin session, so no dev server runs and `site/docs` is left alone apart from
  that `build:e2e`, which puts it back). `--only lecture,mobile` takes some of them, `--out <dir>` writes elsewhere. 1280 px wide viewport,
  deviceScaleFactor 1, first screen only; each file stays well under 400 KB.


## 6. Performance budgets: fixed E2E corpus and full builds

[`check_perf_dist.mjs`](../site/scripts/check_perf_dist.mjs) implements the existing G1-G5 static budgets described in [PERF_BASELINE_REPORT.md](./PERF_BASELINE_REPORT.md). Neither ordinary `npm run build` nor `npm run build:e2e` invokes it automatically. In `v2-ci.yml`, the automatic G1-G5 invocation is in **`e2e-prod`, shard 1**, against `.e2e-demo/dist`; `build-and-gates` does not apply it to its full demo or owner-content output.

Run the fixed regression check explicitly from `site/` after installing dependencies:

```bash
npm run build:e2e && npm run check:perf:dist -- --dist .e2e-demo/dist
```

To inspect a complete default-demo build separately, use the ordinary build with demo selection forced (POSIX shell, with no group/audience/access overrides):

```bash
LECTURE_DEMO=1 npm run build && node scripts/check_perf_dist.mjs --dist docs/.vitepress/dist --json
```

For an existing custom output directory, run `node scripts/check_perf_dist.mjs --dist /absolute/path/to/dist --json`. Without `--dist`, the checker reads `site/docs/.vitepress/dist`; it does not infer the E2E directory or validate the corpus identity. It uses the same limits for any supplied directory and includes demo-specific routes and chunk expectations, so it is not a general acceptance contract for arbitrary owner content.

The expanded complete demo has a known **G2 total-JS and G5 siteData budget failure** under this checker even though its ordinary build completes. That gap remains open; a passing fixed-corpus check does not establish full-demo or owner-content performance. G2 sums emitted `assets/**/*.js` files on disk, not the bytes downloaded by one visit. The full build and its separately invoked budget check must be reported independently; build success also does not establish browser performance or deployment readiness.

The upload scripts linked from [DEPLOY.md](./DEPLOY.md) (`scripts/deploy_dist.py` and `scripts/deploy_dist_cli.py`) do not invoke G1-G5 either. A release pipeline that requires these budgets must run the checker explicitly and stop on failure; no deployment validation follows merely from the absence of that automatic check. Keep the existing thresholds and full-corpus failures visible when defining any additional full-demo or owner-content acceptance criteria.

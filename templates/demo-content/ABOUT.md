# e2e demo content

The engine's own demo content in the content-mode layout (`npm run init`). The Playwright suites build and run on it
(`npm run build:e2e`, `LECTURE_CONTENT_DIR`), so they never depend on a site's own lectures. All text and figures are
original and generic; links go to example.com.

- 9 groups, 46 lectures in 3 categories, with a complete English counterpart for every Chinese lecture:
  - Foundations: MEA (6 lectures), LOG (5), PRB (6), GEO (5)
  - Applications: PLN (5), DAT (5), VIS (5)
  - Methods: EXP (5), WRT (4)
- prerequisites (`requires:` and graph/graph.json, 46 nodes and 62 edges): chains inside every group plus cross-group
  edges (for example MEA -> PRB -> EXP, DAT -> VIS -> WRT); WRT L01 has no prerequisites
- progress seed (graph/notion_knowledge_graph.json): MEA-L01, MEA-L02, LOG-L01, PRB-L01, VIS-L01 completed,
  MEA-L03 and GEO-L01 in progress
- charts (echarts, mermaid, wavedrom), SVG figure packs, concept pages; these shared assets retain their original labels
- access.e2e.json: the tiers the access project builds with (PLN authenticated, DAT user group staff); the other
  groups are public

It is also the engine's fallback content. The normal selection order is `CONTENT_DIR`, the legacy
`LECTURE_CONTENT_DIR` alias, `<repo>/user-content`, legacy `<repo>/content`, then this bundled demo. A fresh clone
therefore has real Chinese and English lecture pages without copying a private course. `npm run init` creates
`<repo>/user-content` unless an explicit content directory is selected. `LECTURE_DEMO=1` explicitly forces this public
demo, including in tests; `LECTURE_DEMO=0` disables the fallback for legacy in-place use. An explicitly selected missing
directory is a configuration error, not an invitation to load another course.

Run npm commands from `site/`. Check this fixture with
`LECTURE_DEMO=1 npm run check:content`.

`build:e2e` uses a disposable copy with the historical performance/fallback corpus: all 46 root lectures and only
LOG's five English translations. This keeps the fixed G1–G5 baseline comparable and leaves missing-translation
scenarios for browser tests. The source tree here retains all 46 English lectures; its complete bilingual build is
checked independently. Fixed-fixture byte budgets are not a guarantee for an arbitrary course size.

## Maintaining the bilingual demo

Chinese lecture sources live in `lectures/<group>/Lxx.md`; their English counterparts use the same group and filename
in `lectures/en/<group>/Lxx.md`. Keep each pair together when changing an explanation, numerical example, prerequisite
or self-check. Translate the title, description and any phase label, and preserve the lecture order, `requires` values,
chart `data-*` attributes, `LectureFigure` IDs and `concept:` / `fig:` targets. Group titles, summaries, categories and
tags have English values under `i18n.en` in `groups.ts`.

The English lecture files contain the corresponding explanations, examples and original questions with answers where
the Chinese source has them. Some intentionally short source demos have one open-ended self-check instead of a set of
numbered questions. They remain short in both languages. Shared chart definitions, SVGs and concept resources are
reused, so this pairing does not claim that text embedded in every shared asset has been translated.

This directory is public engine demo material. Keep deployment-specific lectures, translations and resources in the
selected local content root, not in this demo tree. A site's private UI overrides belong in that root's `i18n/` directory.
For a public demo contribution, edit the relevant source/translation pair here and run the content check above.

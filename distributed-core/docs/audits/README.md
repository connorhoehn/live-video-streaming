# Audit index

Refreshed: **2026-05-01** (hub#125 closure sweep).

Each audit doc carries a `## Status (2026-05-01)` block at the top
summarizing whether its findings are closed, partially closed, or
still live. Use this index to triage at a glance; click into a
specific doc for the per-finding detail.

## Active / authoritative

| Doc | Date | Status | Notes |
|---|---|---|---|
| [`2026-05-01-improvement-audit.md`](2026-05-01-improvement-audit.md) | 2026-05-01 | active | Current improvement-backlog audit. 7 follow-up tasks filed at hub#118-#126. |
| [`2026-04-30-consumer-facing-types-pass.md`](2026-04-30-consumer-facing-types-pass.md) | 2026-04-30 | active | Public-API surface audit. F1-F6 narrowing scheduled at hub#119 (v0.14+). |
| [`2026-04-30-t6-post-ship-review.md`](2026-04-30-t6-post-ship-review.md) | 2026-04-30 | active | T6 Consumer Groups post-ship architecture review. F4-F15 polish items shipped through hub#75/#81/#82/#83/#84/#85. |
| [`2026-04-27-v0.3.3.md`](2026-04-27-v0.3.3.md) | 2026-04-27 | wave-3 closed | Broad-spectrum review post-v0.3.3. Wave 1 (v0.3.4) + Wave 2 (v0.3.5) + Wave 3 (v0.3.6 / `0ae297b`) closed all C/H/M/L items. §9 closure table is the authoritative per-finding shipped-at-commit map. |
| [`tier-2-design-queue.md`](tier-2-design-queue.md) | 2026-04-26 (last refined 2026-04-28) | closed | Items #1-#4 all shipped (`ClusterScope`, `DistributedLock` canary, `applications.register`, consumer-facing types pass). v0.7.0 queue items #5-#10 also shipped. |

## Older domain audits (2026-04-23 era)

These predate the v0.3.x integration response. Most findings were
absorbed into the Wave 1+2+3 closure; specific live items are flagged
in each doc's status header.

| Doc | Status | Notable live items |
|---|---|---|
| [`cluster-primitives.md`](cluster-primitives.md) | superseded | none distinct from `2026-04-27-v0.3.3.md` §9 |
| [`messaging-transport.md`](messaging-transport.md) | mostly superseded | L-1 type-safety in transport (rolled into broader `any`-cleanup) |
| [`persistence.md`](persistence.md) | superseded | none — Wave 2 + Wave 3 WAL hardening absorbed all findings |
| [`pipeline.md`](pipeline.md) | has live items | PipelineModule listener leak + `completedRuns` unbounded — needs re-check against current code |
| [`test-quality.md`](test-quality.md) | has live items | 47 real-time-sleeps, 68 untested files, transport-adapter test reclassification (overlaps with hub#124) |
| [`type-safety.md`](type-safety.md) | live | 344 `any` usages, 167 untyped `catch (e)`, missing `noUncheckedIndexedAccess` — file as a follow-up cleanup task |
| [`code-quality.md`](code-quality.md) | live | 628 lint problems, structural-duplicate consolidation, EvictionTimer adoption at 9 ad-hoc sites — file as a follow-up lint sweep |
| [`documentation.md`](documentation.md) | mostly superseded | `docs/DEPLOYMENT.md` security section may still have broken constructor signatures; otherwise closed by hub#120 + hub#122 |

## Archival snapshots

| Doc | Status | Notes |
|---|---|---|
| [`state-of-repo-v0.2.0.md`](state-of-repo-v0.2.0.md) | archival | Time capsule at v0.2.0. Library is now at v0.12.0. Numbers all drifted. |

## How to read this index

- **Active / authoritative** — current; act on items here.
- **Wave-3 closed** — every finding has shipped; reference for "what was the v0.3.x sweep."
- **Superseded / mostly superseded** — newer audit covers the same ground; check the newer doc first.
- **Has live items** — at least one finding still warrants attention; status header in the doc names them.
- **Live** — substantial outstanding work; hub follow-ups exist or should be filed.
- **Archival** — historical record; do not act on numbers.

## How a new audit lands here

1. Author writes the audit doc in `docs/audits/YYYY-MM-DD-<name>.md`.
2. Author files follow-up hub tasks for live findings (don't fix in
   the audit task itself).
3. Author updates this index with a one-line entry under "Active /
   authoritative".
4. When the audit is fully closed, move it under the appropriate
   section heading and update the status header in the doc itself.

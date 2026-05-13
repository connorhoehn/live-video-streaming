# PipelineModule H1/H2 re-check — 2026-05-04

**Reviewer:** distributed-core agent (hub#743, self-driven backlog priority #1)  
**Scope:** verify that the 2026-04-23 `docs/audits/pipeline.md` findings H1 (listener leak) and H2 (`completedRuns` unbounded growth) remain fixed in the current codebase.

---

## Summary

Both fixes are present and correct in `src/applications/pipeline/PipelineModule.ts` as of commit `77c66e7`:

- **H1 (listener leak):** CONFIRMED FIXED. Lines 565-602 show explicit subscription handle capture for `pipeline:llm:response`, `pipeline:llm:stream:opened`, and `pipeline:llm:token`, with cleanup via `cleanupSubs()` (lines 595-602) that calls `eventBus.unsubscribe()` for all six lifecycle subscriptions.
  
- **H2 (`completedRuns` unbounded growth):** CONFIRMED FIXED. Lines 1189-1196 implement FIFO eviction with `while (this.completedRuns.size > this.maxCompletedRuns)`. The cap defaults to 1000 (line 297) and is configurable via `PipelineModuleConfig.maxCompletedRuns`.

No regressions observed. The comment at line 565-568 explicitly documents the H1 fix rationale; the comment at lines 1189-1190 explicitly documents the H2 fix rationale. Both fixes are stable and production-ready.

---

## Constitution update

Self-driven backlog item #1 (hub#125→hub#138) is now complete. The constitution's ranked backlog should promote item #2 (hub#124 `describe.skip` triage) to the top position.

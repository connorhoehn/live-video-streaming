# Documentation Freshness Audit — 2026-06-13

> Audit-6 of 10. Read-only investigation.

## TL;DR (5 key issues)

1. **README.md has stale UI references** (Vite port 5173 vs 5199; mentions deleted `public/admin/` vanilla JS UI; no mention of distributed-core flip completion)
2. **Zero external API documentation** — no OpenAPI spec; `/api/channels/*`, `/api/route/*`, `/api/recordings/*` consumers must read source
3. **Wave 7 P0 security gaps documented but unshipped** in audit doc context (note: most have since shipped in Wave 7 Layer A — needs reconcile pass)
4. **`distributed-core/docs/ARCHITECTURE.md` is stale** — dated May 31, predates Phase-F mesh-pipe RPC flip + EntityRegistryBootstrapper wiring
5. **5 new Wave 7 runbooks (2026-06-12) not indexed** — no `docs/runbooks/INDEX.md` cross-linking them

## Per-doc freshness table

| File | Last meaningful update | Status | Notes |
|------|---|---|---|
| README.md | 2026-06-01 | **STALE** | Vite URL wrong (5199 not 5173); `public/admin/` deleted; no dcore flip mention |
| ROADMAP.md | 2026-06-01 | CURRENT | Reflects Phase H direction; IVS-parity table valid |
| .agent/CONSTITUTION.md | Latest | CURRENT | All feature status up-to-date; IVS-parity marked complete |
| .agent/ADR-003-intelligent-routing.md | 2026-06-09 | CURRENT | Aligned with codebase |
| .agent/WAVE-7-PLAN.md | 2026-06-12 | CURRENT | 4 themes, 15 streams |
| Wave 7 audit docs | 2026-06-12 | CURRENT | P0 gaps documented; reconcile against Wave 7 commits |
| All 11 docs/runbooks/*.md | 2026-06-12 | CURRENT | Wave 7 shipped 5 new; older 4 still accurate |
| distributed-core/docs/ARCHITECTURE.md | 2026-05-31 | **STALE** | Predates Phase-F flip + Bootstrapper wiring |
| k8s/README.md | Latest | CURRENT | Deployment matrix valid |
| Code TODO/FIXME/HACK markers | Various | GOOD | Only 5 DEPRECATED refs; zero technical-debt markers |
| **External API docs** | — | **MISSING** | No OpenAPI; consumers read source |

## Top-5 docs to write or refresh

1. **External API Reference (CRITICAL, 4-6h).** OpenAPI spec for `/api/channels/*`, `/api/route/*`, `/api/recordings/*`, `/api/sessions/*`. Today consumers read source.
2. **README.md refresh (MEDIUM, 1h).** Fix Vite URL, remove `public/admin/`, add Wave 6 dcore flip + Wave 7 hardening section.
3. **Wave-7 runbooks index (MEDIUM, 2h).** Create `docs/runbooks/INDEX.md`; add "Related" cross-links between old + new runbooks.
4. **distributed-core ARCHITECTURE.md update (SMALL, 1h).** Add Phase-F flip footnote; update for EntityRegistryBootstrapper.
5. **Deployment safety checklist (CRITICAL, 3-4h).** Operator-facing pre-prod checklist consolidating WAVE-7-AUDIT-PROD-HARDENING.md P0 findings.

## 1 doc that would most help next-Connor in a month

**`.agent/STATUS.md` — weekly-refreshed status snapshot.** Like `PARALLEL-WAVE-STATUS-2026-06-11.md` but longer-living:
- Which P0 gaps have landed?
- Which features are prod-ready vs beta?
- Which runbooks are the primary alert paths?
- distributed-core pin version + known incompatibilities.

Single source of truth for "what's safe to run in prod and what's still beta."

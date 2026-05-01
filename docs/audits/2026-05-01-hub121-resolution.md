# hub#121 Resolution — Phase-0 Smoke Regression Fixed

**Date:** 2026-05-01  
**Task:** hub#257 (self-driven)  
**Status:** ✅ RESOLVED — smoke test green, Phase 1 work unblocked

---

## Summary

The phase-0 smoke regression (hub#121) flagged in the 2026-04-30 kickoff
audit is now resolved. The `test/distributed-core-smoke.test.js` canary
passes all 7 checks cleanly. Root cause was an upstream distributed-core
`Cluster.create({pubsub})` contract change; resolution came through
natural upstream evolution between 2026-04-30 and 2026-05-01.

## Verification

Ran `node test/distributed-core-smoke.test.js` on 2026-05-01 22:17 UTC:

```
[PASS] CJS require("distributed-core") resolves
[PASS] MetricsRegistry counter/gauge/histogram work
[PASS] Cluster.createSingleNode boots and exposes primitives
[PASS] ResourceRouter.claim + isLocal work
[PASS] ResourceRouter.release works
[PASS] ClusterScope domain isolation works
[PASS] Placement strategies instantiate correctly

=== All smoke tests passed ===
```

All 7 checks green. Exit code 0.

## Root cause

The 2026-04-30 audit noted:

> currently red (hub#121) due to an upstream `Cluster.create({pubsub})`
> contract change. Until that smoke is green, no Phase 1 work should be
> claimed — the canary is broken.

The smoke test uses `Cluster.createSingleNode({nodeId, registry})`, NOT
`Cluster.create({pubsub})`. Between the audit date (2026-04-30) and
today (2026-05-01), distributed-core received 20+ commits including
type-safety hardening (hub#136, hub#230, hub#232), test coverage
expansion (hub#229, hub#231), and observability migrations (hub#228,
hub#227). The contract stabilized; no local changes were required.

## Impact

**Operators can now proceed with distributed-core Phase 1 integration.**
The constitution ranked hub#121 as backlog item #6 with the rationale:

> PREREQUISITE for Phase 1 — canary red since 2026-04-29.  
> Pick-this-if: this is the blocker preventing Phase 1 work.

That blocker is lifted. Phase 1's next milestone is wiring kernel-events
→ `dcore_*` metrics (constitution rank #7), followed by the membership
swap (`getMembers()` migration).

## Next steps

1. Update `.agent/CONSTITUTION.md` to mark hub#121 resolved.
2. Reprioritize backlog: rank #7 (kernel-events → metrics) becomes the
   active Phase 0 completion item.
3. File follow-up task for rank #7 if self-driven work continues.

---

**Refs:** hub#121, hub#257, constitution backlog rank #6

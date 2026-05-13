# U13 — Causal-stable tombstone GC

## Goal

Ship the causal-stability-bounded tombstone GC mode that was deferred from F3, with the higher rigor bar: comprehensive property-based tests + day-1 CI.

## Why

F3 deferred this with the rationale "documented but untested correctness mode is worse than no mode." This rollout commits to that day-1 testing bar. The result enables persistent CRDT scenarios (consumers that need ORSet/LWWMap-like CRDTs without unbounded tombstone growth).

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U13 (LAW)
2. `src/crdt/CausalContext.ts` — existing causal-context primitive
3. `src/crdt/HybridLogicalClock.ts` — HLC primitive
4. `src/crdt/DottedVersionVector.ts` — alternate causal model
5. `docs/specs/foundation/01-rationale.md` — F3 deferral note ("documented but untested correctness mode is worse than no mode")

## Files to create

### Source
- `src/crdt/tombstoneGC/StableFrontierTracker.ts`
- `src/crdt/tombstoneGC/CausalStableGC.ts`
- `src/crdt/tombstoneGC/Tombstoned.ts` — interface
- `src/crdt/tombstoneGC/index.ts` — barrel

### Tests (HIGHER RIGOR BAR)
- `test/unit/crdt/tombstoneGC/StableFrontierTracker.unit.test.ts`
- `test/unit/crdt/tombstoneGC/CausalStableGC.unit.test.ts`
- `test/unit/crdt/tombstoneGC/CausalStableGC.pbt.test.ts` — **property-based suite (REQUIRED)**
- `test/integration/crdt/tombstoneGC/three-replica-convergence.integration.test.ts`

### Public exports
Add to `src/index.ts`: `StableFrontierTracker`, `CausalStableGC`, `Tombstoned`, `GCResult`.

## Concrete signatures
Lift from `00-system-context.md` § U13 verbatim.

## Implementation notes

### `StableFrontierTracker`

- On each interval:
  - Read `localFrontier()` (HLC max from local writes)
  - For each peer: `await fetchPeerFrontier(peer)` (best-effort; on failure or null, track as "unknown")
  - Compute `stableBelow` = min of all KNOWN frontiers (skip unknown)
  - **Critical correctness rule**: if a peer has not reported a frontier, the tracker MUST NOT advance `stableBelow` past that peer's last KNOWN frontier (or NEVER advance, if peer never reported). This is the safety property.
- `stableBelow()` returns the current cached value.

### `CausalStableGC`

- On each sweep:
  - `let frontier = tracker.stableBelow();`
  - If frontier is null: skip sweep.
  - Iterate `target.tombstones()`. For each `{ key, causalTime }`:
    - If `causalTime <= frontier`: `target.removeTombstone(key)`; increment counter.
- Metrics: `crdt.gc.sweep.total`, `crdt.gc.tombstones.scanned`, `crdt.gc.tombstones.removed`, `crdt.gc.stable_below`.

### `Tombstoned<K>` interface

Adapter that the CRDT implementation provides. Library does NOT modify existing CRDTs; instead each CRDT that wants GC adds an adapter.

For the test suite, ship a reference `TestTombstonedSet` that exposes the interface over a Set of `{ key, causalTime }` records.

## Required testing — the higher rigor bar

**This brief is NON-NEGOTIABLE on testing.** The F3 deferral note said "documented but untested correctness mode is worse than no mode." Untested = unfinished here.

### `CausalStableGC.pbt.test.ts` (property-based)

If `fast-check` is in `node_modules`, use it. If not, hand-roll a simple property-test runner with seeded RNG over ~1000 generated scenarios.

**Properties to verify:**

1. **Convergence under arbitrary network partitions.** Generate: N replicas (N ∈ [2..5]), random sequence of writes + occasional partitions. After partitions heal and all replicas exchange state: post-GC merged state == pre-GC merged state (modulo tombstone-bounded operations).

2. **No causally-pending tombstone is ever GC'd.** For any state across any sequence of operations: there exists no tombstone with `causalTime > stableBelow` that was removed by `sweep`.

3. **Idempotent GC.** Running `sweep()` twice with no new writes between sweeps produces the same state on both invocations.

4. **Monotone stableBelow.** If all peers advance their frontiers (no regression), the tracker's `stableBelow` is monotonically non-decreasing across calls.

5. **Safety under partition.** A node that never reports its frontier (permanent partition): `stableBelow` does NOT advance past that node's last-known frontier (or stays null forever if never reported).

6. **Late-arriving frontier reports do not retroactively invalidate prior GC.** If GC runs at time T using `stableBelow(T)`, and a peer reports a NEW (higher) frontier at time T+δ, the GC at T was correct given the information at T. (This is a soundness check — prior GC decisions stay sound.)

### Adversarial scenarios (in unit tests)

- Peer that never reports → `stableBelow` stays null
- Peer that reports then becomes unreachable → `stableBelow` stays at peer's last-known frontier
- Membership change mid-sweep (peer added/removed) → next sweep recomputes
- Sweep with empty tombstone set → 0 removed, no crash
- Peer reports a NULL frontier (e.g., never wrote) → treat as "no constraint from this peer" only if peer has explicitly opted in via a sentinel; otherwise treat as unknown (safer default)

### Integration test (`three-replica-convergence.integration.test.ts`)
- 3 replicas with `TestTombstonedSet`, real `StableFrontierTracker` wired with mock `fetchPeerFrontier`
- Each replica writes 100 ops + a few tombstone-creating ops
- Tracker runs at 100ms cadence; GC at 200ms cadence
- After 5 seconds: tombstones <= stableBelow are gone; tombstones > stableBelow remain
- Kill one replica → others' stableBelow stalls at killed replica's last frontier
- Restart killed replica → its frontier resumes; cluster `stableBelow` advances

### Day-1 CI inclusion

The PBT test file MUST be in the standard Jest unit test path (`test/unit/...`) so it runs on every commit. **No `.skip`, no flake budget.** If the PBT test is flaky on first run, fix the implementation, not the test cadence.

## Acceptance
- [ ] All unit tests pass
- [ ] PBT suite passes with at least 1000 generated scenarios per property
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks
- [ ] PBT test file in `test/unit/` (standard CI path)
- [ ] No `.skip`, no `it.only`, no flake-suppressing annotations

## Out of scope
- Modifying existing CRDT classes (`ORSet`, `LWWMap`, etc.) to use `Tombstoned` — that's per-CRDT integration, follow-up
- Distributed coordinator that orchestrates frontier reporting via gossip — interface-only here; consumer wires the actual reporting transport
- Vector-clock-based stability (instead of HLC) — out of scope; HLC only for now

## Dispatch context

```
Implement U13 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U13-tombstone-gc.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U13 is LAW)
2. docs/specs/library-expansion-2/phases/U13-tombstone-gc.md
3. src/crdt/HybridLogicalClock.ts
4. docs/specs/foundation/01-rationale.md (the F3 deferral note)

CRITICAL: this is the higher-rigor item. Property-based tests are
REQUIRED, not optional. ~1000 scenarios per property minimum. Must
land in `test/unit/` so CI runs every commit. No `.skip`, no flake
budget.

The properties are spelled out in the brief — implement all six.

If `fast-check` is in node_modules, use it. Else hand-roll a simple
seeded-RNG property tester. Library MUST NOT add fast-check as a
runtime dependency (devDependency only).

Worktree is your absolute working dir. Don't expand scope.
```

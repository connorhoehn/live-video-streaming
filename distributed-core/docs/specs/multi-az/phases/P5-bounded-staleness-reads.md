# Phase 5 — Bounded-Staleness Follower Reads

## Goal

Add a new read mode `READ_LOCAL_BOUNDED(maxStalenessMs)` that lets read-heavy clients read from the *closest* follower with an explicit staleness contract. Cuts cross-AZ read latency for workloads like chat presence, video room state, and dashboard queries — without breaking strong consistency for callers that don't opt in.

**This is the highest-risk phase in the design** because it introduces a new consistency contract that's easy to misuse. Implementation must be careful; documentation must be unambiguous; tests must cover the failure modes.

## Why this phase last (or at least: most carefully)

P5 is the largest semantic change. Every other phase is either pure plumbing (P1) or a tunable behavior change (P2/P3/P4). P5 introduces *new application-visible semantics*: reads that may return stale data with a contracted bound. Mistakes here become silent correctness bugs in user code.

## Required reading

1. `docs/specs/multi-az/00-system-context.md`
2. `docs/specs/multi-az/02-design.md` (especially §4.4 part B.2 and §8 risk #1)
3. `docs/specs/multi-az/phases/P1-topology-foundation.md`
4. `src/cluster/raft/read/ReadIndexProtocol.ts` — current linearizable-read path (leader only). **Do not modify this** — P5 is a sibling protocol, not a modification.
5. `src/cluster/raft/RaftEntityRegistry.ts` — current read path
6. `src/cluster/raft/node/RaftNode.ts` — current `handleClientRead` (leader-only)

## Files to add or modify

### New files

- `src/cluster/raft/read/BoundedStalenessReadProtocol.ts` — the new read protocol
- `test/unit/cluster/raft/read/BoundedStalenessReadProtocol.unit.test.ts`
- `test/integration/cluster/raft/bounded-staleness-reads.integration.test.ts`

### Modified files

- `src/cluster/raft/node/RaftNode.ts` — add a follower-side `handleClientReadLocal` RPC handler
- `src/cluster/raft/RaftEntityRegistry.ts` — add `readLocal(entityId, opts)` API
- `src/cluster/raft/rpc-types.ts` — add new RPC message types if needed
- `src/index.ts` — export `BoundedStalenessReadOptions`

## API additions

### Public API on RaftEntityRegistry

```ts
// src/cluster/raft/RaftEntityRegistry.ts
export interface BoundedStalenessReadOptions {
  /**
   * Maximum allowed staleness. The follower will refuse the read if its
   * lastApplied is more than this many milliseconds behind the leader's
   * commitIndex (per the most recent heartbeat the follower has received).
   *
   * On refusal, the read falls back to a linearizable leader read.
   */
  maxStalenessMs: number;

  /**
   * If true, fall back to a linearizable leader read on refusal.
   * Defaults to true. Set false to receive a NotFreshEnoughError instead
   * of a fallback (useful for callers that can serve a cached/empty
   * response on read miss).
   */
  fallbackToLeader?: boolean;
}

/**
 * Bounded-staleness follower read. Routes to the local-zone follower
 * if one is available and fresh; falls back to leader otherwise.
 *
 * IMPORTANT: This read is NOT linearizable. The returned record may
 * reflect state that is up to `maxStalenessMs` old, and may not reflect
 * concurrent writes that have not yet propagated to the local follower.
 * If your workload requires linearizable reads, use the existing
 * read path (no opts) instead.
 */
async readLocal(
  entityId: string,
  opts: BoundedStalenessReadOptions,
): Promise<EntityRecord | null>;
```

### Internal protocol

The follower needs to know:
- Its own `lastApplied`
- The leader's most recent `commitIndex` (received via the most recent AppendEntries' `leaderCommit`)
- The wall-clock time when that AppendEntries was received

The follower can then compute: "my freshness lag = leader.commitIndex - my.lastApplied" — but this is in *log indices*, not milliseconds. To convert to ms, the follower also tracks the timestamp of the most recent heartbeat that advanced its knowledge of the leader's commit:

```ts
// On follower, in handleAppendEntries:
this.lastLeaderHeartbeatAtMs = Date.now();  // wall-clock receipt time
this.lastKnownLeaderCommitIndex = req.leaderCommit;
```

The freshness check on a read:

```
ageMs = now - lastLeaderHeartbeatAtMs
lagEntries = lastKnownLeaderCommitIndex - lastApplied

if (ageMs > maxStalenessMs OR lagEntries > 0 AND ageMs + estimatedApplyTimeMs > maxStalenessMs):
  REFUSE — too stale
else:
  serve the read from local state machine
```

The conservative interpretation: if the most recent heartbeat is more than `maxStalenessMs` old, refuse. (The follower can't know whether it's missing recent commits if it hasn't heard from the leader.)

### BoundedStalenessReadProtocol

```ts
// src/cluster/raft/read/BoundedStalenessReadProtocol.ts
export interface BoundedStalenessReadContext {
  /** Returns true if this node is currently a follower (not leader, not candidate). */
  isFollower(): boolean;
  /** Returns the follower's last applied index. */
  getLastApplied(): number;
  /** Returns the most recent leader commitIndex this follower has heard about. */
  getLastKnownLeaderCommit(): number;
  /** Returns the wall-clock timestamp of the most recent AppendEntries from the leader. */
  getLastLeaderHeartbeatAtMs(): number;
}

export class BoundedStalenessReadProtocol {
  /**
   * Returns true iff the follower is fresh enough to serve a read with
   * the given staleness bound.
   */
  canServe(
    ctx: BoundedStalenessReadContext,
    maxStalenessMs: number,
  ): { fresh: boolean; ageMs: number; lagEntries: number } { ... }
}
```

This is a tiny class — most of the logic is in `canServe`. It exists as a discrete unit so the freshness check is testable in isolation and the protocol can be evolved (e.g., adding lease semantics later) without touching `RaftNode`.

### Routing the read

`RaftEntityRegistry.readLocal` flow:

1. If `topology.mode === 'single-az'`: skip locality logic, route to the leader (degenerate to existing behavior, log debug).
2. If we are a follower in any zone: check freshness via `BoundedStalenessReadProtocol.canServe`. If fresh, serve from local state machine.
3. If we are the leader: serve a regular leader read (already linearizable; bounded-staleness is trivially satisfied).
4. If we are a follower in the local zone but not fresh: fall back to leader read (if `fallbackToLeader`) or throw `NotFreshEnoughError`.
5. If we are a follower in a *different* zone from the client (e.g., this code is invoked on a node that's not in the client's zone): forward to the local-zone follower via PeerMessaging. **In practice, the client should be calling `readLocal` on the node it's already connected to, so cross-zone forwarding is rare; design for it but don't overoptimize.**

## Behavior changes

**Apps not using `readLocal`**: no change. Linearizable leader reads continue to work.

**Apps using `readLocal`**: explicit opt-in to bounded staleness. They get faster reads with a documented staleness window.

## Test plan

### Unit tests

`BoundedStalenessReadProtocol.unit.test.ts`:

1. **Fresh follower**: `lastLeaderHeartbeatAtMs = now - 50ms`, `lastApplied = lastKnownLeaderCommit`. With `maxStalenessMs=100`, `canServe` returns true.
2. **Stale by heartbeat age**: `lastLeaderHeartbeatAtMs = now - 200ms`. With `maxStalenessMs=100`, returns false (heartbeat too old, can't know freshness).
3. **Apply lag**: `lastApplied < lastKnownLeaderCommit`, recent heartbeat. Returns true if `ageMs + small` is within bound (apply usually completes in <ms in practice).
4. **No leader heartbeat ever**: `lastLeaderHeartbeatAtMs === 0`. Returns false (can never serve).
5. **maxStalenessMs=0**: only returns true if ageMs is also 0 (effectively impossible — forces fallback).

### Integration tests

`bounded-staleness-reads.integration.test.ts`:

1. **5-node 2+2+1 cluster, fresh local follower**: write entity on leader. From a non-leader node in the local zone, call `readLocal(entityId, { maxStalenessMs: 500 })`. Verify the read succeeds and returns the entity.

2. **Stale follower triggers fallback**: pause heartbeats from the leader to a specific follower (test-only mechanism via InMemoryAdapter delay). After 1s, call `readLocal` on that follower with `maxStalenessMs=200`. Verify it falls back to leader (not stale data, no error).

3. **`fallbackToLeader: false` throws on staleness**: same setup, opts `{ maxStalenessMs: 200, fallbackToLeader: false }`. Verify `NotFreshEnoughError` is thrown.

4. **Single-AZ mode degenerates to leader read**: cluster without topology config. `readLocal` ends up doing the same thing as a regular linearizable read. Verify by comparing return values to a `read` call.

5. **Concurrent writes don't violate staleness contract**: write entity X on leader at t=0. From a non-leader, call `readLocal` repeatedly with `maxStalenessMs=100`. Track which calls succeed/fail. Verify: every successful call returns either (a) the value at t=0 or earlier, or (b) a value that was committed within the last 100ms — never a value that's more than 100ms stale. (This is the contract.)

6. **Leader-as-reader works**: when the node calling `readLocal` happens to be the leader, the read returns linearizable data instantly (no stale path).

## Acceptance criteria

- [ ] Unit + integration tests pass
- [ ] Existing tests still pass
- [ ] `npx tsc --noEmit` clean
- [ ] `BoundedStalenessReadOptions` and `NotFreshEnoughError` exported from `src/index.ts`
- [ ] `docs/API.md` documents the new read mode with **prominent warnings**:
  - "This read is NOT linearizable."
  - Example of when to use it (chat presence, dashboard) and when NOT to (financial ledger, lock acquisition)
  - The exact staleness bound semantics
- [ ] At least one sample app uses `readLocal` for demonstration (suggested: add a presence-read code path to `chat` example)

## Out of scope

- Don't add lease-based reads on followers (that's a future enhancement; lease reads are leader-only today)
- Don't modify `ReadIndexProtocol` — that's the linearizable path; bounded-staleness is a sibling
- Don't add metrics labels — that's P6

## Dispatch context

```
Implement Phase 5 from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P5-bounded-staleness-reads.md.

Required reading:
- docs/specs/multi-az/00-system-context.md
- docs/specs/multi-az/02-design.md (especially §8 risk #1 — read this carefully)
- docs/specs/multi-az/phases/P1-topology-foundation.md
- docs/specs/multi-az/phases/P5-bounded-staleness-reads.md (your brief)

Earlier phases that have shipped: precursor, P1. (P2/P3/P4 may or may not.)

This phase introduces new consistency semantics. Read §8 risk #1 carefully and treat it as a hard design constraint — apps must NOT be able to accidentally use bounded-staleness reads. Make the API explicit, the docs unambiguous, and the tests thorough on edge cases.

Don't expand scope.
```

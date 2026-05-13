# U4 — Async leader-follower replication

## Goal

Ship a simpler-than-Raft replication primitive: single leader, async log streaming to followers, **no quorum**, **no leader election**. Failover is the consumer's concern.

## Why

Currently Multi-Raft is the only replication option in the library. Redis-style master-replica, sub-quorum-latency reads, and any "fast async" data system has no fit. U4 closes that.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U4 (LAW)
2. `src/cluster/raft/multi/RaftGroup.ts` — the heavier sibling; understand how it differs (election, quorum, persistent log)
3. `src/cluster/changefeed/ChangeFeed.ts` — append-log pattern (you'll model on this)
4. `src/transport/Transport.ts` — pattern for caller-supplied transports

## Files to create

### Source
- `src/cluster/replication/leaderFollower/LeaderFollower.ts` — main class
- `src/cluster/replication/leaderFollower/LeaderFollowerTransport.ts` — interface + `ReplicationMessage<TCommand>` type
- `src/cluster/replication/leaderFollower/InMemoryLeaderFollowerTransport.ts` — reference impl for tests
- `src/cluster/replication/leaderFollower/index.ts` — barrel

### Tests
- `test/unit/cluster/replication/leaderFollower/LeaderFollower.unit.test.ts`
- `test/integration/cluster/replication/leaderFollower/three-node-replication.integration.test.ts`

### Public exports
Add to `src/index.ts`: `LeaderFollower`, `LeaderFollowerTransport`, `InMemoryLeaderFollowerTransport`, `ReplicationMessage`, `LeaderFollowerOptions`.

## Concrete signatures
Lift from `00-system-context.md` § U4 verbatim.

## Implementation notes

- **Leader path**: `submit(cmd)` assigns sequence number, applies locally, sends `{ type: 'append', seq, cmd }` to all followers (fire-and-forget, do not await all). Resolves after local apply.
- **Follower path**: `transport.onReceive` handler routes by message type:
  - `'append'`: if `seq === lastAppliedSeq + 1`, apply; else if behind, request snapshot
  - `'snapshot'`: invoke `restore(state)`, set `lastAppliedSeq = lastSeq`
  - `'heartbeat'`: update last-leader-seen timestamp (no apply)
- **Heartbeat**: leader emits heartbeat every `heartbeatIntervalMs` (default 1s). Optional in initial impl but plan for it.
- **Catch-up**: a fresh follower or one that fell behind triggers a snapshot send. The library does NOT detect this automatically in the first cut — followers that receive an append with `seq > lastAppliedSeq + 1` mark themselves "needs snapshot" and the leader can be told to send one via `requestSnapshot(follower)`.
- **promoteToLeader / demoteToFollower**: simple state transitions; no consensus.
- **No persistence**: this is purely in-memory replication. State is lost on restart unless the consumer's `apply` writes to durable storage.
- Metrics: `leaderfollower.commands.applied`, `leaderfollower.followers.active`, `leaderfollower.lag` (per-follower gauge).

## Test plan

### Unit (`LeaderFollower.unit.test.ts`)
- Leader: submit → apply locally + send to all followers
- Submit on follower throws
- Follower receives append → apply
- Follower receives out-of-order append → flagged for snapshot
- Snapshot delivery → restore is called → lastAppliedSeq updated
- Heartbeat does not apply
- promoteToLeader / demoteToFollower transitions

### Integration (`three-node-replication.integration.test.ts`)
- 3 nodes (1 leader, 2 followers) wired with `InMemoryLeaderFollowerTransport`
- 100 commands submitted on leader
- All 3 nodes converge on identical state
- Kill a follower mid-stream, restart → catches up via snapshot
- Promote follower to leader → submit on new leader works

## Acceptance
- [ ] Unit tests pass
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks
- [ ] No transport coupling — `LeaderFollowerTransport` is the seam

## Out of scope
- Leader election — explicitly NOT in this primitive (consumer handles)
- Failure detection — use existing `FailureDetector`
- Persistent log — caller's `apply` writes to wherever
- Quorum / acks — there's no quorum

## Dispatch context

```
Implement U4 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U4-leader-follower.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U4 is LAW)
2. docs/specs/library-expansion-2/phases/U4-leader-follower.md

Simpler than Raft on purpose. NO election, NO quorum, NO persistent log.
Failover is consumer's concern.

Worktree is your absolute working dir. Don't expand scope.
```

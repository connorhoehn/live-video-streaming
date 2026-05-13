# Precursor — Raft Correctness Fixes

This document captures two Raft correctness bugs that were diagnosed and fixed mid-design but not yet committed. **They MUST land before Phase 1.** Phase 1's foundation assumes these fixes are in place.

## Bug 1 — Quorum computed against alive set, not configured cluster

### Symptoms
- 5-node cluster, 2-node minority partition: 2 leaders observed in the 3-node majority partition (split-brain)
- 3-node cluster, leader fully partitioned: stale leader continues to commit proposals (no quorum required)
- General class: leader's perceived cluster size shrinks as it loses contact with peers, so its perceived "majority" shrinks too

### Root cause
`RaftNode.getVotingPeers()` returned `getAliveMembers().filter(...)` — the dynamic gossip view. Both `ElectionManager.runElection` (line 103-105) and `ReplicationManager.calculateCommitIndex` (line 225-229) use this list to compute majority. As peers fall to DEAD in the leader's gossip view, `clusterSize` decreases and `majority = floor(clusterSize/2)+1` decreases with it.

In the worst case, an isolated leader sees `members.length = 0`, computes `clusterSize = 1, majority = 1`, and commits with self alone.

### Fix
Use the configured cluster (from `RaftStateMachine.clusterConfig.members`) for quorum decisions, not the gossip view:

```ts
// src/cluster/raft/node/RaftNode.ts
private getVotingPeers(): string[] {
  return this.stateMachine.clusterConfig.members.filter(
    (id) => id !== this.nodeId,
  );
}
```

This change is already made on the working tree. Tests verifying it pass:
- `partition-correctness.integration.test.ts` (all 7 tests)
- `chaos-partition-heal.integration.test.ts` (all 6 tests)

### Why this matters for multi-AZ

Phase 1 introduces a `ZoneTopology` service. That service must consume the same configured-cluster source of truth, not the gossip view. The pattern is established here.

## Bug 2 — No CheckQuorum: isolated leader stays leader forever

### Symptoms
- Leader partitioned alone in a 3-node cluster: `isLeader()` keeps returning `true` indefinitely
- Stale leader continues claiming leadership even after a new leader has been elected on the majority side, until it sees a higher-term RPC (which it never receives because it's partitioned)

### Root cause
Standard Raft only steps down on a higher-term RPC response. An isolated leader never sees one. The literature solution is "CheckQuorum" — periodically verify majority of peers have responded recently; if not, step down.

### Fix
1. `ReplicationManager` tracks `lastContactMs: Map<peerId, number>`, updated on every successful RPC response.
2. `initializeForLeadership` seeds all peers with `Date.now()` (grace period for first heartbeat round).
3. Heartbeat tick checks `hasQuorum`: count peers whose `lastContactMs` is within `quorumStaleMs`. If `self + recent < majority`, emit `'quorum-lost'`.
4. `RaftNode.wireReplicationEvents` listens for `'quorum-lost'` and calls `becomeFollower(this.currentTerm)` (no term advance — quorum is required for term advance).
5. `quorumStaleMs` defaults to `electionTimeoutMaxMs` (passed via constructor).

### Implementation notes (already on tree)

- `replicateToAll` in heartbeat tick is *fire-and-forget* (was previously `await`ed). Awaiting was wrong because partitioned peers block on the 2s `PeerMessaging` timeout, delaying CheckQuorum by seconds.
- `becomeFollower` clears `leaderId` to `null` when stepping down due to quorum loss (so callers see "no known leader" instead of stale self-reference).

### Why this matters for multi-AZ

Phase 2's failure-detector zone grace window can override CheckQuorum's behavior subtly: during a 5s AZ blip, FD will not have marked nodes DEAD yet, but Raft will still detect quorum loss and step down. This is correct, but surprising. P2's tests must verify the interaction.

## Ancillary: two racy `partition-basic` tests

The `partition-basic.integration.test.ts` suite has two tests that rely on `harness.waitForLeader()` returning a *new* leader after a partition. With CheckQuorum, the old leader steps down within ~200ms; meanwhile `waitForLeader` polls every 20ms and may catch the old leader still claiming leadership during the step-down window.

### Fix

`RaftClusterHarness` already gained a new helper (on the working tree):

```ts
async waitForLeaderExcluding(
  excluded: number[],
  timeoutMs = 10000,
): Promise<RaftTestNode>
```

The two failing tests need to be updated to use it:

- `partition-basic.integration.test.ts:110` — replace `await harness.waitForLeader(10_000)` after `partition([leaderIndex])` with `await harness.waitForLeaderExcluding([leaderIndex], 10_000)`
- `partition-basic.integration.test.ts:186` — same pattern

After the fix, all `partition*` and `chaos-partition-heal` integration suites should pass cleanly.

## Acceptance criteria for the precursor

The precursor is done when:

1. `partition-correctness.integration.test.ts` — all 7 pass
2. `chaos-partition-heal.integration.test.ts` — all 6 pass  
3. `partition-basic.integration.test.ts` — all 5 pass (after `waitForLeaderExcluding` fix)
4. Existing unit tests (`ReplicationManager.test.ts` etc.) all pass
5. Type check clean (`npx tsc --noEmit`)
6. Commits land on `main` with a clear changelog entry under `v0.7.0-rc` or similar

## Files modified

- `src/cluster/raft/node/RaftNode.ts` — `getVotingPeers()`, CheckQuorum wiring, `quorumStaleMs` constructor wiring
- `src/cluster/raft/node/ReplicationManager.ts` — `lastContactMs`, `hasQuorum`, fire-and-forget heartbeat
- `test/harnesses/raft-cluster-harness.ts` — new `waitForLeaderExcluding` helper
- `test/integration/cluster/raft/partition-basic.integration.test.ts` — two callers updated to use new helper

No other files need to change for the precursor.

## Note for the agent landing the precursor

The fixes are already on the working tree. The remaining work is:

1. Run `npx jest --config jest.integration.config.js --testPathPattern='partition-basic|partition-correctness|chaos-partition-heal'` and confirm pass
2. Update the two `partition-basic` test callers to use `waitForLeaderExcluding`
3. Re-run; confirm clean
4. Run the full unit suite once: `npx jest --testPathPattern='unit'`
5. Commit with message: `v0.7.0-rc: Raft correctness fixes (quorum-vs-config + CheckQuorum)`

Don't expand scope. Don't refactor surrounding code. Don't touch CRDT or transport layers.
